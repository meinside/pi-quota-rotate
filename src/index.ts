/**
 * pi-quota-rotate
 *
 * Switches to the next model in a user-defined chain when the current one runs
 * out of quota, then continues the interrupted work instead of stopping.
 *
 * Design notes for anyone changing this file:
 *
 *   - Rotation happens in `agent_settled`, and nowhere else. That event fires
 *     only once pi will not continue on its own, so the extension never has to
 *     predict whether pi's auto-retry will kick in, how much retry budget is
 *     left, or whether another extension rewrote the error message. Acting
 *     earlier (in `agent_end`) would need all three.
 *   - The error message is only ever read, never rewritten. Extensions that do
 *     rewrite it can therefore coexist with this one in any load order.
 *   - Only models the user listed are ever selected, and only quota or
 *     rate-limit failures trigger a switch. Server errors, network failures,
 *     auth problems and context overflow are left to pi.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { EntryRenderer, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import { chainFromModels, keyOf, pickNext, resolveChain, stateOf, unresolvedPatterns } from "./chain.ts";
import { classifyQuota, normalizeForDedup, piWillRetry, splitAnnotations } from "./classify.ts";
import { ASK_TIMEOUT_MS, DEFAULTS, FAILURE_MEMORY_MS, loadConfig, stateDir } from "./config.ts";
import { earliestUnblockAt, isBlocked, nextCooldown, pruneCooldowns } from "./cooldown.ts";
import { parseRateLimitResetHeaders, parseRetryAfterHeader } from "./duration.ts";
import { judgeManualOverride, noteManualSelection, overrideHoldsUntil, spendException } from "./override.ts";
import type { ManualOverride } from "./override.ts";
import { isMutatingTool, resumeAction, resumeInstruction } from "./policy.ts";
import { formatBudgetSpent, formatExhausted, formatHeld, formatStatus, formatSwitch, formatUnmatched } from "./render.ts";
import type { StatusHeader, StatusRow } from "./render.ts";
import {
	abortContinuation,
	canRotate,
	clearTried,
	emptyRun,
	noteContinuation,
	noteFailure,
	noteMutatingTool,
	noteRotation,
	startFreshRun,
	startRun,
} from "./run.ts";
import type { RunState } from "./run.ts";
import { MAX_SAMPLE_CHARS, StateStore } from "./state.ts";
import type { Candidate, Classification, Config } from "./types.ts";

type Theme = Parameters<EntryRenderer>[2];

const STATUS_KEY = "quota-rotate";
const WIDGET_KEY = "quota-rotate";
const ENTRY_SWITCH = "quota-rotate/switch";
const ENTRY_EXHAUSTED = "quota-rotate/exhausted";
const ENTRY_REPORT = "quota-rotate/report";
const MESSAGE_RESUME = "quota-rotate/resume";

interface SwitchEntryData {
	from: string;
	to: string;
	detail: string;
	blockedUntil: number;
	at: number;
}

interface ReportEntryData {
	lines: string[];
}

interface PendingSwitch {
	key: string;
	classification: Classification;
}

export default function (pi: ExtensionAPI) {
	let config: Config = DEFAULTS;
	let store: StateStore | undefined;
	let pending: PendingSwitch | undefined;
	let lastResponse: { status: number; retryAfterMs?: number } | undefined;
	/**
	 * Window reset from the current request's response headers.
	 *
	 * Kept separately from `lastResponse` because it is retained for a response that
	 * *succeeded*, which the status deliberately is not. A gateway can answer 200,
	 * start streaming and only then report a rate limit inside the stream (OpenRouter
	 * documents exactly this), and the headers of that 200 are the only statement of
	 * the window boundary that request will ever make. Cleared per request, so it
	 * always belongs to the call that failed.
	 */
	let lastResetMs: number | undefined;
	/**
	 * Everything measured against the user's request rather than a single turn.
	 * Kept in one place (`src/run.ts`) because our own continuation starts a new
	 * turn, and resetting any of it there is a bug in three different ways.
	 */
	let run: RunState = emptyRun();
	let paused = false;
	let manualOverride: ManualOverride | undefined;
	let expectedSelfSwitch: string | undefined;
	/** A startup switch, recorded once the transcript is listening. */
	let startupNotice: SwitchEntryData | undefined;
	let chainSource: StatusHeader["chainSource"] = "none";
	let waitTimer: NodeJS.Timeout | undefined;

	// ------------------------------------------------------------ transcript records

	pi.registerEntryRenderer<SwitchEntryData>(ENTRY_SWITCH, (entry, { expanded }, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(
			new Text(`${theme.fg("accent", "[quota-rotate]")} ${formatSwitch(data.from, data.to, data.detail)}`, 0, 0),
		);
		if (expanded) {
			box.addChild(new Text(theme.fg("dim", `${data.from} blocked until ${new Date(data.blockedUntil).toLocaleString()}`), 0, 0));
		}
		return box;
	});

	pi.registerEntryRenderer<ReportEntryData>(ENTRY_EXHAUSTED, (entry, _options, theme) => renderLines(entry.data?.lines, theme, "error"));
	pi.registerEntryRenderer<ReportEntryData>(ENTRY_REPORT, (entry, _options, theme) => renderLines(entry.data?.lines, theme, "dim"));

	function renderLines(lines: string[] | undefined, theme: Theme, accent: "error" | "dim"): Component | undefined {
		if (!lines || lines.length === 0) return undefined;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		for (const [index, line] of lines.entries()) {
			box.addChild(new Text(index === 0 ? theme.fg(accent, line) : line, 0, 0));
		}
		return box;
	}

	// ------------------------------------------------------------ command

	pi.registerCommand("quota", {
		description: "Show the model rotation chain and cooldowns",
		handler: async (args, ctx) => {
			const argument = args.trim();
			if (argument === "on" || argument === "off") {
				paused = argument === "off";
				ctx.ui.notify(`quota-rotate: automatic rotation ${paused ? "paused" : "resumed"}`, "info");
				updateStatus(ctx);
				return;
			}
			if (argument === "unmatched") {
				pi.appendEntry<ReportEntryData>(ENTRY_REPORT, { lines: formatUnmatched(store?.current().unmatched ?? {}) });
				return;
			}
			if (argument === "reset" || argument.startsWith("reset ")) {
				const target = argument.slice("reset".length).trim();
				if (!store) return;
				if (target.length === 0) {
					store.clearAllCooldowns();
					ctx.ui.notify("quota-rotate: cleared cooldown for all models", "info");
				} else if (store.current().cooldowns[target] === undefined) {
					// Silently "clearing" a key that was never there reads as success and hides a
					// typo in a model name until the next failure.
					ctx.ui.notify(`quota-rotate: no cooldown recorded for ${target}`, "warning");
					return;
				} else {
					store.clearCooldown(target);
					ctx.ui.notify(`quota-rotate: cleared cooldown for ${target}`, "info");
				}
				refreshExhaustedWidget(ctx);
				updateStatus(ctx);
				return;
			}
			pi.appendEntry<ReportEntryData>(ENTRY_REPORT, { lines: statusLines(ctx) });
		},
	});

	// ------------------------------------------------------------ lifecycle

	pi.on("session_start", async (_event, ctx) => {
		const agentDir = getAgentDir();
		config = loadConfig({
			agentDir,
			cwd: ctx.cwd,
			configDirName: CONFIG_DIR_NAME,
			projectTrusted: ctx.isProjectTrusted(),
		});

		store = new StateStore(stateDir(agentDir));
		const snapshot = store.load();
		store.fold(pruneCooldowns(snapshot.cooldowns, Date.now(), FAILURE_MEMORY_MS));

		if (!config.enabled) return;
		const candidates = resolveCandidates(ctx);
		if (candidates.length === 0 && ctx.hasUI) {
			ctx.ui.notify(
				'quota-rotate: no rotation chain. Set "chain" in quota-rotate.json or start pi with --models.',
				"warning",
			);
		}
		// A chain entry that matches no model is dropped silently by `resolveChain`, and
		// the only symptom is rotation ending earlier than the configured chain implies.
		if (config.chain.length > 0 && ctx.hasUI) {
			const missing = unresolvedPatterns(config.chain, ctx.modelRegistry.getAll());
			if (missing.length > 0) {
				ctx.ui.notify(
					`quota-rotate: ${missing.length} chain entr${missing.length === 1 ? "y" : "ies"} match no known model and will be skipped: ${missing.join(", ")}`,
					"warning",
				);
			}
		}
		await preselect(ctx);
		updateStatus(ctx);
		refreshExhaustedWidget(ctx);
	});

	/**
	 * Start on a model that can actually answer.
	 *
	 * Cooldowns outlive the session that recorded them, so without this the first
	 * request of a new session is spent rediscovering that yesterday's model is
	 * still exhausted. Only a model already known to be blocked is replaced, so
	 * this never overrides a usable choice.
	 */
	async function preselect(ctx: ExtensionContext): Promise<void> {
		if (!store || paused) return;
		const now = Date.now();
		const currentKey = ctx.model ? keyOf(ctx.model.provider, ctx.model.id) : undefined;
		if (!currentKey || !isBlocked(store.current().cooldowns[currentKey], now)) return;

		const target = pickNext({
			chain: resolveCandidates(ctx),
			currentKey,
			cooldowns: store.current().cooldowns,
			now,
			hasAuth: (candidate) => hasAuth(ctx, candidate),
		});
		const model = target ? findModel(ctx, target) : undefined;
		if (!target || !model) return;

		expectedSelfSwitch = target.key;
		const thinkingLevel = pi.getThinkingLevel();
		if (!(await pi.setModel(model))) {
			expectedSelfSwitch = undefined;
			return;
		}
		pi.setThinkingLevel(thinkingLevel);
		// Held until before_agent_start: an entry appended during session_start lands
		// before the transcript is listening, and would be lost.
		startupNotice = {
			from: currentKey,
			to: target.key,
			detail: "still cooling down from an earlier session",
			blockedUntil: store.current().cooldowns[currentKey]?.blockedUntil ?? now,
			at: now,
		};
		if (ctx.hasUI) {
			ctx.ui.notify(`quota-rotate: ${currentKey} is still cooling down → starting on ${target.key}`, "warning");
		}
	}

	/** A turn is starting. Only a turn we did not ask for begins a new run. */
	pi.on("before_agent_start", (_event, ctx) => {
		run = startRun(run);
		pending = undefined;
		if (startupNotice) {
			pi.appendEntry<SwitchEntryData>(ENTRY_SWITCH, startupNotice);
			startupNotice = undefined;
		}
		clearWaitTimer();
		clearWidget(ctx);
	});

	pi.on("tool_execution_end", (event) => {
		if (isMutatingTool(event.toolName)) run = noteMutatingTool(run);
	});

	/**
	 * Anything the user types is a new task, whatever happened before it.
	 *
	 * `startRun()` cannot tell our own continuation from a fresh prompt on its own,
	 * and a continuation that never started its turn (an aborted or replaced run)
	 * would leave that flag set. This is the second half of the pair: real input
	 * always resets, so a stale flag can survive at most until the user says
	 * something.
	 */
	pi.on("input", (event) => {
		if (event.source === "extension") return;
		run = startFreshRun();
	});

	/**
	 * HTTP status and `Retry-After` are the most reliable signals, but pi only
	 * reports a provider response once the request came back without throwing, so
	 * this fires on the success path and (depending on the api) not at all for the
	 * failure we care about. Anything below 400 is therefore not evidence about a
	 * later failure: keeping it would hide the status pi wrote into the error text.
	 */
	pi.on("after_provider_response", (event) => {
		const now = Date.now();
		lastResponse =
			event.status >= 400
				? { status: event.status, retryAfterMs: parseRetryAfterHeader(event.headers["retry-after"], now) }
				: undefined;
		// Unlike the status, a window reset is kept whatever the status was: see
		// `lastResetMs`.
		lastResetMs = parseRateLimitResetHeaders(event.headers, now);
	});

	/** A new request makes any earlier response — and its `Retry-After` — irrelevant. */
	pi.on("before_provider_request", () => {
		lastResponse = undefined;
		lastResetMs = undefined;
	});

	/**
	 * Classify, but do not act. Acting here would race pi's own retry handling;
	 * `agent_settled` is the point where pi is known to be finished.
	 */
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant") return;

		if (message.stopReason !== "error") {
			pending = undefined;
			// An aborted turn says nothing about the model's quota, so it must not clear a
			// cooldown — and with it the failure count the escalation depends on.
			if (store && message.stopReason !== "aborted" && message.provider && message.model) {
				const key = keyOf(message.provider, message.model);
				if (store.current().cooldowns[key]) store.clearCooldown(key);
			}
			updateStatus(ctx);
			return;
		}

		const fullText = typeof message.errorMessage === "string" ? message.errorMessage : "";
		if (fullText.length === 0) return;

		const status = lastResponse?.status;
		const classification = classifyQuota({
			errorMessage: fullText,
			status,
			retryAfterMs: lastResponse?.retryAfterMs,
			resetMs: lastResetMs,
			extra: config.classify,
		});

		if (classification.kind === "other") {
			recordUnmatched(fullText, message.provider, status, classification);
			pending = undefined;
			return;
		}

		pending = {
			key: keyOf(message.provider ?? "unknown", message.model ?? "unknown"),
			classification,
		};
		if (ctx.hasUI && piWillRetry(fullText)) {
			// Another extension may have marked this retryable. Naming the annotation
			// explains why the switch is not happening immediately.
			const [tag] = splitAnnotations(fullText).tags;
			ctx.ui.setStatus(STATUS_KEY, `quota-rotate: waiting for pi's retry${tag ? ` [${tag}]` : ""}`);
		}
	});

	/** pi is done with this run: rotate now if a quota failure is still pending. */
	pi.on("agent_settled", async (_event, ctx) => {
		const failure = pending;
		pending = undefined;
		if (!failure || !config.enabled || !store) return;

		// What the failure taught us is recorded first and unconditionally. Learning
		// that a model is out of quota is not the same as acting on it: every reason to
		// suppress a switch below is about the switch, not about the fact. Without this,
		// a suppressed failure leaves no cooldown at all — `/quota` shows the model as
		// ready, other pi processes waste a request on it, and the escalating backoff
		// never sees the failure.
		recordFailure(failure.key, failure.classification);
		run = noteFailure(run, failure.key);

		if (paused) {
			updateStatus(ctx);
			return;
		}

		const verdict = judgeManualOverride({
			override: manualOverride,
			failureKey: failure.key,
			reason: failure.classification.kind,
			now: Date.now(),
		});
		if (verdict === "hold") {
			// Silence here reads as "the extension is broken": the turn is dead and nothing
			// says why rotation declined to act.
			if (ctx.hasUI) {
				ctx.ui.notify(
					`quota-rotate: holding your manual choice of ${failure.key} — /quota to see the chain, Ctrl+P to switch`,
					"warning",
				);
			}
			updateStatus(ctx);
			return;
		}
		// The chosen model is the one that ran out, so the choice is spent rather than
		// merely postponed: the models it was shielding are free to rotate from here.
		if (verdict === "yield" && manualOverride) manualOverride = spendException(manualOverride);

		if (!canRotate(run, config.maxRotationsPerRun)) {
			// The work stops here either way, but leaving the session *on* the exhausted model
			// makes the user's next prompt spend a request rediscovering that. Stepping off it
			// is not a rotation: nothing is continued, and the budget bounds how far one
			// prompt may be carried, not where the session is parked when it stops.
			const parkedOn = await park(ctx, failure.key);
			const lines = formatBudgetSpent(run.rotations, config.maxRotationsPerRun, failure.key, parkedOn);
			pi.appendEntry<ReportEntryData>(ENTRY_REPORT, { lines });
			if (ctx.hasUI) {
				ctx.ui.notify(`quota-rotate: rotation limit (${config.maxRotationsPerRun}) reached for this turn`, "warning");
			}
			updateStatus(ctx);
			return;
		}
		await switchAway(ctx, failure.key, failure.classification.detail);
	});

	/** A model change the extension did not make is treated as the user's choice. */
	pi.on("model_select", (event, ctx) => {
		const key = keyOf(event.model.provider, event.model.id);
		if (expectedSelfSwitch === key) {
			expectedSelfSwitch = undefined;
		} else if (event.source !== "restore") {
			manualOverride = noteManualSelection(manualOverride, key, Date.now(), config.manualOverrideGraceMs);
		}
		updateStatus(ctx);
	});

	/**
	 * Failed assistant turns carry no content the next model can use, and a
	 * different provider may reject a partial one outright. pi drops them itself
	 * when it retries; the same has to happen when the rotation continues.
	 */
	pi.on("context", (event) => {
		const messages = event.messages.filter(
			(message) => !(message.role === "assistant" && message.stopReason === "error"),
		);
		return messages.length === event.messages.length ? undefined : { messages };
	});

	pi.on("session_shutdown", () => {
		clearWaitTimer();
	});

	// ------------------------------------------------------------ rotation

	function recordFailure(key: string, classification: Classification): void {
		if (!store) return;
		const now = Date.now();
		const entry = nextCooldown(classification, store.current().cooldowns[key], config, now);
		store.setCooldown(key, entry);
	}

	/**
	 * Move off `fromKey` onto the best usable candidate, actually switching pi's
	 * model. Shared by `switchAway` (which also counts the switch and continues the
	 * work) and `park` (which does neither), so both retry a target that turns out
	 * to have no credentials the same way, instead of one of them silently giving up
	 * one candidate early.
	 *
	 * `retryTried` is only ever true for `switchAway`'s own wait-and-resume path: see
	 * its callers.
	 */
	async function moveOff(ctx: ExtensionContext, fromKey: string, candidates: Candidate[], retryTried: boolean): Promise<Candidate | undefined> {
		if (!store) return undefined;
		const now = Date.now();
		const target = pickNext({
			chain: candidates,
			currentKey: fromKey,
			cooldowns: store.current().cooldowns,
			now,
			hasAuth: (candidate) => hasAuth(ctx, candidate),
			triedThisRun: retryTried ? undefined : run.tried,
		});
		const model = target ? findModel(ctx, target) : undefined;
		if (!target || !model) return undefined;

		expectedSelfSwitch = target.key;
		// pi recomputes the thinking level from the new model's own setting, which can
		// silently drop what the session was running at. Put it back afterwards; pi
		// clamps it to whatever the new model supports.
		const thinkingLevel = pi.getThinkingLevel();
		if (!(await pi.setModel(model))) {
			expectedSelfSwitch = undefined;
			// Credentials disappeared since the catalogue snapshot. Set the model aside
			// for the session rather than reconsidering it on every failure.
			store.setCooldown(target.key, {
				blockedUntil: now + FAILURE_MEMORY_MS,
				reason: "other",
				source: "default",
				detail: "no credentials",
				failureCount: 1,
				lastFailureAt: now,
			});
			return moveOff(ctx, fromKey, candidates, retryTried);
		}

		pi.setThinkingLevel(thinkingLevel);
		return target;
	}

	/**
	 * Move off `fromKey` to the best usable candidate. Called after a failure and
	 * again when a cooldown expires while waiting, so both paths behave alike.
	 */
	async function switchAway(ctx: ExtensionContext, fromKey: string, detail: string, retryTried = false): Promise<void> {
		if (!store) return;
		const candidates = resolveCandidates(ctx);
		const target = await moveOff(ctx, fromKey, candidates, retryTried);
		if (!target) {
			announceExhausted(ctx, candidates, fromKey, detail);
			return;
		}

		const now = Date.now();
		run = noteRotation(run);
		pi.appendEntry<SwitchEntryData>(ENTRY_SWITCH, {
			from: fromKey,
			to: target.key,
			detail,
			blockedUntil: store.current().cooldowns[fromKey]?.blockedUntil ?? now,
			at: now,
		});
		if (ctx.hasUI) ctx.ui.notify(`quota-rotate: ${fromKey} ${detail} → switching to ${target.key}`, "warning");
		clearWidget(ctx);
		updateStatus(ctx);
		await maybeResume(ctx, fromKey, target.key, detail);
	}

	/**
	 * Leave the session on a usable model without continuing the work.
	 *
	 * Called when the run is over but the current model is known to be exhausted, so
	 * the user's next prompt does not spend a request rediscovering that. Returns the
	 * key it parked on, or undefined if nothing better was available and the session
	 * was left where it was.
	 *
	 * Deliberately not a rotation: no continuation is sent and the budget is not
	 * touched, because `maxRotationsPerRun` bounds how far one prompt may be carried,
	 * not where the session sits once carrying it has stopped. Shares `moveOff` with
	 * `switchAway`, so a target with no credentials is retried here too instead of
	 * leaving the session on the exhausted model when a later candidate would work.
	 */
	async function park(ctx: ExtensionContext, fromKey: string): Promise<string | undefined> {
		if (!store) return undefined;
		const target = await moveOff(ctx, fromKey, resolveCandidates(ctx), false);
		return target?.key;
	}

	/**
	 * Continue the interrupted work, or leave it for the user, according to the
	 * resume policy. Only side effects that already happened can make this
	 * question interesting, so a run that has merely been reading always resumes.
	 */
	async function maybeResume(ctx: ExtensionContext, fromKey: string, toKey: string, detail: string): Promise<void> {
		const action = resumeAction(config.resume, run.mutatingToolRan);

		if (action === "resume") {
			resume(fromKey, toKey);
			return;
		}

		if (action === "ask") {
			// Asking is only meaningful with someone there to answer. A dismissed or
			// expired dialog counts as "nobody is watching", which is exactly when
			// carrying on unattended is the useful behaviour.
			if (!ctx.hasUI) {
				resume(fromKey, toKey);
				return;
			}
			const stop = "Stop here";
			const choice = await ctx.ui.select(
				`Switched to ${toKey}. Continuing in ${Math.round(ASK_TIMEOUT_MS / 1000)}s`,
				["Continue now", stop],
				{ timeout: ASK_TIMEOUT_MS },
			);
			if (choice !== stop) {
				resume(fromKey, toKey);
				return;
			}
		}

		const lines = formatHeld(fromKey, toKey, detail);
		pi.appendEntry<ReportEntryData>(ENTRY_REPORT, { lines });
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, lines);
	}

	/**
	 * Ask the new model to pick the work up.
	 *
	 * Called straight from the settled handler: pi queues the message and starts the
	 * next run on its own, so no deferral is needed. Deferring would be actively
	 * wrong, because the session can be torn down before a timer fires.
	 *
	 * `pi.sendMessage()` reports a delivery failure to pi rather than to us, so the
	 * catch only covers a synchronous refusal; the continuation flag is bounded by
	 * the user's next input either way.
	 */
	function resume(fromKey: string, toKey: string): void {
		try {
			run = noteContinuation(run);
			pi.sendMessage(
				{
					customType: MESSAGE_RESUME,
					content: resumeInstruction(fromKey, toKey),
					display: true,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			run = abortContinuation(run);
			// The session was replaced, reloaded or shut down. The model switch itself
			// still stands and is recorded; only the automatic continuation is lost.
		}
	}

	function announceExhausted(
		ctx: ExtensionContext,
		candidates: Candidate[],
		currentKey: string,
		detail: string,
	): void {
		const now = Date.now();
		const rows = statusRows(ctx, candidates, currentKey, now);
		const lines = formatExhausted(rows, now, config.waitAndResume);

		pi.appendEntry<ReportEntryData>(ENTRY_EXHAUSTED, { lines });
		if (ctx.hasUI) {
			ctx.ui.notify("quota-rotate: every candidate model is out of quota", "error");
			ctx.ui.setWidget(WIDGET_KEY, lines);
		}
		updateStatus(ctx);

		if (!config.waitAndResume || !store) return;
		const cooldowns = store.current().cooldowns;
		const blocked = candidates
			.map((candidate) => cooldowns[candidate.key])
			.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
		const earliest = earliestUnblockAt(blocked);
		if (earliest === undefined) return;

		clearWaitTimer();
		const timer = setTimeout(
			() => {
				waitTimer = undefined;
				try {
					clearWidget(ctx);
					// Waiting out the window is what makes a second attempt worth making, so the
					// per-run exclusion is dropped here. Keeping it would skip the very model the
					// wait was for and re-arm this timer immediately.
					run = clearTried(run);
					// Switching rather than retrying: the current model is the one that just
					// failed, so resuming on it would spend a request to learn that again.
					void switchAway(ctx, currentKey, detail, true).catch(() => {});
				} catch {
					// The session may be gone by the time this fires.
				}
			},
			Math.max(earliest - now, 1000) + 1000,
		);
		// A pending wait must never be the reason pi stays alive.
		timer.unref();
		waitTimer = timer;
	}

	// ------------------------------------------------------------ helpers

	function resolveCandidates(ctx: ExtensionContext): Candidate[] {
		if (config.chain.length > 0) {
			chainSource = "config";
			return resolveChain(config.chain, ctx.modelRegistry.getAll());
		}
		if (ctx.scopedModels.length > 0) {
			chainSource = "scoped-models";
			return chainFromModels(ctx.scopedModels.map((scoped) => scoped.model));
		}
		chainSource = "none";
		return [];
	}

	function findModel(ctx: ExtensionContext, candidate: Candidate): Model<Api> | undefined {
		return ctx.modelRegistry.find(candidate.provider, candidate.modelId);
	}

	function hasAuth(ctx: ExtensionContext, candidate: Candidate): boolean {
		const model = findModel(ctx, candidate);
		return model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
	}

	function statusRows(ctx: ExtensionContext, candidates: Candidate[], currentKey: string | undefined, now: number): StatusRow[] {
		const cooldowns = store?.current().cooldowns ?? {};
		return candidates.map((candidate) => ({
			candidate,
			state: stateOf(candidate, {
				currentKey,
				cooldowns,
				now,
				hasAuth: (entry) => hasAuth(ctx, entry),
				triedThisRun: run.tried,
			}),
		}));
	}

	function statusLines(ctx: ExtensionContext): string[] {
		const now = Date.now();
		const candidates = resolveCandidates(ctx);
		const currentKey = ctx.model ? keyOf(ctx.model.provider, ctx.model.id) : undefined;
		const header: StatusHeader = {
			enabled: config.enabled,
			paused,
			rotationsThisRun: run.rotations,
			maxRotationsPerRun: config.maxRotationsPerRun,
			manualOverrideUntil: overrideHoldsUntil(manualOverride, currentKey, now),
			chainSource,
		};
		const unmatched = Object.keys(store?.current().unmatched ?? {}).length;
		return formatStatus(header, statusRows(ctx, candidates, currentKey, now), now, unmatched);
	}

	/** Footer text: chain position, plus how many candidates are cooling down. */
	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		if (!config.enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const now = Date.now();
		const candidates = resolveCandidates(ctx);
		if (candidates.length === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const cooldowns = store?.current().cooldowns ?? {};
		const currentKey = ctx.model ? keyOf(ctx.model.provider, ctx.model.id) : undefined;
		const position = candidates.findIndex((candidate) => candidate.key === currentKey);
		const cooling = candidates.filter((candidate) => isBlocked(cooldowns[candidate.key], now)).length;

		const parts = [`${position >= 0 ? position + 1 : "-"}/${candidates.length}`];
		if (cooling > 0) parts.push(`${cooling} cooling`);
		if (paused) parts.push("paused");
		ctx.ui.setStatus(STATUS_KEY, `quota ${parts.join(" ")}`);
	}

	function refreshExhaustedWidget(ctx: ExtensionContext): void {
		if (!ctx.hasUI || !store) return;
		const now = Date.now();
		const candidates = resolveCandidates(ctx);
		if (candidates.length === 0) return;
		const cooldowns = store.current().cooldowns;
		const allBlocked = candidates.every((candidate) => isBlocked(cooldowns[candidate.key], now));
		if (!allBlocked) {
			clearWidget(ctx);
			return;
		}
		const currentKey = ctx.model ? keyOf(ctx.model.provider, ctx.model.id) : undefined;
		ctx.ui.setWidget(WIDGET_KEY, formatExhausted(statusRows(ctx, candidates, currentKey, now), now, config.waitAndResume));
	}

	function clearWidget(ctx: ExtensionContext): void {
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	}

	function clearWaitTimer(): void {
		if (waitTimer) clearTimeout(waitTimer);
		waitTimer = undefined;
	}

	function recordUnmatched(
		fullText: string,
		provider: string | undefined,
		status: number | undefined,
		classification: Classification,
	): void {
		if (!config.recordUnmatched || !store) return;
		// Only genuinely unrecognized text is worth collecting; the known
		// "leave it alone" cases would drown it out.
		if (classification.detail !== "unrecognized") return;
		const normalized = normalizeForDedup(fullText);
		store.recordUnmatched(hash(normalized), provider ?? "unknown", status, normalized.slice(0, MAX_SAMPLE_CHARS));
	}
}

/** Small non-cryptographic digest; only needs to be stable and short. */
function hash(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
		h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0;
	}
	return (h1.toString(16) + h2.toString(16)).padStart(12, "0").slice(0, 12);
}
