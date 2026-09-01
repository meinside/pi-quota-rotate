/**
 * How long a model picked by hand keeps automatic rotation away.
 *
 * Choosing a model with Ctrl+P is an instruction, so the extension stops
 * rotating for a while afterwards instead of immediately overruling it. That
 * instruction has one premise though: that the chosen model can answer. When the
 * chosen model is the one that just ran out of quota, holding on to it protects
 * nothing — the turn is already dead and the user is left doing by hand exactly
 * what this extension exists to do. So the hold yields, once.
 *
 * "Once" is what keeps a deliberate choice possible. After the extension has
 * moved away, picking the same model again inside the same window is a
 * considered decision — the user can see it is cooling down — and that choice is
 * honoured for the rest of the window, quota failures included.
 *
 * Only a *manual* re-selection counts as that decision. The extension can land
 * back on the same model on its own, because the chain is scanned from the top
 * and a cooldown may have expired in the meantime; reading its own switch as the
 * user's second choice would hold a model nobody re-picked and end the rotation
 * one model in.
 */

import type { Kind } from "./types.ts";

/** The model the user selected by hand, and how much slack it still has. */
export interface ManualOverride {
	/** `provider/modelId` of the manually chosen model. */
	key: string;
	/** When the grace period ends. */
	until: number;
	/** Whether the one-off yield on a quota failure has already been spent. */
	exceptionUsed: boolean;
	/** Whether the user picked this model again *after* the exception was spent. */
	reaffirmed: boolean;
}

/**
 * `inactive` — no manual choice is in the way.
 * `hold` — the choice stands; do not rotate.
 * `yield` — the chosen model itself is out of quota; rotate and spend the
 * one-off exception.
 */
export type OverrideVerdict = "inactive" | "hold" | "yield";

/** Record a manual model selection, carrying a spent exception for the same model. */
export function noteManualSelection(
	previous: ManualOverride | undefined,
	key: string,
	now: number,
	graceMs: number,
): ManualOverride {
	const repeat = previous !== undefined && previous.key === key && previous.until > now && previous.exceptionUsed;
	return { key, until: now + graceMs, exceptionUsed: repeat, reaffirmed: repeat };
}

/** Mark the one-off exception as used, so the next choice of the same model sticks. */
export function spendException(override: ManualOverride): ManualOverride {
	return { ...override, exceptionUsed: true };
}

/**
 * What a manual choice means for a failure that just happened.
 *
 * A spent exception means the extension has already moved off the chosen model,
 * so the choice has been abandoned and shields nothing — not the rest of the
 * chain, and not the chosen model itself, which rotation may well have come back
 * to. Only a manual re-selection (`reaffirmed`) revives the hold.
 */
export function judgeManualOverride(input: {
	override: ManualOverride | undefined;
	failureKey: string;
	reason: Kind;
	now: number;
}): OverrideVerdict {
	const { override, failureKey, reason, now } = input;
	if (override === undefined || override.until <= now) return "inactive";
	if (override.exceptionUsed && !override.reaffirmed) return "inactive";
	if (override.key !== failureKey) return "hold";
	if (reason === "hard-quota" && !override.exceptionUsed) return "yield";
	return "hold";
}

/**
 * When the header should say the manual choice is being held: only while a quota
 * failure of the model in use would actually be held back by it. Reporting a
 * hold that would not happen is worse than reporting nothing.
 */
export function overrideHoldsUntil(
	override: ManualOverride | undefined,
	currentKey: string | undefined,
	now: number,
): number | undefined {
	const verdict = judgeManualOverride({
		override,
		failureKey: currentKey ?? "",
		reason: "hard-quota",
		now,
	});
	return verdict === "hold" ? override?.until : undefined;
}
