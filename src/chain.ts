/**
 * Candidate chain.
 *
 * The chain is the user's explicit rotation order: either `chain` from the
 * config or, when that is empty, the session's scoped models (the same set
 * `/scoped-models` and Ctrl+P use). The extension never invents candidates from
 * the full catalogue, so a rotation can only ever land on a model the user
 * already chose to enable.
 */

import { isBlocked } from "./cooldown.ts";
import type { Candidate, CandidateState, CooldownEntry } from "./types.ts";

export interface ModelLike {
	provider: string;
	id: string;
	contextWindow?: number;
}

export function keyOf(provider: string, modelId: string): string {
	return `${provider}/${modelId}`;
}

/**
 * Resolve `provider/modelId` patterns against the models pi knows about.
 *
 * A trailing `*` matches a model id prefix, so `google/gemini-2.5-*` expands to
 * every matching model in catalogue order. Patterns without a `/` are ignored:
 * a bare model id would be ambiguous across providers. Duplicates keep their
 * first position, so the chain order is exactly what the user wrote.
 */
export function resolveChain(patterns: string[], available: ModelLike[]): Candidate[] {
	const seen = new Set<string>();
	const chain: Candidate[] = [];

	for (const raw of patterns) {
		const pattern = raw.trim();
		const slash = pattern.indexOf("/");
		if (slash <= 0 || slash === pattern.length - 1) continue;

		const provider = pattern.slice(0, slash);
		const modelPattern = pattern.slice(slash + 1);

		for (const model of available) {
			if (model.provider !== provider) continue;
			if (!matchesModelId(model.id, modelPattern)) continue;
			const key = keyOf(model.provider, model.id);
			if (seen.has(key)) continue;
			seen.add(key);
			chain.push(toCandidate(model));
		}
	}
	return chain;
}

/** Use the session's scoped models, preserving their order. */
export function chainFromModels(models: ModelLike[]): Candidate[] {
	const seen = new Set<string>();
	const chain: Candidate[] = [];
	for (const model of models) {
		const key = keyOf(model.provider, model.id);
		if (seen.has(key)) continue;
		seen.add(key);
		chain.push(toCandidate(model));
	}
	return chain;
}

function toCandidate(model: ModelLike): Candidate {
	return {
		key: keyOf(model.provider, model.id),
		provider: model.provider,
		modelId: model.id,
		contextWindow: model.contextWindow,
	};
}

function matchesModelId(id: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.endsWith("*")) return id.startsWith(pattern.slice(0, -1));
	return id === pattern;
}

export interface PickContext {
	chain: Candidate[];
	currentKey: string | undefined;
	cooldowns: Record<string, CooldownEntry>;
	now: number;
	hasAuth: (candidate: Candidate) => boolean;
	/**
	 * Models that already failed during this run.
	 *
	 * A cooldown can expire mid-run — providers sometimes ask to be retried in
	 * seconds — and scanning from the top would then hand the work straight back to
	 * a model that just failed, so rotation bounces between the first entries and
	 * never reaches the rest of the chain. Within one run a model gets one attempt.
	 */
	triedThisRun?: ReadonlySet<string>;
}

/**
 * The next model to use, scanning the chain from the top.
 *
 * Scanning from the top rather than round-robin means the chain doubles as a
 * preference order: once the first entry's cooldown expires, work returns to it
 * instead of drifting down the list.
 */
export function pickNext(context: PickContext): Candidate | undefined {
	for (const candidate of context.chain) {
		if (candidate.key === context.currentKey) continue;
		if (context.triedThisRun?.has(candidate.key)) continue;
		if (isBlocked(context.cooldowns[candidate.key], context.now)) continue;
		if (!context.hasAuth(candidate)) continue;
		return candidate;
	}
	return undefined;
}

/** Per-candidate status for `/quota`. */
export function stateOf(candidate: Candidate, context: Omit<PickContext, "chain">): CandidateState {
	if (candidate.key === context.currentKey) return { status: "current" };
	if (!context.hasAuth(candidate)) return { status: "no-auth" };
	const entry = context.cooldowns[candidate.key];
	if (isBlocked(entry, context.now) && entry) return { status: "blocked", entry };
	if (context.triedThisRun?.has(candidate.key)) return { status: "tried", entry };
	return { status: "ready" };
}
