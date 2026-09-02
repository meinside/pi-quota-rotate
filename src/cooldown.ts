/**
 * Cooldown bookkeeping.
 *
 * A provider rarely tells us how much quota is left, so "is this model usable"
 * is inferred: a model that just failed is put on a cooldown, and repeated
 * failures make that cooldown grow. A wrong guess costs one wasted request,
 * which is why estimating is acceptable here.
 */

import { clampCooldownMs } from "./duration.ts";
import type { Classification, Config, CooldownEntry, CooldownSource, Kind } from "./types.ts";

/** Growth applied when a model fails again right after its cooldown expired. */
const ESCALATION = [1, 5, 30, 360] as const;

/**
 * Build the cooldown for a model that just failed.
 *
 * The duration comes from the provider when it said so (`Retry-After`, or a
 * delay in the body) and from the configured default otherwise. Consecutive
 * failures multiply the default, so an underestimated daily limit converges to
 * a long cooldown on its own instead of being retried every minute forever.
 *
 * One case overrides the provider: a limit the error itself describes as daily
 * or monthly, together with a wait of seconds. Google's free tier does exactly
 * this — `quotaId: ...PerDayPerProjectPerModel` with `retryDelay: 46s` — and
 * taking the 46s at face value puts an exhausted model back at the top of the
 * chain a minute later, so rotation ping-pongs between the first two entries
 * instead of moving down the list. The provider's number is still a floor for
 * when we may retry; it is not accepted as a ceiling.
 *
 * That floor escalates on its own counter. The same model also answers ordinary
 * per-minute throttles, and those arrive far more often; counting them towards
 * the daily guess made the first genuine daily failure inherit their escalation
 * and jump straight to the 24h clamp, holding a model long after its quota had
 * reset. Only failures that named a long window may lengthen the guess about
 * that window.
 *
 * The same separation applies to the two defaults. A failure the provider dated
 * itself escalates nothing, but it is still a failure, so counting every one of
 * them towards both defaults made three stated per-minute throttles push the
 * *first* undated budget failure to `hardQuota * 360` — the 24h clamp — and a
 * single throttle after a few budget failures into a six-hour hold. Each default
 * escalates on failures of its own kind only.
 */
export function nextCooldown(
	classification: Classification,
	previous: CooldownEntry | undefined,
	config: Config,
	now: number,
): CooldownEntry {
	const kind: Kind = classification.kind;
	const failureCount = (previous?.failureCount ?? 0) + 1;
	const periodicFailureCount = (previous?.periodicFailureCount ?? 0) + (classification.periodic ? 1 : 0);
	const transientFailureCount = (previous?.transientFailureCount ?? 0) + (kind === "transient" ? 1 : 0);
	const hardQuotaFailureCount = (previous?.hardQuotaFailureCount ?? 0) + (kind === "hard-quota" ? 1 : 0);

	let source: CooldownSource = "default";
	let ms: number;

	if (classification.retryAfterMs !== undefined && classification.retryAfterMs > 0) {
		source = classification.retryAfterSource ?? "body";
		// A second of slack, so the next attempt lands after the window rather than on it.
		ms = classification.retryAfterMs + 1000;
		if (classification.periodic) {
			const floor = config.periodicFloorMs * escalationFactor(periodicFailureCount);
			// Reported as a guess, because past this point it is ours and not the provider's.
			if (floor > ms) {
				ms = floor;
				source = "default";
			}
		}
	} else if (kind === "hard-quota") {
		ms = config.defaultCooldownMs.hardQuota * escalationFactor(hardQuotaFailureCount);
	} else {
		ms = config.defaultCooldownMs.transient * escalationFactor(transientFailureCount);
	}

	return {
		blockedUntil: now + clampCooldownMs(ms),
		reason: kind,
		source,
		detail: classification.detail,
		failureCount,
		periodicFailureCount,
		transientFailureCount,
		hardQuotaFailureCount,
		lastFailureAt: now,
	};
}

function escalationFactor(failureCount: number): number {
	const index = Math.min(failureCount, ESCALATION.length) - 1;
	return ESCALATION[Math.max(index, 0)] ?? 1;
}

export function isBlocked(entry: CooldownEntry | undefined, now: number): boolean {
	return entry !== undefined && entry.blockedUntil > now;
}

/**
 * Drop expired records, but keep the failure count of a model that failed
 * recently so escalation survives the cooldown it caused.
 */
export function pruneCooldowns(
	cooldowns: Record<string, CooldownEntry>,
	now: number,
	memoryMs: number,
): Record<string, CooldownEntry> {
	const kept: Record<string, CooldownEntry> = {};
	for (const [key, entry] of Object.entries(cooldowns)) {
		if (entry.blockedUntil > now || now - entry.lastFailureAt < memoryMs) kept[key] = entry;
	}
	return kept;
}

/** Earliest moment any of the given models becomes usable again. */
export function earliestUnblockAt(entries: CooldownEntry[]): number | undefined {
	let earliest: number | undefined;
	for (const entry of entries) {
		if (earliest === undefined || entry.blockedUntil < earliest) earliest = entry.blockedUntil;
	}
	return earliest;
}
