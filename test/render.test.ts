import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBudgetSpent, formatExhausted, formatHeld, formatStatus, formatSwitch, formatUnmatched } from "../src/render.ts";
import type { StatusHeader, StatusRow } from "../src/render.ts";
import type { CooldownEntry } from "../src/types.ts";

const NOW = 1_800_000_000_000;

const HEADER: StatusHeader = {
	enabled: true,
	paused: false,
	rotationsThisRun: 1,
	maxRotationsPerRun: 4,
	chainSource: "config",
};

const cooldown = (overrides: Partial<CooldownEntry> = {}): CooldownEntry => ({
	blockedUntil: NOW + 3_600_000,
	reason: "hard-quota",
	source: "default",
	detail: "daily or monthly limit reached",
	failureCount: 1,
	lastFailureAt: NOW,
	...overrides,
});

const ROWS: StatusRow[] = [
	{ candidate: { key: "google/gemini-2.5-flash", provider: "google", modelId: "gemini-2.5-flash" }, state: { status: "blocked", entry: cooldown() } },
	{ candidate: { key: "groq/llama-3.3-70b", provider: "groq", modelId: "llama-3.3-70b" }, state: { status: "current" } },
	{ candidate: { key: "cerebras/qwen-3-coder", provider: "cerebras", modelId: "qwen-3-coder" }, state: { status: "ready" } },
	{ candidate: { key: "openai/gpt-5-mini", provider: "openai", modelId: "gpt-5-mini" }, state: { status: "no-auth" } },
];

test("the status view numbers the chain and marks the model in use", () => {
	const lines = formatStatus(HEADER, ROWS, NOW, 0);
	const body = lines.join("\n");

	assert.match(lines[0] ?? "", /auto-rotate on/);
	assert.match(lines[0] ?? "", /1\/4 rotations this run/);
	assert.match(body, /1\. google\/gemini-2\.5-flash/);
	assert.match(body, /▶ 2\. groq\/llama-3\.3-70b\s+● in use/);
	assert.match(body, /3\. cerebras\/qwen-3-coder\s+○ ready/);
	assert.match(body, /4\. openai\/gpt-5-mini\s+— no credentials/);
});

test("a guessed cooldown is marked as approximate, a stated one is not", () => {
	const guessed = formatStatus(HEADER, [ROWS[0] as StatusRow], NOW, 0).join("\n");
	assert.match(guessed, /until ~\d\d:\d\d/);

	const stated: StatusRow = {
		candidate: (ROWS[0] as StatusRow).candidate,
		state: { status: "blocked", entry: cooldown({ source: "header" }) },
	};
	assert.match(formatStatus(HEADER, [stated], NOW, 0).join("\n"), /until \d\d:\d\d/);
});

test("an empty chain says how to configure one", () => {
	assert.match(formatStatus({ ...HEADER, chainSource: "none" }, [], NOW, 0).join("\n"), /no candidates/);
});

test("paused and manual-hold states are visible in the header", () => {
	assert.match(formatStatus({ ...HEADER, paused: true }, ROWS, NOW, 0)[0] ?? "", /paused/);
	assert.match(
		formatStatus({ ...HEADER, manualOverrideUntil: NOW + 300_000 }, ROWS, NOW, 0)[0] ?? "",
		/manual choice held for 5m/,
	);
});

test("unclassified errors are advertised only when there are some", () => {
	assert.doesNotMatch(formatStatus(HEADER, ROWS, NOW, 0).join("\n"), /unclassified/);
	assert.match(formatStatus(HEADER, ROWS, NOW, 3).join("\n"), /3 unclassified error shape/);
});

test("the exhausted panel lists only blocked models and how to recover", () => {
	const lines = formatExhausted(ROWS, NOW, false);
	const body = lines.join("\n");

	assert.match(lines[0] ?? "", /every candidate model is out of quota/);
	assert.match(body, /google\/gemini-2\.5-flash/);
	assert.doesNotMatch(body, /cerebras/);
	assert.match(body, /Ctrl\+P/);
});

test("a model that failed earlier in the run is listed too, not silently dropped", () => {
	// Its cooldown may have expired meanwhile, but it is still not a candidate, and
	// omitting it would show a shorter chain than the user configured.
	const rows: StatusRow[] = [
		...ROWS.slice(0, 2),
		{
			candidate: { key: "cerebras/qwen-3-coder", provider: "cerebras", modelId: "qwen-3-coder" },
			state: { status: "tried", entry: cooldown({ blockedUntil: NOW - 1, detail: "quota or credit exhausted" }) },
		},
	];
	const body = formatExhausted(rows, NOW, false).join("\n");

	assert.match(body, /cerebras\/qwen-3-coder\s+↺ tried this run \(quota or credit exhausted\)/);
});

test("spending the rotation budget is recorded, not just flashed as a notification", () => {
	const lines = formatBudgetSpent(4, 4, "google/gemini-2.5-flash");

	assert.match(lines[0] ?? "", /rotation limit reached \(4\/4\)/);
	assert.match(lines[0] ?? "", /stopped on google\/gemini-2\.5-flash/);
	assert.match(lines.join("\n"), /maxRotationsPerRun/, "the way out is named");
});

test("a budget report that moved the session says where to, not to switch by hand", () => {
	// Reporting "stopped on <exhausted model>" when the session had in fact been stepped
	// off it sends the reader to Ctrl+P for a switch that already happened.
	const lines = formatBudgetSpent(4, 4, "google/gemini-2.5-flash", "cerebras/qwen-3-coder").join("\n");

	assert.match(lines, /rotation limit reached \(4\/4\)/);
	assert.match(lines, /moved to cerebras\/qwen-3-coder/);
	assert.doesNotMatch(lines, /stopped on google\/gemini-2\.5-flash/);
	assert.match(lines, /maxRotationsPerRun/, "the way out is still named");
});

test("the exhausted panel says so when it will resume by itself", () => {
	assert.match(formatExhausted(ROWS, NOW, true).join("\n"), /continuing automatically/);
});

test("a switch reads as from, to and why", () => {
	assert.equal(
		formatSwitch("google/gemini-2.5-flash", "groq/llama-3.3-70b", "daily limit"),
		"google/gemini-2.5-flash → groq/llama-3.3-70b  (daily limit)",
	);
});

test("a held switch says what happened and what is expected of the reader", () => {
	const lines = formatHeld("google/gemini-2.5-flash", "groq/llama-3.3-70b", "daily limit");
	const body = lines.join("\n");

	assert.match(lines[0] ?? "", /switched to groq\/llama-3\.3-70b/);
	assert.match(lines[0] ?? "", /not continuing on its own/);
	assert.match(body, /google\/gemini-2\.5-flash daily limit/);
	assert.match(body, /say anything to carry on/);
});

test("unclassified shapes are listed most frequent first", () => {
	const lines = formatUnmatched({
		rare: { count: 1, firstSeen: NOW, lastSeen: NOW, provider: "groq", status: 429, sample: "one" },
		common: { count: 9, firstSeen: NOW, lastSeen: NOW, provider: "google", sample: "many" },
	});

	assert.match(lines[0] ?? "", /2 unclassified error shape/);
	assert.match(lines[2] ?? "", /common\s+×9/);
	assert.match(formatUnmatched({}).join("\n"), /no unclassified errors/);
});
