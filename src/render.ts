/**
 * Text formatting for the status table and the transcript records. Kept free of
 * pi and TUI imports so the layout can be unit-tested as plain strings.
 */

import { formatClock, formatDuration } from "./duration.ts";
import type { Candidate, CandidateState, CooldownEntry, UnmatchedEntry } from "./types.ts";

export interface StatusHeader {
	enabled: boolean;
	paused: boolean;
	rotationsThisRun: number;
	maxRotationsPerRun: number;
	manualOverrideUntil?: number;
	chainSource: "config" | "scoped-models" | "none";
}

export interface StatusRow {
	candidate: Candidate;
	state: CandidateState;
}

/**
 * The `/quota` view: chain order, each entry's state, and a marker for how far
 * rotation has moved.
 */
export function formatStatus(header: StatusHeader, rows: StatusRow[], now: number, unmatchedCount: number): string[] {
	const lines: string[] = [];
	lines.push(formatHeaderLine(header, now));
	lines.push("");

	if (rows.length === 0) {
		lines.push("  no candidates - set \"chain\" in quota-rotate.json or scope the session with --models");
	} else {
		const width = Math.max(...rows.map((row) => row.candidate.key.length));
		for (const [index, row] of rows.entries()) {
			lines.push(formatRow(index + 1, row, width, now));
		}
	}

	if (unmatchedCount > 0) {
		lines.push("");
		lines.push(`  ${unmatchedCount} unclassified error shape(s) recorded - see /quota unmatched`);
	}
	return lines;
}

function formatHeaderLine(header: StatusHeader, now: number): string {
	const parts: string[] = [];
	if (!header.enabled) parts.push("disabled");
	else if (header.paused) parts.push("paused");
	else parts.push("auto-rotate on");

	parts.push(`chain from ${header.chainSource}`);
	parts.push(`${header.rotationsThisRun}/${header.maxRotationsPerRun} rotations this run`);

	if (header.manualOverrideUntil !== undefined && header.manualOverrideUntil > now) {
		parts.push(`manual choice held for ${formatDuration(header.manualOverrideUntil - now)}`);
	}
	return `quota-rotate  ${parts.join("  ·  ")}`;
}

function formatRow(position: number, row: StatusRow, keyWidth: number, now: number): string {
	const marker = row.state.status === "current" ? "▶" : " ";
	const key = row.candidate.key.padEnd(keyWidth);
	return `${marker} ${position}. ${key}  ${describeState(row.state, now)}`;
}

function describeState(state: CandidateState, now: number): string {
	switch (state.status) {
		case "current":
			return "● in use";
		case "ready":
			return "○ ready";
		case "no-auth":
			return "— no credentials";
		case "tried":
			return `↺ tried this run${state.entry ? ` (${state.entry.detail})` : ""}`;
		case "blocked":
			return formatBlocked(state.entry, now);
	}
}

function formatBlocked(entry: CooldownEntry, now: number): string {
	const icon = entry.reason === "hard-quota" ? "⛔ exhausted" : "⏳ cooling";
	const remaining = Math.max(entry.blockedUntil - now, 0);
	const precision = entry.source === "default" ? "~" : "";
	return `${icon}  until ${precision}${formatClock(entry.blockedUntil)} (${formatDuration(remaining)} left, ${entry.detail})`;
}

/** One-line summary of a switch, for the transcript record. */
export function formatSwitch(from: string, to: string, detail: string): string {
	return `${from} → ${to}  (${detail})`;
}

/**
 * Shown when a switch happened but the work was left for the user to continue,
 * because something with side effects had already run.
 */
export function formatHeld(from: string, to: string, detail: string): string[] {
	return [
		`⏸ switched to ${to} — not continuing on its own`,
		`   ${from} ${detail}. Files or commands were already touched in this turn,`,
		"   so review where things stand and say anything to carry on.",
	];
}

/**
 * The panel shown when no candidate can be used any more.
 *
 * A model that failed earlier in this run is listed too, even if its cooldown has
 * since expired: leaving it out would show a shorter chain than the user
 * configured and make the report look like it stopped early.
 */
export function formatExhausted(rows: StatusRow[], now: number, waitAndResume: boolean): string[] {
	const lines = ["⛔ every candidate model is out of quota - the turn stopped here"];
	const listed = rows.filter((row) => row.state.status === "blocked" || row.state.status === "tried");
	const width = listed.length > 0 ? Math.max(...listed.map((row) => row.candidate.key.length)) : 0;

	for (const row of listed) {
		lines.push(`   ${row.candidate.key.padEnd(width)}  ${describeState(row.state, now)}`);
	}

	lines.push(
		waitAndResume
			? "   waiting for the earliest cooldown to expire, then continuing automatically"
			: "   /quota for details · Ctrl+P to switch by hand · say anything to retry",
	);
	return lines;
}

/**
 * Shown when the run has spent the switches the user allowed it.
 *
 * A notification alone disappears; the transcript is where "why did it stop
 * there" is answered later.
 *
 * `parkedOn` is the model the session was left on when the exhausted one could be
 * stepped off. Saying "stopped on <exhausted model>" while the session had in fact
 * been moved would send the user to Ctrl+P for a switch that already happened.
 */
export function formatBudgetSpent(rotations: number, max: number, currentKey: string, parkedOn?: string): string[] {
	if (parkedOn === undefined) {
		return [
			`⏸ rotation limit reached (${rotations}/${max}) — stopped on ${currentKey}`,
			"   raise maxRotationsPerRun in quota-rotate.json, or say anything to carry on from here.",
		];
	}
	return [
		`⏸ rotation limit reached (${rotations}/${max}) — ${currentKey} is exhausted, so the work stopped here`,
		`   the session was moved to ${parkedOn}, so say anything to carry on from there.`,
		"   raise maxRotationsPerRun in quota-rotate.json to let one request rotate further.",
	];
}

/** `/quota unmatched`: error shapes no pattern recognized, most frequent first. */
export function formatUnmatched(unmatched: Record<string, UnmatchedEntry>): string[] {
	const entries = Object.entries(unmatched).sort((a, b) => b[1].count - a[1].count);
	if (entries.length === 0) return ["quota-rotate  no unclassified errors recorded"];

	const lines = [`quota-rotate  ${entries.length} unclassified error shape(s)`, ""];
	for (const [hash, entry] of entries) {
		const status = entry.status === undefined ? "" : ` ${entry.status}`;
		lines.push(`  ${hash}  ×${entry.count}  ${entry.provider}${status}  last ${formatClock(entry.lastSeen)}`);
		lines.push(`      ${entry.sample.replaceAll("\n", " ").slice(0, 160)}`);
	}
	return lines;
}
