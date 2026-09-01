/**
 * Per-run bookkeeping.
 *
 * A "run" is one piece of work the user asked for, which is not the same as one
 * agent turn: after a switch this extension sends a continuation message, and pi
 * starts a fresh turn for it. Everything measured against the user's request —
 * how many switches it has cost, whether anything with side effects has run,
 * which models have already failed — has to survive that boundary, or it resets
 * exactly when it matters most:
 *
 *   - a rotation budget that resets per turn can never be reached, so
 *     `maxRotationsPerRun` would be a setting that does nothing;
 *   - a side-effect flag that resets per turn makes `resume: "ask"` and
 *     `"unless-tools-ran"` progressively less careful the more the work has
 *     already been moved around, which is backwards;
 *   - a failed-model set that resets per turn lets rotation hand the work back to
 *     a model that just failed, once its (possibly seconds-long) cooldown expires.
 *
 * So the state is carried across our own continuation and reset by the user's
 * next input. Kept pure and separate from `src/index.ts` so all of that is
 * testable without pi.
 */

/** What has happened so far in the current run. */
export interface RunState {
	/** `provider/modelId` of every model that failed during this run. */
	tried: ReadonlySet<string>;
	/** Switches made during this run, counted against `maxRotationsPerRun`. */
	rotations: number;
	/** Whether anything with side effects has run since the user's prompt. */
	mutatingToolRan: boolean;
	/** Whether our own continuation message is on its way, so the next turn is still this run. */
	continuing: boolean;
}

export function emptyRun(): RunState {
	return { tried: new Set(), rotations: 0, mutatingToolRan: false, continuing: false };
}

/**
 * A turn is starting. Only a turn we did not ask for begins a new run.
 *
 * The continuation flag is consumed here rather than trusted indefinitely: a
 * continuation that never got its turn — an aborted or replaced run — must not
 * make the next real prompt inherit this one's history.
 */
export function startRun(previous: RunState): RunState {
	return previous.continuing ? { ...previous, continuing: false } : emptyRun();
}

/**
 * The user said something, so whatever came before is finished.
 *
 * `startRun()` cannot recognize a fresh prompt on its own, so this is the other
 * half of the pair: real input always resets, which bounds how long a stale
 * continuation flag can matter to a single user prompt.
 */
export function startFreshRun(): RunState {
	return emptyRun();
}

/** Record that `key` failed in this run, so it is not tried again inside it. */
export function noteFailure(state: RunState, key: string): RunState {
	const tried = new Set(state.tried);
	tried.add(key);
	return { ...state, tried };
}

export function noteRotation(state: RunState): RunState {
	return { ...state, rotations: state.rotations + 1 };
}

export function noteMutatingTool(state: RunState): RunState {
	return state.mutatingToolRan ? state : { ...state, mutatingToolRan: true };
}

/** Our continuation message went out: the next turn belongs to this run. */
export function noteContinuation(state: RunState): RunState {
	return { ...state, continuing: true };
}

/** The continuation could not be sent, so the next turn will not be ours. */
export function abortContinuation(state: RunState): RunState {
	return { ...state, continuing: false };
}

/**
 * Waiting a cooldown out is what makes a second attempt worth making, so the
 * models tried so far become eligible again. Without this the wait would skip the
 * very model it was waiting for.
 */
export function clearTried(state: RunState): RunState {
	return { ...state, tried: new Set() };
}

/** Whether another switch is still within the user's budget for this run. */
export function canRotate(state: RunState, maxRotationsPerRun: number): boolean {
	return state.rotations < maxRotationsPerRun;
}
