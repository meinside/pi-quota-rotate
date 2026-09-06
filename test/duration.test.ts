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
	parseRateLimitReset,
	parseRateLimitResetField,
	parseRateLimitResetHeaders,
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

test("a reset is read as an epoch or as a wait, whichever its magnitude says", () => {
	// The unit of X-RateLimit-Reset is not standardized: OpenRouter and Cloudflare send
	// epoch ms, GitHub-style APIs epoch seconds, OpenAI a duration, and some gateways a
	// plain number of seconds. Misreading epoch ms as seconds parks a model for 55,000
	// years; misreading a 60s wait as an epoch unblocks it immediately.
	assert.equal(parseRateLimitReset(String(NOW + 3_600_000), NOW), 3_600_000, "epoch milliseconds");
	assert.equal(parseRateLimitReset(String((NOW + 3_600_000) / 1000), NOW), 3_600_000, "epoch seconds");
	assert.equal(parseRateLimitReset("60", NOW), 60_000, "too small to be an epoch, so it is a wait");
	assert.equal(parseRateLimitReset("6m0s", NOW), 360_000, "a duration, as OpenAI sends it");
	assert.equal(parseRateLimitReset(new Date(NOW + 120_000).toUTCString(), NOW), 120_000);
});

test("a window that already reset is no wait at all, not an unknown one", () => {
	// undefined would fall through to the six-hour default and hold a model that is
	// usable right now; 0 lets the caller's own floors decide.
	assert.equal(parseRateLimitReset(String(NOW - 5_000), NOW), 0);
	assert.equal(parseRateLimitReset("", NOW), undefined);
	assert.equal(parseRateLimitReset(undefined, NOW), undefined);
	assert.equal(parseRateLimitReset("soon", NOW), undefined);
});

test("a reset copied into the error body is found by its field name", () => {
	// OpenRouter nests the headers under error.metadata.headers, so the number is only
	// distinguishable from the token counts beside it by the key it sits under.
	const body = `{"error":{"metadata":{"headers":{"X-RateLimit-Limit":"50","X-RateLimit-Reset":"${NOW + 7_200_000}"}}}}`;
	assert.equal(parseRateLimitResetField(body, NOW), 7_200_000);
	assert.equal(parseRateLimitResetField('{"ratelimit-reset":"90"}', NOW), 90_000);
	assert.equal(parseRateLimitResetField('{"Limit":100000,"Used":100000}', NOW), undefined);
});

test("the request-scoped reset header is preferred over the token one", () => {
	// When both are present the limit that was hit is far more likely to be the request
	// count, and the token window can be much further out.
	assert.equal(
		parseRateLimitResetHeaders({ "x-ratelimit-reset-tokens": "3600", "x-ratelimit-reset-requests": "30" }, NOW),
		30_000,
	);
	assert.equal(parseRateLimitResetHeaders({ "x-ratelimit-reset": String(NOW + 60_000) }, NOW), 60_000);
	assert.equal(parseRateLimitResetHeaders({ "retry-after": "30" }, NOW), undefined, "a different header entirely");
	assert.equal(parseRateLimitResetHeaders({}, NOW), undefined);
});
