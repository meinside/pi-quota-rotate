import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StateStore } from "../src/state.ts";
import type { CooldownEntry } from "../src/types.ts";

const NOW = 1_800_000_000_000;

function entry(overrides: Partial<CooldownEntry> = {}): CooldownEntry {
	return {
		blockedUntil: NOW + 60_000,
		reason: "transient",
		source: "header",
		detail: "rate limited",
		failureCount: 1,
		lastFailureAt: NOW,
		...overrides,
	};
}

function withTempDir(body: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "quota-rotate-"));
	try {
		body(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function recordLines(path: string): string[] {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0);
}

test("cooldowns survive a reload", () => {
	withTempDir((dir) => {
		const writer = new StateStore(dir);
		writer.load();
		writer.setCooldown("groq/llama-3.3-70b", entry());

		const reader = new StateStore(dir);
		const snapshot = reader.load();
		assert.equal(snapshot.cooldowns["groq/llama-3.3-70b"]?.detail, "rate limited");
	});
});

test("a later record wins over an earlier one for the same model", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		store.setCooldown("groq/llama-3.3-70b", entry({ detail: "first" }));
		store.setCooldown("groq/llama-3.3-70b", entry({ detail: "second", failureCount: 2 }));

		const snapshot = new StateStore(dir).load();
		assert.equal(snapshot.cooldowns["groq/llama-3.3-70b"]?.detail, "second");
		assert.equal(snapshot.cooldowns["groq/llama-3.3-70b"]?.failureCount, 2);
	});
});

test("clearing removes one model or all of them", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		store.setCooldown("a/1", entry());
		store.setCooldown("b/1", entry());
		store.clearCooldown("a/1");
		assert.deepEqual(Object.keys(new StateStore(dir).load().cooldowns), ["b/1"]);

		store.clearAllCooldowns();
		assert.deepEqual(Object.keys(new StateStore(dir).load().cooldowns), []);
	});
});

test("a truncated or corrupt line is skipped, not fatal", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		store.setCooldown("a/1", entry());
		// What a crash mid-write leaves behind.
		appendFileSync(store.path, '{"t":"cooldown","key":"b/1","e":{"blocked');
		store.setCooldown("c/1", entry());

		const snapshot = new StateStore(dir).load();
		assert.deepEqual(Object.keys(snapshot.cooldowns).sort(), ["a/1", "c/1"]);
	});
});

test("records written by another process are picked up as well", () => {
	withTempDir((dir) => {
		const mine = new StateStore(dir);
		mine.load();
		mine.setCooldown("a/1", entry());

		// A second pi process appending to the same file.
		appendFileSync(
			mine.path,
			`${JSON.stringify({ t: "cooldown", at: NOW, key: "b/1", e: entry({ detail: "from elsewhere" }) })}\n`,
		);

		const snapshot = new StateStore(dir).load();
		assert.equal(snapshot.cooldowns["b/1"]?.detail, "from elsewhere");
		assert.equal(snapshot.cooldowns["a/1"]?.detail, "rate limited");
	});
});

test("unmatched errors are counted per shape rather than appended per failure", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		store.recordUnmatched("abc123", "groq", 429, "weird error");
		store.recordUnmatched("abc123", "groq", 429, "weird error");
		store.recordUnmatched("def456", "google", undefined, "another");

		const snapshot = new StateStore(dir).load();
		assert.equal(snapshot.unmatched.abc123?.count, 2);
		assert.equal(snapshot.unmatched.def456?.count, 1);
		assert.equal(snapshot.unmatched.def456?.status, undefined);
	});
});

test("folding replaces a long file with one snapshot and keeps its contents", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		for (let i = 0; i < 250; i++) store.setCooldown(`p${i}/m`, entry());
		store.recordUnmatched("abc123", "groq", 429, "weird error");

		const before = recordLines(store.path).length;
		assert.ok(before > 200);

		const snapshot = store.load();
		store.fold(snapshot.cooldowns);

		assert.equal(recordLines(store.path).length, 1);

		const reloaded = new StateStore(dir).load();
		assert.equal(Object.keys(reloaded.cooldowns).length, 250);
		assert.equal(reloaded.unmatched.abc123?.count, 1);
	});
});

test("folding drops the cooldowns it was asked to drop", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		for (let i = 0; i < 250; i++) store.setCooldown(`p${i}/m`, entry());
		store.load();
		store.fold({ "p1/m": entry() });

		assert.deepEqual(Object.keys(new StateStore(dir).load().cooldowns), ["p1/m"]);
	});
});

test("a short file is left alone", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		store.load();
		store.setCooldown("a/1", entry());
		store.fold({ "a/1": entry() });

		assert.equal(recordLines(store.path).length, 1);
	});
});

test("a missing file reads as empty state", () => {
	withTempDir((dir) => {
		const snapshot = new StateStore(join(dir, "nested")).load();
		assert.deepEqual(snapshot, { cooldowns: {}, unmatched: {} });
	});
});

test("a file of pure garbage reads as empty state", () => {
	withTempDir((dir) => {
		const store = new StateStore(dir);
		writeFileSync(store.path, "not json at all\n{{{\n");
		assert.deepEqual(store.load(), { cooldowns: {}, unmatched: {} });
	});
});
