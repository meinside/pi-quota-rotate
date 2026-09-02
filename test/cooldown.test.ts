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

test("a daily limit reported with a seconds-long delay is held for the floor instead", () => {
	// Google's free tier answers a per-day quota with `retryDelay: 46s`. Taking that
	// literally puts an exhausted model back at the top of the chain a minute later.
	const classification: Classification = {
		kind: "hard-quota",
		detail: "quota or credit exhausted",
		retryAfterMs: 46_000,
		retryAfterSource: "body",
		periodic: true,
	};
	const entry = nextCooldown(classification, undefined, DEFAULTS, NOW);

	assert.equal(entry.blockedUntil, NOW + DEFAULTS.periodicFloorMs);
	assert.equal(entry.source, "default", "the floor is our guess, not the provider's number");
});

test("a short throttle keeps the provider's delay even when it also mentions a quota", () => {
	const classification: Classification = {
		kind: "hard-quota",
		detail: "quota or credit exhausted",
		retryAfterMs: 20_000,
		retryAfterSource: "body",
	};
	const entry = nextCooldown(classification, undefined, DEFAULTS, NOW);

	assert.equal(entry.blockedUntil, NOW + 21_000, "without evidence of a long window the provider is trusted");
	assert.equal(entry.source, "body");
});

test("a delay longer than the floor is still honoured", () => {
	const classification: Classification = {
		kind: "hard-quota",
		detail: "daily or monthly limit reached",
		retryAfterMs: 4 * 3_600_000,
		retryAfterSource: "header",
		periodic: true,
	};
	const entry = nextCooldown(classification, undefined, DEFAULTS, NOW);

	assert.equal(entry.blockedUntil, NOW + 4 * 3_600_000 + 1000);
	assert.equal(entry.source, "header");
});

test("a daily limit that keeps failing escalates past the floor", () => {
	const classification: Classification = {
		kind: "hard-quota",
		detail: "daily or monthly limit reached",
		retryAfterMs: 46_000,
		retryAfterSource: "body",
		periodic: true,
	};
	const previous: CooldownEntry = {
		blockedUntil: NOW - 1,
		reason: "hard-quota",
		source: "default",
		detail: "daily or monthly limit reached",
		failureCount: 1,
		periodicFailureCount: 1,
		lastFailureAt: NOW - DEFAULTS.periodicFloorMs,
	};
	const entry = nextCooldown(classification, previous, DEFAULTS, NOW);

	assert.equal(entry.blockedUntil, NOW + 5 * DEFAULTS.periodicFloorMs, "the guess converges instead of repeating");
	assert.equal(entry.periodicFailureCount, 2);
});

test("short throttles do not inflate the first daily-limit cooldown", () => {
	// Observed against Google's free tier: the same model answers some 429s with a
	// seconds-long delay and no per-day evidence, and names the daily quota only
	// later. Escalating the floor by those earlier throttles made the *first* real
	// daily failure jump straight to 15h, long past the point the quota had reset.
	const throttle: Classification = {
		kind: "hard-quota",
		detail: "quota or credit exhausted",
		retryAfterMs: 46_000,
		retryAfterSource: "body",
	};
	let entry = nextCooldown(throttle, undefined, DEFAULTS, NOW);
	entry = nextCooldown(throttle, entry, DEFAULTS, NOW);
	assert.equal(entry.failureCount, 2, "the throttles are still counted");
	assert.equal(entry.blockedUntil, NOW + 47_000, "and are still held for the provider's delay");

	const daily = nextCooldown({ ...throttle, periodic: true }, entry, DEFAULTS, NOW);

	assert.equal(
		daily.blockedUntil,
		NOW + DEFAULTS.periodicFloorMs,
		"the first daily failure starts at the floor, not at the throttles' escalation",
	);
	assert.equal(daily.failureCount, 3);
	assert.equal(daily.periodicFailureCount, 1);
});

test("the periodic escalation counts only the failures that named a long window", () => {
	const throttle: Classification = {
		kind: "transient",
		detail: "rate limited",
		retryAfterMs: 20_000,
		retryAfterSource: "body",
	};
	const daily: Classification = {
		kind: "hard-quota",
		detail: "daily or monthly limit reached",
		retryAfterMs: 46_000,
		retryAfterSource: "body",
		periodic: true,
	};

	let entry = nextCooldown(daily, undefined, DEFAULTS, NOW);
	const floors: number[] = [entry.blockedUntil - NOW];
	for (let i = 0; i < 3; i++) {
		// A throttle between two daily failures must not move the daily escalation on.
		entry = nextCooldown(throttle, entry, DEFAULTS, NOW);
		entry = nextCooldown(daily, entry, DEFAULTS, NOW);
		floors.push(entry.blockedUntil - NOW);
	}

	const floor = DEFAULTS.periodicFloorMs;
	assert.deepEqual(floors, [floor, 5 * floor, 30 * floor, MAX_COOLDOWN_MS], "1x, 5x, 30x, then the 24h clamp");
	assert.equal(entry.periodicFailureCount, 4);
	assert.equal(entry.failureCount, 7, "the total still counts every failure");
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
