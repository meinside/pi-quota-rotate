/**
 * Duration parsing.
 *
 * Providers express "come back later" in four ways: a `Retry-After` header
 * (seconds or an HTTP date), a duration inside the error body (`"38s"`,
 * `"1m30s"`), a number of milliseconds (`retry_after_ms`), or the absolute
 * moment the window resets (`X-RateLimit-Reset`). All four land here so the rest
 * of the code only ever sees milliseconds.
 */

const HOUR_MS = 3_600_000;

/** Never trust a provider-supplied wait longer than this. */
export const MAX_COOLDOWN_MS = 24 * HOUR_MS;
/** Never cool a model down for less than this, so a tight loop cannot form. */
export const MIN_COOLDOWN_MS = 5_000;

export function clampCooldownMs(ms: number): number {
	if (!Number.isFinite(ms) || ms <= 0) return MIN_COOLDOWN_MS;
	return Math.min(Math.max(Math.round(ms), MIN_COOLDOWN_MS), MAX_COOLDOWN_MS);
}

/**
 * Parse a `Retry-After` header value. Both forms from RFC 9110 are accepted:
 * delta-seconds and an HTTP date. Returns undefined for anything else.
 */
export function parseRetryAfterHeader(value: string | undefined, now: number): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;

	if (/^\d+(\.\d+)?$/.test(trimmed)) {
		return Math.round(Number(trimmed) * 1000);
	}

	const date = Date.parse(trimmed);
	if (Number.isNaN(date)) return undefined;
	const delta = date - now;
	return delta > 0 ? delta : 0;
}

const DURATION_RE = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)(?![a-z])/giu;

/**
 * Sum every `<number><unit>` component in a string, or undefined if there is
 * none. Shared by the two callers that need it for opposite reasons: free-form
 * prose, where a hint must be found first, and a header whose whole value is the
 * duration (`6m0s`).
 */
function sumDurationComponents(text: string): number | undefined {
	let total = 0;
	let matched = false;
	for (const match of text.matchAll(DURATION_RE)) {
		const amount = Number(match[1]);
		const unit = UNIT_MS[(match[2] ?? "").toLowerCase()];
		if (!Number.isFinite(amount) || unit === undefined) continue;
		total += amount * unit;
		matched = true;
	}
	return matched ? Math.round(total) : undefined;
}

const UNIT_MS: Record<string, number> = {
	ms: 1,
	millisecond: 1,
	milliseconds: 1,
	s: 1000,
	sec: 1000,
	secs: 1000,
	second: 1000,
	seconds: 1000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: HOUR_MS,
	hour: HOUR_MS,
	hours: HOUR_MS,
};

/**
 * Pull a wait duration out of free-form error text.
 *
 * Only text that reads like retry guidance is considered, so token counts and
 * quota numbers elsewhere in the body cannot be mistaken for a delay. Adjacent
 * components are summed, which is how providers write `1m30s`.
 */
export function parseDurationText(text: string): number | undefined {
	const hint = findRetryHint(text);
	if (!hint) return undefined;
	return sumDurationComponents(hint);
}

const RETRY_HINT_RE =
	/(?:retry[_ -]?delay|retry[_ -]?after|retryafter|try again in|retry in|wait(?:\s+for)?|available in|resets? in)\D{0,12}([\d.]+\s*[a-z]+(?:\s*[\d.]+\s*[a-z]+)?)/iu;

function findRetryHint(text: string): string | undefined {
	const match = RETRY_HINT_RE.exec(text);
	return match?.[1];
}

/** `retry_after_ms: 1500` and friends, which some gateways return instead of a duration string. */
const RETRY_AFTER_MS_RE = /"?retry[_-]?after[_-]?ms"?\s*[:=]\s*"?(\d+)"?/iu;

export function parseRetryAfterMsField(text: string): number | undefined {
	const match = RETRY_AFTER_MS_RE.exec(text);
	if (!match?.[1]) return undefined;
	const ms = Number(match[1]);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Smallest value treated as an absolute epoch rather than a delta. Epoch seconds
 * passed 1e9 in 2001 and reach 1e10 in 2286, so anything above this is a date
 * and anything below it is a number of seconds to wait.
 */
const EPOCH_SECONDS_FLOOR = 1e9;
/** Above this an epoch is in milliseconds: epoch ms passed 1e11 in 1973. */
const EPOCH_MS_FLOOR = 1e11;

/**
 * How long until a rate-limit window resets, from a value that may be an absolute
 * epoch or a wait.
 *
 * `X-RateLimit-Reset` has no single meaning across gateways: OpenRouter and
 * Cloudflare send epoch milliseconds, GitHub-style APIs send epoch seconds,
 * OpenAI sends a duration (`6m0s`), and some send plain seconds to wait. The
 * magnitude separates the epochs from the deltas, which is unambiguous for any
 * date this code will ever see.
 *
 * A window that has already reset yields 0 rather than undefined: "no wait
 * needed" is an answer, and the caller's floors decide what to do with it.
 */
export function parseRateLimitReset(value: string | undefined, now: number): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;

	if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
		const amount = Number(trimmed);
		if (!Number.isFinite(amount)) return undefined;
		if (amount >= EPOCH_MS_FLOOR) return Math.max(Math.round(amount - now), 0);
		if (amount >= EPOCH_SECONDS_FLOOR) return Math.max(Math.round(amount * 1000 - now), 0);
		return Math.round(amount * 1000);
	}

	const duration = sumDurationComponents(trimmed);
	if (duration !== undefined) return duration;

	const date = Date.parse(trimmed);
	if (Number.isNaN(date)) return undefined;
	return Math.max(date - now, 0);
}

/**
 * `X-RateLimit-Reset` copied into the error body, which is where OpenRouter puts
 * it (`error.metadata.headers`). Matched on the field name so the bare number
 * cannot be confused with the token counts around it.
 */
const RESET_FIELD_RE = /"?x?-?rate[_-]?limit[_-]?reset(?:[_-](?:requests|tokens))?"?\s*[:=]\s*"?([^",}\s]+)"?/iu;

export function parseRateLimitResetField(text: string, now: number): number | undefined {
	const match = RESET_FIELD_RE.exec(text);
	return match?.[1] === undefined ? undefined : parseRateLimitReset(match[1], now);
}

/**
 * Header names gateways use for the window reset, in the order they are trusted.
 * The request-scoped ones come first: when both are present, the limit that was
 * hit is far more likely to be the request count than the token budget.
 */
const RESET_HEADERS = [
	"x-ratelimit-reset",
	"ratelimit-reset",
	"x-ratelimit-reset-requests",
	"x-ratelimit-reset-tokens",
] as const;

/** First usable window reset among the response headers, as a wait in milliseconds. */
export function parseRateLimitResetHeaders(
	headers: Record<string, string | undefined>,
	now: number,
): number | undefined {
	for (const name of RESET_HEADERS) {
		const parsed = parseRateLimitReset(headers[name], now);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

/** Human-readable duration for the UI: `4m`, `2h 30m`, `18s`. */
export function formatDuration(ms: number): string {
	if (ms <= 0) return "0s";
	const totalSeconds = Math.round(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	return `${seconds}s`;
}

/** Wall-clock time for the UI, in the local timezone. */
export function formatClock(at: number): string {
	const date = new Date(at);
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}
