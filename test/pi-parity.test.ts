import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { piWillRetry } from "../src/classify.ts";

/**
 * `piWillRetry()` reimplements pi's own classifier so the UI can say whether pi
 * is about to retry. Nothing depends on it being correct, but it should not
 * drift silently either: this compares the two against the same inputs, so a
 * change in pi shows up as a failure here rather than as wrong status text.
 *
 * Only the wording of the status line is at stake, so if this fails after a pi
 * upgrade, sync the pattern lists in src/classify.ts and move on.
 */
const SAMPLES = [
	'429: {"error":{"type":"insufficient_quota"}}',
	'429: {"error":{"code":"rate_limit_exceeded","message":"Please try again in 20s"}}',
	'429: {"error":{"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota"}}',
	'402: {"error":{"message":"Your credit balance is too low"}}',
	'401: {"error":{"message":"Incorrect API key provided"}}',
	'400: {"error":{"code":"context_length_exceeded"}}',
	'503: {"error":{"message":"Service Unavailable"}}',
	"fetch failed",
	"socket hang up",
	"Anthropic stream ended before message_stop",
	"Monthly usage limit reached; enable available balance to continue",
	"Unknown error (no error details in response)",
	"provider returned error",
	"An unexpected condition occurred",
	"",
];

test("piWillRetry agrees with pi's own retry classifier", () => {
	for (const errorMessage of SAMPLES) {
		const theirs = isRetryableAssistantError({
			role: "assistant",
			content: [],
			api: "openai-completions",
			provider: "test",
			model: "test",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 0,
			stopReason: "error",
			errorMessage,
		});

		assert.equal(piWillRetry(errorMessage), theirs, `disagreed on: ${errorMessage || "(empty)"}`);
	}
});
