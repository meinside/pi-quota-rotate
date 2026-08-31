/**
 * Persistence.
 *
 * The state file is append-only JSONL with a tolerant reader, the same shape pi
 * uses for sessions. That choice matters for two reasons:
 *
 *   - Several pi processes can run at once. `O_APPEND` writes do not overwrite
 *     each other, so two sessions share cooldown knowledge instead of clobbering
 *     it — when one session learns a model is exhausted, the others skip it.
 *   - A crash mid-write costs one truncated line, which the reader skips, rather
 *     than the whole file as a rewrite would.
 *
 * The file is folded into a single snapshot record once it grows past a
 * threshold. That is the only rewrite, and it goes through a temp file plus
 * rename so an interrupted fold leaves the previous file intact.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CooldownEntry, StateSnapshot, UnmatchedEntry } from "./types.ts";

/** Lines allowed before the file is folded into a snapshot. */
const FOLD_THRESHOLD_LINES = 200;
/** Distinct unmatched error shapes kept; the least recently seen are dropped. */
const MAX_UNMATCHED_KEYS = 200;
/** Error text kept per unmatched shape. Also keeps every record inside one write syscall. */
export const MAX_SAMPLE_CHARS = 500;

type Record_ =
	| { t: "snapshot"; at: number; cooldowns: Record<string, CooldownEntry>; unmatched: Record<string, UnmatchedEntry> }
	| { t: "cooldown"; at: number; key: string; e: CooldownEntry }
	| { t: "clear"; at: number; key: string }
	| { t: "unmatched"; at: number; h: string; provider: string; status?: number; sample: string };

export class StateStore {
	readonly path: string;
	private cooldowns: Record<string, CooldownEntry> = {};
	private unmatched: Record<string, UnmatchedEntry> = {};
	private lines = 0;

	constructor(dir: string, fileName = "state.jsonl") {
		this.path = join(dir, fileName);
	}

	/** Read the file, applying records in order. Unparsable lines are skipped. */
	load(): StateSnapshot {
		this.cooldowns = {};
		this.unmatched = {};
		this.lines = 0;

		let content: string;
		try {
			content = readFileSync(this.path, "utf8");
		} catch {
			return this.current();
		}

		for (const line of content.split("\n")) {
			if (line.trim().length === 0) continue;
			this.lines++;
			let record: Record_;
			try {
				record = JSON.parse(line) as Record_;
			} catch {
				continue;
			}
			this.apply(record);
		}
		return this.current();
	}

	private apply(record: Record_): void {
		switch (record?.t) {
			case "snapshot":
				this.cooldowns = record.cooldowns ?? {};
				this.unmatched = record.unmatched ?? {};
				break;
			case "cooldown":
				if (record.key && record.e) this.cooldowns[record.key] = record.e;
				break;
			case "clear":
				if (record.key === "*") this.cooldowns = {};
				else if (record.key) delete this.cooldowns[record.key];
				break;
			case "unmatched": {
				if (!record.h) break;
				const existing = this.unmatched[record.h];
				if (existing) {
					existing.count++;
					existing.lastSeen = record.at;
				} else {
					this.unmatched[record.h] = {
						count: 1,
						firstSeen: record.at,
						lastSeen: record.at,
						provider: record.provider,
						status: record.status,
						sample: record.sample,
					};
				}
				break;
			}
			default:
				break;
		}
	}

	current(): StateSnapshot {
		return { cooldowns: this.cooldowns, unmatched: this.unmatched };
	}

	setCooldown(key: string, entry: CooldownEntry): void {
		this.cooldowns[key] = entry;
		this.append({ t: "cooldown", at: Date.now(), key, e: entry });
	}

	clearCooldown(key: string): void {
		delete this.cooldowns[key];
		this.append({ t: "clear", at: Date.now(), key });
	}

	clearAllCooldowns(): void {
		this.cooldowns = {};
		this.append({ t: "clear", at: Date.now(), key: "*" });
	}

	recordUnmatched(hash: string, provider: string, status: number | undefined, sample: string): void {
		const at = Date.now();
		this.apply({ t: "unmatched", at, h: hash, provider, status, sample });
		this.append({ t: "unmatched", at, h: hash, provider, status, sample: sample.slice(0, MAX_SAMPLE_CHARS) });
	}

	/** Replace the file with one snapshot record. Called at session start only. */
	fold(prunedCooldowns: Record<string, CooldownEntry>): void {
		this.cooldowns = prunedCooldowns;
		this.unmatched = capUnmatched(this.unmatched);
		if (this.lines <= FOLD_THRESHOLD_LINES) return;

		const record: Record_ = { t: "snapshot", at: Date.now(), cooldowns: this.cooldowns, unmatched: this.unmatched };
		const temp = `${this.path}.tmp.${process.pid}`;
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(temp, `${JSON.stringify(record)}\n`, "utf8");
			renameSync(temp, this.path);
			this.lines = 1;
		} catch {
			// Keeping the old file is always safe: it is a superset of the snapshot.
			try {
				unlinkSync(temp);
			} catch {
				// Nothing to clean up.
			}
		}
	}

	private append(record: Record_): void {
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			// The leading newline terminates whatever came before. A record cut short by
			// a crash, or a partial write from another process, then sits on its own line
			// where the reader skips it, instead of swallowing this record as well.
			appendFileSync(this.path, `\n${JSON.stringify(record)}\n`, "utf8");
			this.lines++;
		} catch {
			// Losing a record costs at most one wasted request, so a failed write is
			// never worth interrupting the session for.
		}
	}
}

function capUnmatched(unmatched: Record<string, UnmatchedEntry>): Record<string, UnmatchedEntry> {
	const entries = Object.entries(unmatched);
	if (entries.length <= MAX_UNMATCHED_KEYS) return unmatched;
	entries.sort((a, b) => b[1].lastSeen - a[1].lastSeen);
	return Object.fromEntries(entries.slice(0, MAX_UNMATCHED_KEYS));
}
