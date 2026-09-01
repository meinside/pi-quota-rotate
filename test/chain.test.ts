import assert from "node:assert/strict";
import { test } from "node:test";
import { chainFromModels, keyOf, pickNext, resolveChain, stateOf } from "../src/chain.ts";
import type { ModelLike } from "../src/chain.ts";
import type { CooldownEntry } from "../src/types.ts";

const NOW = 1_800_000_000_000;

const CATALOGUE: ModelLike[] = [
	{ provider: "google", id: "gemini-2.5-flash", contextWindow: 1_000_000 },
	{ provider: "google", id: "gemini-2.5-pro", contextWindow: 1_000_000 },
	{ provider: "groq", id: "llama-3.3-70b", contextWindow: 128_000 },
	{ provider: "cerebras", id: "qwen-3-coder", contextWindow: 128_000 },
];

const blocked = (until: number): CooldownEntry => ({
	blockedUntil: until,
	reason: "hard-quota",
	source: "default",
	detail: "daily limit",
	failureCount: 1,
	lastFailureAt: NOW,
});

test("the chain keeps the order the user wrote", () => {
	const chain = resolveChain(["cerebras/qwen-3-coder", "google/gemini-2.5-flash"], CATALOGUE);
	assert.deepEqual(
		chain.map((candidate) => candidate.key),
		["cerebras/qwen-3-coder", "google/gemini-2.5-flash"],
	);
});

test("a trailing star expands to matching model ids in catalogue order", () => {
	const chain = resolveChain(["google/gemini-2.5-*"], CATALOGUE);
	assert.deepEqual(
		chain.map((candidate) => candidate.key),
		["google/gemini-2.5-flash", "google/gemini-2.5-pro"],
	);
	assert.equal(resolveChain(["groq/*"], CATALOGUE).length, 1);
});

test("patterns that match nothing, or name no provider, are dropped", () => {
	assert.deepEqual(resolveChain(["gemini-2.5-flash", "nope/model", "", "google/"], CATALOGUE), []);
});

test("duplicates keep their first position", () => {
	const chain = resolveChain(["google/*", "google/gemini-2.5-flash"], CATALOGUE);
	assert.equal(chain.length, 2);
	assert.equal(chain[0]?.key, "google/gemini-2.5-flash");
});

test("scoped models can stand in for a configured chain", () => {
	const chain = chainFromModels([CATALOGUE[2] as ModelLike, CATALOGUE[2] as ModelLike, CATALOGUE[3] as ModelLike]);
	assert.deepEqual(
		chain.map((candidate) => candidate.key),
		["groq/llama-3.3-70b", "cerebras/qwen-3-coder"],
	);
});

test("the next model is the first usable one, skipping the current model", () => {
	const chain = resolveChain(["google/gemini-2.5-flash", "groq/llama-3.3-70b", "cerebras/qwen-3-coder"], CATALOGUE);
	const target = pickNext({
		chain,
		currentKey: "google/gemini-2.5-flash",
		cooldowns: { "groq/llama-3.3-70b": blocked(NOW + 60_000) },
		now: NOW,
		hasAuth: () => true,
	});
	assert.equal(target?.key, "cerebras/qwen-3-coder");
});

test("scanning starts at the top, so work returns to the preferred model", () => {
	const chain = resolveChain(["google/gemini-2.5-flash", "groq/llama-3.3-70b", "cerebras/qwen-3-coder"], CATALOGUE);
	const target = pickNext({
		chain,
		currentKey: "cerebras/qwen-3-coder",
		cooldowns: { "google/gemini-2.5-flash": blocked(NOW - 1) },
		now: NOW,
		hasAuth: () => true,
	});
	assert.equal(target?.key, "google/gemini-2.5-flash", "an expired cooldown makes the model preferred again");
});

test("a model that already failed this run is skipped even once its cooldown expires", () => {
	// Providers can answer a daily limit with "retry in 46s": without this, the first
	// entry becomes selectable again mid-run and rotation bounces between the top two
	// models instead of reaching the rest of the chain.
	const chain = resolveChain(["google/gemini-2.5-flash", "groq/llama-3.3-70b", "cerebras/qwen-3-coder"], CATALOGUE);
	const target = pickNext({
		chain,
		currentKey: "groq/llama-3.3-70b",
		cooldowns: { "google/gemini-2.5-flash": blocked(NOW - 1) },
		now: NOW,
		hasAuth: () => true,
		triedThisRun: new Set(["google/gemini-2.5-flash"]),
	});
	assert.equal(target?.key, "cerebras/qwen-3-coder");
});

test("models without credentials are never selected", () => {
	const chain = resolveChain(["groq/llama-3.3-70b", "cerebras/qwen-3-coder"], CATALOGUE);
	const target = pickNext({
		chain,
		currentKey: undefined,
		cooldowns: {},
		now: NOW,
		hasAuth: (candidate) => candidate.provider !== "groq",
	});
	assert.equal(target?.key, "cerebras/qwen-3-coder");
});

test("nothing is returned when every candidate is unusable", () => {
	const chain = resolveChain(["groq/llama-3.3-70b"], CATALOGUE);
	assert.equal(
		pickNext({ chain, currentKey: undefined, cooldowns: { "groq/llama-3.3-70b": blocked(NOW + 1) }, now: NOW, hasAuth: () => true }),
		undefined,
	);
});

test("per-candidate state distinguishes current, ready, cooling and unusable", () => {
	const chain = resolveChain(["google/gemini-2.5-flash", "groq/llama-3.3-70b", "cerebras/qwen-3-coder"], CATALOGUE);
	const context = {
		currentKey: "google/gemini-2.5-flash",
		cooldowns: { "groq/llama-3.3-70b": blocked(NOW + 60_000) },
		now: NOW,
		hasAuth: (candidate: { provider: string }) => candidate.provider !== "cerebras",
	};

	assert.equal(stateOf(chain[0] as never, context).status, "current");
	assert.equal(stateOf(chain[1] as never, context).status, "blocked");
	assert.equal(stateOf(chain[2] as never, context).status, "no-auth");
	assert.equal(
		stateOf(chain[1] as never, { ...context, currentKey: undefined, cooldowns: {}, triedThisRun: new Set(["groq/llama-3.3-70b"]) })
			.status,
		"tried",
		"a model whose cooldown expired but which failed this run is not reported as ready",
	);
});

test("keys are provider-qualified", () => {
	assert.equal(keyOf("groq", "llama-3.3-70b"), "groq/llama-3.3-70b");
});
