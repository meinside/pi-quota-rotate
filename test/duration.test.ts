/**
 * Duration parsing on its own.
 *
 * Every cooldown length starts here, and the interesting cases are the ones the
 * parser must *refuse*: a body full of token counts, a quota id that reads like a
 * unit, a window named in words. Reached only indirectly through
 * `classifyQuota()` elsewhere, so the refusals are asserted directly.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_COOLDOWN_MS,
	MIN_COOLDOWN_MS,
	clampCooldownMs,
	formatClock,
	formatDuration,
	parseDurationText,
	parseRetryAfterHeader,
	parseRetryAfterMsField,
} from "../src/duration.ts";

const NOW = 1_800_000_000_000;

test("a delay is read only where the text reads like retry guidance", () => {
	assert.equal(parseDurationText("Please try again in 20s"), 20_000);
	assert.equal(parseDurationText("Please retry in 46.4s."), 46_400);
	assert.equal(parseDurationText("retryDelay: \"38s\""), 38_000);
	assert.equal(parseDurationText("Rate limit resets in 4 minutes"), 240_000);
	assert.equal(parseDurationText("You can wait for 2 hours"), 7_200_000);
});

test("adjacent components are summed, which is how providers write 1m30s", () => {
	assert.equal(parseDurationText("Please try again in 41m30s."), 41 * 60_000 + 30_000);
	assert.equal(parseDurationText("try again in 1h 15m"), 75 * 60_000);
});

test("numbers that are not a delay are left alone", () => {
	assert.equal(parseDurationText("Limit 100000, Used 100000, Requested 512"), undefined);
	assert.equal(parseDurationText("quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier"), undefined);
	assert.equal(parseDurationText("Rate limit reached for gpt-4o in organization org-x"), undefined);
	assert.equal(parseDurationText(""), undefined);
});

test("a window named in words is not a duration", () => {
	// "resets in 1 month" has no unit the parser knows, and guessing at one would set a
	// model aside for a minute on the strength of the letter m.
	assert.equal(parseDurationText("Quota resets in 1 month"), undefined);
	assert.equal(parseDurationText("try again in a few seconds"), undefined);
});

test("gateways that answer in milliseconds are understood", () => {
	assert.equal(parseRetryAfterMsField('{"retry_after_ms":1500}'), 1500);
	assert.equal(parseRetryAfterMsField("retryAfterMs = 250"), 250);
	assert.equal(parseRetryAfterMsField('{"retry_after":30}'), undefined, "seconds are somebody else's job");
});

test("Retry-After is read as seconds or as an HTTP date", () => {
	assert.equal(parseRetryAfterHeader("120", NOW), 120_000);
	assert.equal(parseRetryAfterHeader(" 60 ", NOW), 60_000, "servers pad the value");
	assert.equal(parseRetryAfterHeader(new Date(NOW + 60_000).toUTCString(), NOW), 60_000);
	assert.equal(parseRetryAfterHeader("", NOW), undefined);
	assert.equal(parseRetryAfterHeader("-30", NOW), undefined, "not a form RFC 9110 defines");
});

test("cooldowns stay inside sane bounds whatever a provider claims", () => {
	assert.equal(clampCooldownMs(Number.NaN), MIN_COOLDOWN_MS);
	assert.equal(clampCooldownMs(0), MIN_COOLDOWN_MS);
	assert.equal(clampCooldownMs(10 * MAX_COOLDOWN_MS), MAX_COOLDOWN_MS);
	assert.equal(clampCooldownMs(90_600.4), 90_600);
});

test("the clock is zero-padded so the status table stays aligned", () => {
	const at = new Date(2030, 0, 2, 9, 5).getTime();
	assert.equal(formatClock(at), "09:05");
	assert.equal(formatDuration(59_999), "1m", "rounding never shows 0s left on a live cooldown");
});
