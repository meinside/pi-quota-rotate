/**
 * Shared types. Kept free of pi imports so the pure logic modules stay
 * testable without a pi installation.
 */

/** What a failed assistant message means for rotation. */
export type Kind = "hard-quota" | "transient" | "other";

/** When to continue the interrupted work automatically after a switch. */
export type ResumePolicy = "always" | "ask" | "unless-tools-ran" | "never";

export type ResumeAction = "resume" | "ask" | "hold";

/** Where a cooldown duration came from, surfaced in `/quota` as exact vs. guessed. */
export type CooldownSource = "header" | "body" | "default";

export interface Classification {
	kind: Kind;
	/** Short human-readable reason, shown in the UI. */
	detail: string;
	/** Set when the provider told us how long to wait. */
	retryAfterMs?: number;
	retryAfterSource?: Exclude<CooldownSource, "default">;
	/** True when the error text looks like a per-day/per-month budget rather than a short throttle. */
	periodic?: boolean;
}

/** One model's cooldown record. Keyed by `provider/modelId`. */
export interface CooldownEntry {
	blockedUntil: number;
	reason: Kind;
	source: CooldownSource;
	detail: string;
	failureCount: number;
	/**
	 * Failures that named a per-day or per-month window, counted separately from
	 * `failureCount`. A provider mixes both shapes on one model — a per-minute
	 * throttle and an exhausted daily budget — and only the latter says anything
	 * about how long the daily guess should be. Absent on records written before
	 * this was split out, which reads as "no periodic failure seen yet".
	 */
	periodicFailureCount?: number;
	/**
	 * Failures of each kind, counted separately for the same reason
	 * `periodicFailureCount` is: the escalating default for one kind must not be
	 * moved on by failures of the other. A model answers per-minute throttles far
	 * more often than it exhausts a budget — and often with a delay of its own, so
	 * those failures never escalated anything — yet counting them made the first
	 * budget failure without a stated reset start at the 24h ceiling. Absent on
	 * records written before this was split out, which reads as "none seen yet".
	 */
	transientFailureCount?: number;
	hardQuotaFailureCount?: number;
	lastFailureAt: number;
}

/** An error text we could not classify, deduplicated by shape. */
export interface UnmatchedEntry {
	count: number;
	firstSeen: number;
	lastSeen: number;
	provider: string;
	status?: number;
	sample: string;
}

export interface StateSnapshot {
	cooldowns: Record<string, CooldownEntry>;
	unmatched: Record<string, UnmatchedEntry>;
}

export interface Config {
	enabled: boolean;
	/**
	 * Rotation order. Entries are `provider/modelId`, and a trailing `*` in the
	 * model id matches a prefix. Empty means "use the session's scoped models".
	 */
	chain: string[];
	/** Wait for the earliest cooldown to expire instead of stopping when every candidate is blocked. */
	waitAndResume: boolean;
	/** Upper bound on switches triggered by a single user prompt. */
	maxRotationsPerRun: number;
	/** Whether a switch also continues the interrupted work. */
	resume: ResumePolicy;
	defaultCooldownMs: { transient: number; hardQuota: number };
	/**
	 * Shortest cooldown accepted for a failure the provider itself describes as a
	 * daily or monthly limit. Such providers sometimes still ask to be retried in
	 * seconds; this is how long the model is set aside anyway.
	 */
	periodicFloorMs: number;
	/** How long a manual model change suppresses automatic rotation. */
	manualOverrideGraceMs: number;
	/** Extra classification patterns, matched case-insensitively against the error text. */
	classify: { hardQuota: string[]; transient: string[] };
	/** Record error texts that no pattern matched, for later diagnosis via `/quota`. */
	recordUnmatched: boolean;
}

/** A rotation candidate resolved against the model registry. */
export interface Candidate {
	key: string;
	provider: string;
	modelId: string;
	contextWindow?: number;
}

export type CandidateState =
	| { status: "current" }
	| { status: "ready" }
	| { status: "blocked"; entry: CooldownEntry }
	/** Failed during this run already; skipped even though its cooldown has expired. */
	| { status: "tried"; entry?: CooldownEntry }
	| { status: "no-auth" };
