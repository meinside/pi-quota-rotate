import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS } from "../src/config.ts";
import { earliestUnblockAt, isBlocked, nextCooldown, pruneCooldowns } from "../src/cooldown.ts";
import { MAX_COOLDOWN_MS, MIN_COOLDOWN_MS, clampCooldownMs, formatDuration, parseRetryAfterHeader } from "../src/duration.ts";
import type { Classification, CooldownEntry } from "../src/types.ts";

const NOW = 1_800_000_000_000;

test("Retry-After is read as seconds or as an HTTP date", () => {
	assert.equal(parseRetryAfterHeader("120", NOW), 120_000);
	assert.equal(parseRetryAfterHeader("0.5", NOW), 500);
	assert.equal(parseRetryAfterHeader(new Date(NOW + 60_000).toUTCString(), NOW), 60_000);
	assert.equal(parseRetryAfterHeader(new Date(NOW - 60_000).toUTCString(), NOW), 0, "a past date means retry now");
	assert.equal(parseRetryAfterHeader("soon", NOW), undefined);
	assert.equal(parseRetryAfterHeader(undefined, NOW), undefined);
});

test("cooldowns stay inside sane bounds whatever a provider claims", () => {
	assert.equal(clampCooldownMs(-5), MIN_COOLDOWN_MS);
	assert.equal(clampCooldownMs(1), MIN_COOLDOWN_MS);
	assert.equal(clampCooldownMs(Number.POSITIVE_INFINITY), MIN_COOLDOWN_MS);
	assert.equal(clampCooldownMs(999 * 3_600_000), MAX_COOLDOWN_MS);
});

test("a provider-supplied delay is used verbatim, with a second of slack", () => {
	const classification: Classification = {
		kind: "transient",
		detail: "rate limited",
		retryAfterMs: 90_000,
		retryAfterSource: "header",
	};
	const entry = nextCooldown(classification, undefined, DEFAULTS, NOW);

	assert.equal(entry.blockedUntil, NOW + 91_000);
	assert.equal(entry.source, "header");
	assert.equal(entry.failureCount, 1);
});

test("repeated failures without a stated delay escalate the guess", () => {
	const classification: Classification = { kind: "transient", detail: "rate limited" };
	let entry = nextCooldown(classification, undefined, DEFAULTS, NOW);
	const durations: number[] = [entry.blockedUntil - NOW];

	for (let i = 0; i < 3; i++) {
		entry = nextCooldown(classification, entry, DEFAULTS, NOW);
		durations.push(entry.blockedUntil - NOW);
	}

	assert.deepEqual(durations, [60_000, 300_000, 1_800_000, 21_600_000]);
	assert.equal(entry.source, "default", "a guessed duration is marked as such for the UI");
});

test("a hard quota failure starts from the long default", () => {
	const entry = nextCooldown({ kind: "hard-quota", detail: "daily limit" }, undefined, DEFAULTS, NOW);
	assert.equal(entry.blockedUntil - NOW, DEFAULTS.defaultCooldownMs.hardQuota);
});

test("blocked means blocked until the moment passes", () => {
	const entry: CooldownEntry = {
		blockedUntil: NOW + 1000,
		reason: "transient",
		source: "default",
		detail: "rate limited",
		failureCount: 1,
		lastFailureAt: NOW,
	};
	assert.equal(isBlocked(entry, NOW), true);
	assert.equal(isBlocked(entry, NOW + 1001), false);
	assert.equal(isBlocked(undefined, NOW), false);
});

test("expired records are kept only long enough to remember the failure count", () => {
	const cooldowns: Record<string, CooldownEntry> = {
		"a/1": { blockedUntil: NOW + 1000, reason: "transient", source: "default", detail: "", failureCount: 1, lastFailureAt: NOW },
		"b/1": { blockedUntil: NOW - 1000, reason: "transient", source: "default", detail: "", failureCount: 2, lastFailureAt: NOW - 2000 },
		"c/1": { blockedUntil: NOW - 100_000, reason: "transient", source: "default", detail: "", failureCount: 3, lastFailureAt: NOW - 100_000 },
	};
	const pruned = pruneCooldowns(cooldowns, NOW, 60_000);

	assert.deepEqual(Object.keys(pruned).sort(), ["a/1", "b/1"]);
});

test("the earliest unblock time drives the wait-and-resume timer", () => {
	const make = (blockedUntil: number): CooldownEntry => ({
		blockedUntil,
		reason: "hard-quota",
		source: "default",
		detail: "",
		failureCount: 1,
		lastFailureAt: NOW,
	});
	assert.equal(earliestUnblockAt([make(NOW + 5000), make(NOW + 100)]), NOW + 100);
	assert.equal(earliestUnblockAt([]), undefined);
});

test("durations read the way a person would write them", () => {
	assert.equal(formatDuration(18_000), "18s");
	assert.equal(formatDuration(90_000), "1m 30s");
	assert.equal(formatDuration(3_600_000), "1h");
	assert.equal(formatDuration(9_000_000), "2h 30m");
	assert.equal(formatDuration(0), "0s");
});
