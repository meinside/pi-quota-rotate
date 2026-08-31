/**
 * Duration parsing.
 *
 * Providers express "come back later" in three ways: a `Retry-After` header
 * (seconds or an HTTP date), a duration inside the error body (`"38s"`,
 * `"1m30s"`), or a number of milliseconds (`retry_after_ms`). All three land
 * here so the rest of the code only ever sees milliseconds.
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

	let total = 0;
	let matched = false;
	for (const match of hint.matchAll(DURATION_RE)) {
		const amount = Number(match[1]);
		const unit = UNIT_MS[(match[2] ?? "").toLowerCase()];
		if (!Number.isFinite(amount) || unit === undefined) continue;
		total += amount * unit;
		matched = true;
	}
	return matched ? Math.round(total) : undefined;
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
