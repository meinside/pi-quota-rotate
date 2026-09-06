import assert from "node:assert/strict";
import { test } from "node:test";
import {
	classifyQuota,
	normalizeForDedup,
	piWillRetry,
	splitAnnotations,
} from "../src/classify.ts";

// Error texts in the shapes pi composes them: a status prefix plus the provider's
// JSON body, or the SDK message when it already carried the body.
const OPENAI_QUOTA =
	'429: {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}';
const OPENAI_RATE_LIMIT =
	'429: {"error":{"message":"Rate limit reached for gpt-4o in organization org-x on requests per min (RPM): Limit 500. Please try again in 120ms.","type":"requests","code":"rate_limit_exceeded"}}';
const GROQ_DAILY =
	'429: {"error":{"message":"Rate limit reached for model `llama-3.3-70b` in organization org-x service tier on tokens per day (TPD): Limit 100000, Used 100000. Please try again in 41m30s.","type":"tokens","code":"rate_limit_exceeded"}}';
const GOOGLE_QUOTA =
	'429: {"error":{"code":429,"message":"You exceeded your current quota. Please migrate to Gemini 2.0 Flash Preview.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaMetric":"generate_content_free_tier_requests","quotaId":"GenerateRequestsPerDayPerProjectPerModel"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"38s"}]}}';
const ANTHROPIC_RATE_LIMIT =
	'429: {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}';
const ANTHROPIC_CREDITS =
	'400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';
const OVERFLOW =
	'400: {"error":{"message":"This model\'s maximum context length is 128000 tokens.","code":"context_length_exceeded"}}';
const BAD_KEY = '401: {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}';
const SERVER_ERROR = '503: {"error":{"message":"Service Unavailable"}}';
/** Gemini free tier, per-minute variant: same prose as the daily one, different quota id. */
const GOOGLE_PER_MINUTE =
	'429: {"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.\\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10\\nPlease retry in 21.5s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaMetric":"generate_content_free_tier_requests","quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"21s"}]}}';

const NOW = 1_800_000_000_000;

/**
 * OpenRouter, free model variant, daily cap. Two things make it its own case: the
 * window is named only by the limit's id (`free-models-per-day`), and the reset is
 * stated as an epoch in milliseconds rather than as a wait.
 */
const OPENROUTER_DAILY = `429: {"error":{"message":"Rate limit exceeded: free-models-per-day","code":429,"metadata":{"headers":{"X-RateLimit-Limit":"50","X-RateLimit-Remaining":"0","X-RateLimit-Reset":"${NOW + 18 * 3_600_000}"}}}}`;

/** The same limit hit mid-stream: no status, no headers, prose only. */
const OPENROUTER_MID_STREAM = 'Provider returned error: Rate limit exceeded: free-models-per-day';

test("the length of the window is judged on evidence, not on the word 'quota'", () => {
	// Both bodies read "You exceeded your current quota" and both are hard-quota; only
	// the quota id says whether the window is a day or a minute, and only the daily one
	// may have its seconds-long retry delay overruled.
	const daily = classifyQuota({ errorMessage: GOOGLE_QUOTA });
	assert.equal(daily.kind, "hard-quota");
	assert.equal(daily.periodic, true, "quotaId ...PerDayPerProjectPerModel is the evidence");

	const perMinute = classifyQuota({ errorMessage: GOOGLE_PER_MINUTE });
	assert.equal(perMinute.kind, "hard-quota");
	assert.equal(perMinute.periodic, false, "a per-minute id must not be parked like a daily budget");
	assert.equal(perMinute.retryAfterMs, 21_500, "and its own delay is the one that counts");

	assert.equal(classifyQuota({ errorMessage: GROQ_DAILY }).periodic, true);
	assert.equal(classifyQuota({ errorMessage: ANTHROPIC_CREDITS }).periodic, false, "no window is stated at all");
});

test("quota exhaustion is recognized across provider body shapes", () => {
	for (const text of [OPENAI_QUOTA, GOOGLE_QUOTA, ANTHROPIC_CREDITS]) {
		assert.equal(classifyQuota({ errorMessage: text }).kind, "hard-quota", text.slice(0, 40));
	}
});

test("a per-minute throttle is transient, a per-day budget is not", () => {
	assert.equal(classifyQuota({ errorMessage: OPENAI_RATE_LIMIT }).kind, "transient");
	assert.equal(classifyQuota({ errorMessage: ANTHROPIC_RATE_LIMIT }).kind, "transient");
	assert.equal(classifyQuota({ errorMessage: GROQ_DAILY }).kind, "hard-quota");
});

test("failures that another model cannot fix are left alone", () => {
	assert.equal(classifyQuota({ errorMessage: OVERFLOW }).kind, "other");
	assert.equal(classifyQuota({ errorMessage: BAD_KEY }).kind, "other");
	assert.equal(classifyQuota({ errorMessage: SERVER_ERROR }).kind, "other");
	assert.equal(classifyQuota({ errorMessage: "" }).kind, "other");
});

test("an HTTP status alone is enough to classify", () => {
	assert.equal(classifyQuota({ errorMessage: "no details", status: 402 }).kind, "hard-quota");
	assert.equal(classifyQuota({ errorMessage: "no details", status: 429 }).kind, "transient");
	assert.equal(classifyQuota({ errorMessage: "no details", status: 403 }).kind, "other");
});

test("a status from a request that succeeded is not evidence about a later failure", () => {
	// pi reports a provider response only once the call came back without throwing, so
	// the last status seen is usually a 200 from an earlier request. Preferring it hid
	// the status pi had written into the error text itself.
	const thin = '402: {"error":{"message":"Insufficient funds"}}';
	assert.equal(classifyQuota({ errorMessage: thin }).kind, "hard-quota", "the 402 is all there is to go on");
	assert.equal(classifyQuota({ errorMessage: thin, status: 200 }).kind, "hard-quota");
	assert.equal(classifyQuota({ errorMessage: BAD_KEY, status: 200 }).kind, "other", "and the auth rules still apply");
	assert.equal(classifyQuota({ errorMessage: thin, status: 429 }).kind, "transient", "a real error status still wins");
});

test("an auth failure is never rotated on, even when it mentions quota", () => {
	const text = '403: {"error":{"message":"Permission denied for quota project"}}';
	assert.equal(classifyQuota({ errorMessage: text }).kind, "other");
});

test("a retry delay is taken from the header first, then the body", () => {
	const fromHeader = classifyQuota({ errorMessage: OPENAI_RATE_LIMIT, retryAfterMs: 90_000 });
	assert.equal(fromHeader.retryAfterMs, 90_000);
	assert.equal(fromHeader.retryAfterSource, "header");

	const fromBody = classifyQuota({ errorMessage: GOOGLE_QUOTA });
	assert.equal(fromBody.retryAfterMs, 38_000);
	assert.equal(fromBody.retryAfterSource, "body");

	const compound = classifyQuota({ errorMessage: GROQ_DAILY });
	assert.equal(compound.retryAfterMs, 41 * 60_000 + 30_000);
});

test("token and quota counts in the body are not mistaken for a delay", () => {
	const text = '429: {"error":{"message":"Limit 100000, Used 100000, Requested 512","code":"rate_limit_exceeded"}}';
	assert.equal(classifyQuota({ errorMessage: text }).retryAfterMs, undefined);
});

test("user patterns extend classification", () => {
	const text = "vendor said: BudgetDepleted";
	assert.equal(classifyQuota({ errorMessage: text }).kind, "other");
	assert.equal(
		classifyQuota({ errorMessage: text, extra: { hardQuota: ["BudgetDepleted"], transient: [] } }).kind,
		"hard-quota",
	);
});

test("an unusable user pattern does not break classification", () => {
	const result = classifyQuota({ errorMessage: OPENAI_QUOTA, extra: { hardQuota: ["("], transient: [] } });
	assert.equal(result.kind, "hard-quota");

	// A hand-written config file can hold anything at all, and a thrown TypeError here
	// would lose the classification of a real failure.
	assert.equal(
		classifyQuota({ errorMessage: OPENAI_QUOTA, extra: { hardQuota: [null as never], transient: [42 as never] } }).kind,
		"hard-quota",
	);
});

test("annotations added by other extensions are stripped before classification", () => {
	const annotated = `${OPENAI_QUOTA}\n\n[some-retry-hint] provider returned error; treating this as retryable.`;
	const split = splitAnnotations(annotated);

	assert.deepEqual(split.tags, ["some-retry-hint"]);
	assert.equal(split.core, OPENAI_QUOTA);
	assert.equal(classifyQuota({ errorMessage: annotated }).kind, "hard-quota");
});

test("piWillRetry mirrors pi's view of the whole message, annotations included", () => {
	assert.equal(piWillRetry(OPENAI_QUOTA), false, "pi's non-retryable list wins over the 429");
	assert.equal(piWillRetry(OPENAI_RATE_LIMIT), true);
	assert.equal(piWillRetry(BAD_KEY), false);
	assert.equal(
		piWillRetry(`${BAD_KEY}\n\n[some-hint] provider returned error; treating this as retryable.`),
		true,
		"an annotation can make pi retry something it otherwise would not",
	);
});

test("dedup keys collapse the variable parts of repeated failures", () => {
	const first = normalizeForDedup('429: {"message":"try again in 12.5s","id":"3f2504e0-4f89-11d3-9a0c-0305e82c3301"}');
	const second = normalizeForDedup('429: {"message":"try again in 41s","id":"7b1c9dd0-1111-22d3-9a0c-0305e82c3301"}');
	assert.equal(first, second);
});

test("an OpenRouter free-tier daily cap is dated from its reset, not guessed", () => {
	// The only number in the body is an epoch in milliseconds, nested under
	// error.metadata.headers. Without reading it the cooldown falls back to the
	// six-hour default, which unblocks the model long before midnight UTC and spends a
	// request — and a slot of the rotation budget — rediscovering the same limit.
	const result = classifyQuota({ errorMessage: OPENROUTER_DAILY, now: NOW });
	assert.equal(result.kind, "hard-quota");
	assert.equal(result.periodic, true, "free-models-per-day names the window");
	assert.equal(result.retryAfterMs, 18 * 3_600_000);
	assert.equal(result.retryAfterSource, "body");
});

test("a mid-stream rate limit still classifies with no status and no headers", () => {
	// OpenRouter documents that a limit hit after streaming started arrives as an SSE
	// error, so the HTTP status was already 200 and no error headers exist. The text is
	// all there is, and it has to be enough to recognize the window.
	const result = classifyQuota({ errorMessage: OPENROUTER_MID_STREAM, now: NOW });
	assert.equal(result.kind, "hard-quota");
	assert.equal(result.periodic, true);
});

test("a reset from the response headers dates a periodic limit that stated no wait", () => {
	// The reset may come from a 200 that then failed mid-stream, so it describes the
	// window rather than this failure. That is exactly what a per-day limit needs.
	const dated = classifyQuota({ errorMessage: OPENROUTER_MID_STREAM, resetMs: 18 * 3_600_000, now: NOW });
	assert.equal(dated.retryAfterMs, 18 * 3_600_000);
	assert.equal(dated.retryAfterSource, "header");
});

test("a stale reset never shortens a stated wait, nor dates a short throttle", () => {
	// Two ways the fallback could do harm, both refused: overruling the provider's own
	// guidance for this request, and lending a possibly-rolled-over window boundary to a
	// per-minute throttle, whose cooldown would then be wrong in the unsafe direction.
	const stated = classifyQuota({ errorMessage: GROQ_DAILY, resetMs: 5_000, now: NOW });
	assert.equal(stated.retryAfterMs, 41 * 60_000 + 30_000, "the body said how long to wait");
	assert.equal(stated.retryAfterSource, "body");

	const throttle = classifyQuota({ errorMessage: ANTHROPIC_RATE_LIMIT, resetMs: 30_000, now: NOW });
	assert.equal(throttle.kind, "transient");
	assert.equal(throttle.retryAfterMs, undefined, "a throttle is not a window");
});
