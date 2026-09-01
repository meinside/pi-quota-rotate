import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeManualOverride, noteManualSelection, overrideHoldsUntil, spendException } from "../src/override.ts";
import type { ManualOverride } from "../src/override.ts";

const NOW = 1_700_000_000_000;
const GRACE = 15 * 60 * 1000;

function override(patch: Partial<ManualOverride> = {}): ManualOverride {
	return { key: "google/gemini-3.7-flash", until: NOW + GRACE, exceptionUsed: false, reaffirmed: false, ...patch };
}

test("no manual choice, or an expired one, does not stand in the way", () => {
	assert.equal(
		judgeManualOverride({ override: undefined, failureKey: "google/gemini-3.7-flash", reason: "hard-quota", now: NOW }),
		"inactive",
	);
	assert.equal(
		judgeManualOverride({
			override: override({ until: NOW - 1 }),
			failureKey: "google/gemini-3.7-flash",
			reason: "hard-quota",
			now: NOW,
		}),
		"inactive",
	);
});

test("a manual choice that ran out of quota yields, so the work is not left stranded", () => {
	assert.equal(
		judgeManualOverride({ override: override(), failureKey: "google/gemini-3.7-flash", reason: "hard-quota", now: NOW }),
		"yield",
	);
});

test("a short throttle is not enough to overrule the user: pi waits it out", () => {
	assert.equal(
		judgeManualOverride({ override: override(), failureKey: "google/gemini-3.7-flash", reason: "transient", now: NOW }),
		"hold",
	);
});

test("choosing the same model again after a yield holds it, quota failure or not", () => {
	const again = noteManualSelection(spendException(override()), "google/gemini-3.7-flash", NOW + 1000, GRACE);
	assert.equal(again.exceptionUsed, true, "the spent exception carries over to the repeated choice");
	assert.equal(again.reaffirmed, true, "and the repeat is recorded as a deliberate second choice");
	assert.equal(again.until, NOW + 1000 + GRACE, "the grace period starts again");
	assert.equal(
		judgeManualOverride({ override: again, failureKey: "google/gemini-3.7-flash", reason: "hard-quota", now: NOW + 2000 }),
		"hold",
	);
});

test("rotation landing back on the chosen model on its own does not revive the hold", () => {
	// The chain is scanned from the top, so a cooldown expiring mid-run can bring the
	// hand-picked model back into use without the user touching anything. Treating
	// that as a second choice would hold a model nobody re-picked and strand the
	// remaining candidates.
	assert.equal(
		judgeManualOverride({
			override: spendException(override()),
			failureKey: "google/gemini-3.7-flash",
			reason: "hard-quota",
			now: NOW,
		}),
		"inactive",
	);
});

test("the exception comes back once the window has passed", () => {
	const later = noteManualSelection(spendException(override()), "google/gemini-3.7-flash", NOW + GRACE + 1, GRACE);
	assert.equal(later.exceptionUsed, false);
	assert.equal(later.reaffirmed, false);
});

test("choosing a different model starts with its own exception", () => {
	const other = noteManualSelection(spendException(override()), "google/gemini-3.6-flash", NOW + 1000, GRACE);
	assert.equal(other.exceptionUsed, false);
	assert.equal(other.key, "google/gemini-3.6-flash");
});

test("once the choice has been abandoned it no longer blocks the rest of the chain", () => {
	// The extension has moved to the next model; that one failing too must not be
	// held back by a choice that was already overruled.
	assert.equal(
		judgeManualOverride({
			override: spendException(override()),
			failureKey: "google/gemini-3.6-flash",
			reason: "hard-quota",
			now: NOW,
		}),
		"inactive",
	);
});

test("an untouched choice still shields models other than itself", () => {
	assert.equal(
		judgeManualOverride({ override: override(), failureKey: "google/gemini-3.6-flash", reason: "hard-quota", now: NOW }),
		"hold",
	);
});

test("the header reports a hold only when one would actually happen", () => {
	assert.equal(overrideHoldsUntil(override(), "google/gemini-3.7-flash", NOW), undefined, "would yield, not hold");
	assert.equal(
		overrideHoldsUntil(spendException(override()), "google/gemini-3.7-flash", NOW),
		undefined,
		"a spent exception holds nothing until the user picks the model again",
	);
	assert.equal(
		overrideHoldsUntil(
			noteManualSelection(spendException(override()), "google/gemini-3.7-flash", NOW, GRACE),
			"google/gemini-3.7-flash",
			NOW,
		),
		NOW + GRACE,
		"a deliberate second choice of the same model is held, and says so",
	);
	assert.equal(overrideHoldsUntil(spendException(override()), "google/gemini-3.6-flash", NOW), undefined);
	assert.equal(overrideHoldsUntil(undefined, "google/gemini-3.7-flash", NOW), undefined);
});
