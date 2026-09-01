/**
 * The reported failure, replayed through the modules that decide it.
 *
 * A six-model chain whose top two entries were out of daily quota rotated
 * 1 → 2 → 1 and then stopped, never reaching the third model. Two independent
 * causes had to combine for that, so both are asserted here:
 *
 *   1. Google answered a *daily* quota failure with `retryDelay: 46s`, so the
 *      first model looked usable again within the same run and the chain scan
 *      returned to it.
 *   2. Landing back on the hand-picked model was then read as the user having
 *      picked it a second time, which holds the choice and ends rotation.
 *
 * The error bodies below are verbatim from the session that failed.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { pickNext, resolveChain } from "../src/chain.ts";
import type { ModelLike } from "../src/chain.ts";
import { classifyQuota } from "../src/classify.ts";
import { DEFAULTS } from "../src/config.ts";
import { nextCooldown } from "../src/cooldown.ts";
import { judgeManualOverride, noteManualSelection, spendException } from "../src/override.ts";
import type { CooldownEntry } from "../src/types.ts";

const NOW = 1_788_229_693_000;
const GRACE = DEFAULTS.manualOverrideGraceMs;

const CHAIN = [
	"google/gemini-3.7-flash",
	"google/gemini-3.6-flash",
	"google/gemini-3.5-flash",
	"google/gemini-3.5-flash-lite",
	"google/gemini-3.1-flash-lite",
	"google/gemini-3-flash-preview",
];

const CATALOGUE: ModelLike[] = CHAIN.map((key) => ({ provider: "google", id: key.slice("google/".length) }));

/** What the provider actually returned, per model, in that session. */
function dailyQuotaError(model: string, retrySeconds: string): string {
	return JSON.stringify({
		error: {
			message: JSON.stringify({
				error: {
					code: 429,
					message: `You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: ${model}\nPlease retry in ${retrySeconds}s.`,
					status: "RESOURCE_EXHAUSTED",
					details: [
						{
							"@type": "type.googleapis.com/google.rpc.QuotaFailure",
							violations: [
								{
									quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
									quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
									quotaValue: "20",
								},
							],
						},
						{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${Math.trunc(Number(retrySeconds))}s` },
					],
				},
			}),
		},
	});
}

test("a daily quota failure parks the model for longer than the 46s it asked for", () => {
	const classification = classifyQuota({ errorMessage: dailyQuotaError("gemini-3.7-flash", "46.401077235"), status: 429 });

	assert.equal(classification.kind, "hard-quota");
	assert.equal(classification.periodic, true);
	assert.equal(classification.retryAfterMs, 46_401);

	const entry = nextCooldown(classification, undefined, DEFAULTS, NOW);
	assert.ok(
		entry.blockedUntil - NOW >= DEFAULTS.periodicFloorMs,
		"a 47s cooldown is what let the exhausted model return to the top of the chain",
	);
});

test("the third model is reached after the top two failed in the same run", () => {
	const chain = resolveChain(CHAIN, CATALOGUE);
	const cooldowns: Record<string, CooldownEntry> = {};
	const triedThisRun = new Set<string>();

	for (const model of ["gemini-3.7-flash", "gemini-3.6-flash"]) {
		const key = `google/${model}`;
		const classification = classifyQuota({ errorMessage: dailyQuotaError(model, "46.4"), status: 429 });
		cooldowns[key] = nextCooldown(classification, undefined, DEFAULTS, NOW);
		triedThisRun.add(key);
	}

	// Well past the 47s the provider asked for: the point at which the old
	// behaviour handed the work back to the first model.
	const later = NOW + 120_000;
	const target = pickNext({
		chain,
		currentKey: "google/gemini-3.6-flash",
		cooldowns,
		now: later,
		hasAuth: () => true,
		triedThisRun,
	});
	assert.equal(target?.key, "google/gemini-3.5-flash");
});

test("a hand-picked first model does not end rotation when the chain returns to it", () => {
	// Ctrl+P on the first model, then its own quota failure: the choice yields once.
	let override = noteManualSelection(undefined, "google/gemini-3.7-flash", NOW, GRACE);
	assert.equal(
		judgeManualOverride({ override, failureKey: "google/gemini-3.7-flash", reason: "hard-quota", now: NOW }),
		"yield",
	);
	override = spendException(override);

	// The second model fails as well; the abandoned choice must not shield it.
	assert.equal(
		judgeManualOverride({ override, failureKey: "google/gemini-3.6-flash", reason: "hard-quota", now: NOW + 1000 }),
		"inactive",
	);

	// And if rotation does come back to the picked model, that is still not a hold.
	assert.equal(
		judgeManualOverride({ override, failureKey: "google/gemini-3.7-flash", reason: "hard-quota", now: NOW + 2000 }),
		"inactive",
		"only a second Ctrl+P means the user insists on this model",
	);
});
