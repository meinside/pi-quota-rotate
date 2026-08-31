/**
 * Development-only provider that fails on demand.
 *
 * Load it alongside the extension to exercise rotation without touching a real
 * provider or spending quota:
 *
 *   QUOTA_MOCK='{"quota-mock/a":["quota"],"quota-mock/b":["ok:done"]}' \
 *   QUOTA_ROTATE_DIR=./.tmp-state \
 *   pi --mode json --no-session -e ./test/mock-provider.ts -e . \
 *      --models quota-mock/a,quota-mock/b,quota-mock/c -p "hello"
 *
 * Script values per model, consumed in order (the last one repeats):
 *   quota      - 429 with a daily-limit body
 *   rate       - 429 with a per-minute throttle body
 *   server     - 503, which rotation must ignore
 *   ok:<text>  - a successful reply
 */

import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BODIES: Record<string, string> = {
	quota:
		'429: {"error":{"message":"Rate limit reached for model in organization on tokens per day (TPD): Limit 100000, Used 100000.","type":"tokens","code":"rate_limit_exceeded"}}',
	rate: '429: {"error":{"message":"Rate limit reached. Please try again in 2s.","code":"rate_limit_exceeded"}}',
	server: '503: {"error":{"message":"Service Unavailable"}}',
};

export default function (pi: ExtensionAPI) {
	const script = JSON.parse(process.env.QUOTA_MOCK ?? "{}") as Record<string, string[]>;
	const calls = new Map<string, number>();

	pi.registerProvider("quota-mock", {
		name: "Quota Mock",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "mock",
		api: "quota-mock",
		models: ["a", "b", "c"].map((id) => ({
			id,
			name: `Mock ${id}`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		})),
		streamSimple: (model) => {
			const stream = createAssistantMessageEventStream();
			const key = `${model.provider}/${model.id}`;
			const step = calls.get(key) ?? 0;
			calls.set(key, step + 1);
			const steps = script[key] ?? ["quota"];
			const action = steps[Math.min(step, steps.length - 1)] ?? "quota";

			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "pending",
				timestamp: Date.now(),
			};

			queueMicrotask(() => {
				stream.push({ type: "start", partial: output });
				if (action.startsWith("ok:")) {
					const text = action.slice(3);
					output.content.push({ type: "text", text });
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
					stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
					stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
					output.stopReason = "stop";
					stream.push({ type: "done", reason: "stop", message: output });
				} else {
					output.stopReason = "error";
					output.errorMessage = BODIES[action] ?? action;
					stream.push({ type: "error", reason: "error", error: output });
				}
				stream.end();
			});

			return stream;
		},
	});
}
