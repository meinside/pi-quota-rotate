/**
 * Error classification.
 *
 * Two independent questions are answered here, and keeping them apart is what
 * makes the extension robust:
 *
 *   piWillRetry()  - will pi's own auto-retry restart this turn on the same
 *                    model? Used only for status text, never to decide whether
 *                    to rotate.
 *   classifyQuota() - is this a quota problem, and for how long should the model
 *                    be considered unusable?
 *
 * Both work on text alone. Provider-specific knowledge is limited to a handful
 * of generic signals (HTTP status, standard headers, common JSON field names),
 * because pi speaks to ~40 providers through only three error body shapes:
 * OpenAI-compatible, Google, and Anthropic.
 *
 * Other extensions may append their own annotation blocks to an error message.
 * Those blocks are stripped before quota classification (so they cannot skew
 * it) but kept for piWillRetry (because pi matches the whole string).
 */

import { parseDurationText, parseRateLimitResetField, parseRetryAfterMsField } from "./duration.ts";
import type { Classification } from "./types.ts";

// ---------------------------------------------------------------- annotations

/**
 * A trailing `\n\n[some-tag] ...` block is the convention extensions use to
 * annotate a provider error. Strip those to recover the provider's own text.
 */
const ANNOTATION_BLOCK_RE = /\n\n\[[a-z0-9][a-z0-9-]*\][^\n]*(?:\n[^\n[][^\n]*)*/giu;

export interface SplitText {
	/** The provider's own error text, with extension annotations removed. */
	core: string;
	/** Annotation tags found, in order. Shown in `/quota` so a surprising retry is explainable. */
	tags: string[];
}

export function splitAnnotations(text: string): SplitText {
	const tags: string[] = [];
	const core = text
		.replace(ANNOTATION_BLOCK_RE, (block) => {
			const tag = /\[([a-z0-9][a-z0-9-]*)\]/iu.exec(block);
			if (tag?.[1]) tags.push(tag[1]);
			return "";
		})
		.trim();
	return { core: core.length > 0 ? core : text.trim(), tags };
}

// ---------------------------------------------------------------- pi's own view

function pattern(parts: string[]): RegExp {
	return new RegExp(parts.join("|"), "iu");
}

/**
 * Mirrors pi's non-retryable list (`packages/ai/src/utils/retry.ts`). pi checks
 * this before its retryable list, so anything here fails fast on pi's side.
 */
const PI_NON_RETRYABLE = pattern([
	"GoUsageLimitError",
	"FreeUsageLimitError",
	"Monthly usage limit reached",
	"available balance",
	"insufficient_quota",
	"out of budget",
	"quota exceeded",
	"billing",
]);

/** Mirrors pi's retryable list. */
const PI_RETRYABLE = pattern([
	"overloaded",
	"rate.?limit",
	"too many requests",
	"429",
	"500",
	"502",
	"503",
	"504",
	"524",
	"service.?unavailable",
	"server.?error",
	"internal.?error",
	"provider.?returned.?error",
	"exceeded request buffer limit while retrying upstream",
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	"other side closed",
	"fetch failed",
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	"terminated",
	"websocket.?closed",
	"websocket.?error",
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",
	"retry delay",
	"you can retry your request",
	"try your request again",
	"please retry your request",
	"ResourceExhausted",
]);

/**
 * Whether pi's auto-retry would consider this error transient. This is a mirror
 * of pi's classifier, so it can drift when pi changes; it only affects wording
 * in `/quota`, never the rotation decision. Pass the full error text, including
 * any annotations, because that is what pi matches.
 */
export function piWillRetry(fullText: string): boolean {
	if (fullText.length === 0) return false;
	if (PI_NON_RETRYABLE.test(fullText)) return false;
	return PI_RETRYABLE.test(fullText);
}

// ---------------------------------------------------------------- quota view

/** Handled by pi's compaction, not by us. */
const CONTEXT_OVERFLOW = pattern([
	"context_length_exceeded",
	"context length",
	"context window",
	"maximum context",
	"prompt is too long",
	"input is too long",
	"too many tokens",
	"reduce the length",
]);

/** Rotating to another model cannot fix a credential problem. */
const AUTH_FAILURE = pattern([
	"invalid.?api.?key",
	"api key not valid",
	"incorrect api key",
	"unauthorized",
	"authentication",
	"permission.?denied",
	"forbidden",
	"invalid_?_?token",
	"expired.?token",
]);

/** Budget or credit exhaustion: nothing will change until the user acts or the period rolls over. */
const HARD_QUOTA = pattern([
	"insufficient_quota",
	"quota exceeded",
	"exceeded your current quota",
	"out of (?:budget|credits?)",
	"credit balance is too low",
	"no credits",
	"billing",
	"payment required",
	"available balance",
	"usage limit reached",
	"GoUsageLimitError",
	"FreeUsageLimitError",
]);

/**
 * A limit measured in days or months rather than seconds.
 *
 * Matched against the error text *and* the flattened JSON fields, so a quota id
 * like `GenerateRequestsPerDayPerProjectPerModel-FreeTier` counts as evidence
 * even when the prose does not say "daily". That id is what separates a genuine
 * daily budget from a per-minute throttle, and the two must not share a cooldown
 * length.
 */
const PERIODIC_LIMIT = pattern([
	"per.?day",
	"perday",
	"daily",
	"per.?month",
	"permonth",
	"monthly",
	"\\bTPD\\b",
	"\\bRPD\\b",
	"free-models-per-day",
	"requests?.?per.?day",
	"tokens?.?per.?day",
]);

/** A short throttle: try again in seconds or minutes. */
const RATE_LIMIT = pattern([
	"rate.?limit",
	"too many requests",
	"ResourceExhausted",
	"RESOURCE_EXHAUSTED",
	"\\b429\\b",
	"quota",
	"throttl",
	"slow down",
]);

/** Transport or upstream failures. Switching models does not help, so we stay out. */
const INFRASTRUCTURE = pattern([
	"\\b5\\d\\d\\b",
	"service.?unavailable",
	"server.?error",
	"internal.?error",
	"overloaded",
	"network.?error",
	"connection.?(?:error|refused|lost|reset)",
	"fetch failed",
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"socket hang up",
	"timed? out",
	"timeout",
	"terminated",
	"websocket",
	"ended without",
	"stream ended",
	"http2",
]);

export interface ClassifyInput {
	/** Assistant `errorMessage`, exactly as pi finalized it. */
	errorMessage: string;
	/**
	 * HTTP status observed for the failing request, when the provider exposed one.
	 * Only an error status is evidence: pi reports a response status on the success
	 * path, so a leftover `200` must not be preferred over the status pi wrote into
	 * the error text itself.
	 */
	status?: number;
	/** `Retry-After`, as sent by the provider. */
	retryAfterMs?: number;
	/**
	 * `X-RateLimit-Reset` from the response headers, already converted to a wait.
	 *
	 * Kept apart from `retryAfterMs` because it may come from a response that
	 * *succeeded*: a gateway can start streaming with a 200 and only then report a
	 * rate limit inside the stream, at which point the headers of that same 200 are
	 * the only place the window boundary was ever stated. A reset describes the
	 * window rather than this failure, so it is used only where a window is what we
	 * are trying to measure (see `periodic` in `classifyQuota`).
	 */
	resetMs?: number;
	/**
	 * Clock used to turn an absolute reset epoch in the body into a wait. Defaults
	 * to now; passed explicitly by tests so classification stays a pure function of
	 * its input.
	 */
	now?: number;
	/** Extra patterns from user config. */
	extra?: { hardQuota: string[]; transient: string[] };
}

/**
 * Decide what a failed request means for rotation.
 *
 * Order matters: everything we must not touch is excluded first, so a false
 * positive cannot pull an auth or overflow failure into rotation.
 */
export function classifyQuota(input: ClassifyInput): Classification {
	const { core } = splitAnnotations(input.errorMessage);
	if (core.length === 0) return { kind: "other", detail: "no error text" };

	const status = errorStatus(input.status) ?? extractStatus(core);
	const fields = extractFields(core);
	const haystack = `${core}\n${fields}`;

	if (CONTEXT_OVERFLOW.test(haystack)) return { kind: "other", detail: "context overflow" };
	if (status === 401 || status === 403 || AUTH_FAILURE.test(haystack)) {
		return { kind: "other", detail: "authentication" };
	}

	const retryAfter = pickRetryAfter(input, haystack);
	const extraHard = input.extra?.hardQuota ?? [];
	const extraTransient = input.extra?.transient ?? [];

	if (matchesAny(haystack, extraHard) || HARD_QUOTA.test(haystack) || status === 402) {
		// `periodic` says the *window* is known to be long, which is a different claim
		// from "the budget is exhausted": a per-minute throttle can also be phrased as
		// an exceeded quota. Only real evidence of a day/month window sets it.
		const periodic = PERIODIC_LIMIT.test(haystack);
		return {
			kind: "hard-quota",
			detail: "quota or credit exhausted",
			...withReset(retryAfter, input.resetMs, periodic),
			periodic,
		};
	}

	const rateLimited = status === 429 || RATE_LIMIT.test(haystack) || matchesAny(haystack, extraTransient);
	if (rateLimited) {
		if (PERIODIC_LIMIT.test(haystack)) {
			return {
				kind: "hard-quota",
				detail: "daily or monthly limit reached",
				...withReset(retryAfter, input.resetMs, true),
				periodic: true,
			};
		}
		return { kind: "transient", detail: "rate limited", ...retryAfter };
	}

	if (INFRASTRUCTURE.test(haystack)) return { kind: "other", detail: "provider or network failure" };

	return { kind: "other", detail: "unrecognized" };
}

function errorStatus(status: number | undefined): number | undefined {
	return status !== undefined && status >= 400 ? status : undefined;
}

function matchesAny(text: string, patterns: string[]): boolean {
	for (const raw of patterns) {
		if (typeof raw !== "string" || raw.length === 0) continue;
		try {
			if (new RegExp(raw, "iu").test(text)) return true;
		} catch {
			// An unusable user pattern must not break classification.
		}
	}
	return false;
}

type RetryAfter = Pick<Classification, "retryAfterMs" | "retryAfterSource">;

/**
 * Fall back to the window reset when the provider stated no wait for this failure.
 *
 * Only for a periodic limit, and only as a fallback. A reset can be read from a
 * response that succeeded, so it may describe a per-minute window that has since
 * rolled over; taking it for a short throttle would shorten a cooldown on stale
 * evidence. For a day-long window it is the one number that is both available and
 * correct, and `periodicFloorMs` still guards the case where it is too small.
 */
function withReset(stated: RetryAfter, resetMs: number | undefined, periodic: boolean): RetryAfter {
	if (stated.retryAfterMs !== undefined) return stated;
	if (!periodic || resetMs === undefined || resetMs <= 0) return stated;
	return { retryAfterMs: resetMs, retryAfterSource: "header" };
}

function pickRetryAfter(input: ClassifyInput, haystack: string): RetryAfter {
	if (input.retryAfterMs !== undefined) {
		return { retryAfterMs: input.retryAfterMs, retryAfterSource: "header" };
	}
	const fromField = parseRetryAfterMsField(haystack);
	if (fromField !== undefined) return { retryAfterMs: fromField, retryAfterSource: "body" };
	const fromText = parseDurationText(haystack);
	if (fromText !== undefined) return { retryAfterMs: fromText, retryAfterSource: "body" };
	// Last, because a reset states when the window ends rather than what this failure
	// asks for: any explicit retry guidance above is the provider talking about *this*
	// request and wins.
	const fromReset = parseRateLimitResetField(haystack, input.now ?? Date.now());
	if (fromReset !== undefined && fromReset > 0) return { retryAfterMs: fromReset, retryAfterSource: "body" };
	return {};
}

// ---------------------------------------------------------------- body probing

/** `"429: {...}"` is how pi composes a provider error whose body it could recover. */
const LEADING_STATUS_RE = /(?:^|\s)\((\d{3})\)|^(\d{3})\s*:/u;

function extractStatus(text: string): number | undefined {
	const match = LEADING_STATUS_RE.exec(text);
	const raw = match?.[1] ?? match?.[2];
	if (!raw) return undefined;
	const status = Number(raw);
	return status >= 100 && status <= 599 ? status : undefined;
}

const INTERESTING_KEYS = new Set(["status", "code", "type", "reason", "quotaid", "quotametric", "retrydelay"]);

/**
 * Flatten the interesting parts of any JSON object embedded in the error text.
 *
 * The three body shapes nest these keys differently — OpenAI puts `type` under
 * `error`, Google puts `status` under `error` plus a `details[].retryDelay`,
 * Anthropic wraps `error.type` — so the walk is recursive and shape-agnostic
 * rather than three separate parsers.
 */
function extractFields(text: string): string {
	const parts: string[] = [];
	for (const value of extractJsonValues(text)) {
		collect(value, parts, 0);
	}
	return parts.join(" ");
}

function collect(value: unknown, out: string[], depth: number): void {
	if (depth > 8 || out.length > 64) return;
	if (Array.isArray(value)) {
		for (const item of value) collect(item, out, depth + 1);
		return;
	}
	if (typeof value !== "object" || value === null) return;

	for (const [key, child] of Object.entries(value)) {
		if (INTERESTING_KEYS.has(key.toLowerCase()) && (typeof child === "string" || typeof child === "number")) {
			out.push(`${key}=${child}`);
		}
		collect(child, out, depth + 1);
	}
}

/** Find balanced `{...}` runs and parse the ones that are valid JSON. */
function extractJsonValues(text: string, limit = 3): unknown[] {
	const found: unknown[] = [];
	for (let i = 0; i < text.length && found.length < limit; i++) {
		if (text[i] !== "{") continue;
		const end = matchBrace(text, i);
		if (end === -1) break;
		try {
			found.push(JSON.parse(text.slice(i, end + 1)));
			i = end;
		} catch {
			// Not JSON; keep scanning from the next character.
		}
	}
	return found;
}

function matchBrace(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

// ---------------------------------------------------------------- dedup key

/**
 * Collapse the variable parts of an error text so repeated failures of the same
 * shape share one key. Keeps the unmatched table bounded by the number of
 * distinct error shapes instead of the number of failures.
 */
export function normalizeForDedup(text: string): string {
	return splitAnnotations(text)
		.core.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<uuid>")
		.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}\S*/gu, "<ts>")
		.replace(/\d+(?:\.\d+)?/gu, "<n>")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, 2000);
}
