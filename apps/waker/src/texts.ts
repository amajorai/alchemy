/**
 * Player-facing texts for `disabled` assignments (v4 F10). The control
 * plane says why a server will not wake (`WakerAssignment.disabledReason`);
 * older control planes send no reason, and those servers keep the v2 texts.
 */
import type { WakeDisabledReason } from "@alchemy/shared/waker";
import { WAKER_TEXT } from "@alchemy/shared/waker";

/** First MOTD line of a server that will not wake on join. */
export const ASLEEP_MOTD = "💤 Sleeping";

/** Why a disabled server stays asleep, for a disconnect / reject / MOTD line. */
export function disabledText(reason: WakeDisabledReason): string {
	return reason === "trial_exhausted"
		? WAKER_TEXT.trialExhausted
		: WAKER_TEXT.wakeDisabled;
}
