/**
 * Run bookkeeping across a continuation.
 *
 * These are the three things that used to reset when the extension's own
 * continuation started a new turn, and each reset broke a different promise the
 * extension makes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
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
} from "../src/run.ts";

test("our own continuation is the same run, so nothing about it is forgotten", () => {
	let run = emptyRun();
	run = noteFailure(run, "google/gemini-3.7-flash");
	run = noteRotation(run);
	run = noteMutatingTool(run);
	run = noteContinuation(run);

	const next = startRun(run);

	assert.deepEqual([...next.tried], ["google/gemini-3.7-flash"], "the failed model stays excluded");
	assert.equal(next.rotations, 1, "the budget is not handed back");
	assert.equal(next.mutatingToolRan, true, "edits made before the switch still count");
	assert.equal(next.continuing, false, "the flag is consumed, not left standing");
});

test("a turn we did not ask for starts a clean run", () => {
	let run = noteMutatingTool(noteRotation(noteFailure(emptyRun(), "google/gemini-3.7-flash")));
	run = startRun(run);

	assert.deepEqual([...run.tried], []);
	assert.equal(run.rotations, 0);
	assert.equal(run.mutatingToolRan, false);
});

test("a continuation that never got its turn cannot leak into the next prompt", () => {
	// Aborted or replaced runs leave the flag set; the user's input is what bounds it.
	const stale = noteContinuation(noteFailure(emptyRun(), "google/gemini-3.7-flash"));
	const fresh = startFreshRun();

	assert.equal(fresh.continuing, false);
	assert.deepEqual([...fresh.tried], []);
	assert.equal(startRun(stale).continuing, false, "and consuming it once is enough");
});

test("a continuation that could not be sent does not claim the next turn", () => {
	const run = abortContinuation(noteContinuation(emptyRun()));
	assert.equal(startRun(run).rotations, 0, "the next turn is a new run");
});

test("the rotation budget is spent across the whole run, not per turn", () => {
	let run = emptyRun();
	for (let i = 0; i < 4; i++) {
		assert.equal(canRotate(run, 4), true, `rotation ${i + 1} is still allowed`);
		run = noteContinuation(noteRotation(run));
		run = startRun(run);
	}
	assert.equal(canRotate(run, 4), false, "the fifth switch is what maxRotationsPerRun forbids");
});

test("waiting a cooldown out makes the tried models eligible again", () => {
	const run = clearTried(noteFailure(noteFailure(emptyRun(), "a/one"), "b/two"));
	assert.deepEqual([...run.tried], [], "otherwise the wait would skip the model it waited for");
});

test("recording a failure or a tool leaves the previous state alone", () => {
	const first = noteFailure(emptyRun(), "a/one");
	const second = noteFailure(first, "b/two");

	assert.deepEqual([...first.tried], ["a/one"], "state is not mutated in place");
	assert.deepEqual([...second.tried], ["a/one", "b/two"]);
	assert.equal(noteMutatingTool(noteMutatingTool(first)).mutatingToolRan, true);
});
