/**
 * Side-effect classification and the resume decision.
 *
 * Whether continuing after a switch is safe depends on what already ran during
 * the current user prompt. The read-only/mutating split is pi's own (its
 * `createReadOnlyTools` covers read, grep, find and ls), so this does not invent
 * a second opinion about the built-in tools.
 */

import type { ResumeAction, ResumePolicy } from "./types.ts";

/** pi's read-only built-ins. Everything else can have side effects. */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

/**
 * Tools from extensions and MCP servers are of unknown nature, so they count as
 * mutating. Being wrong in that direction only makes the resume policy more
 * cautious.
 */
export function isMutatingTool(toolName: string): boolean {
	return !READ_ONLY_TOOLS.has(toolName);
}

/**
 * What to do after the model has been switched.
 *
 * `ask` only interrupts when something with side effects has already run;
 * otherwise there is nothing to weigh up and the work simply continues.
 */
export function resumeAction(policy: ResumePolicy, mutatingToolRan: boolean): ResumeAction {
	switch (policy) {
		case "never":
			return "hold";
		case "unless-tools-ran":
			return mutatingToolRan ? "hold" : "resume";
		case "ask":
			return mutatingToolRan ? "ask" : "resume";
		default:
			return "resume";
	}
}

/**
 * The instruction handed to the new model.
 *
 * The transcript already contains every earlier tool call and result, so the
 * model can see what has been done. Asking it to say so first is what keeps a
 * weaker fallback from misreading the state and repeating a step.
 */
export function resumeInstruction(fromKey: string, toKey: string): string {
	return [
		`The previous model (${fromKey}) stopped because its quota ran out. You are now ${toKey}, continuing the same task.`,
		"First check the transcript for what has already been completed and state it in one or two lines.",
		"Then carry on from that point. Never re-run a command or re-apply an edit that already happened.",
	].join(" ");
}
