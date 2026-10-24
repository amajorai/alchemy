import { TrialAccount } from "@alchemy/db/models/trial-account.model";
import { TRIAL } from "@alchemy/shared/plans";

/** v5 free-trial allowance (12 h; v4 granted 20 h). */
const FREE_MINUTES_TOTAL = TRIAL.freeHours * 60;

/**
 * v5 one-off migration (idempotent, runs at boot): v4 created trial
 * accounts with a 20-hour balance whenever the trial status was loaded.
 * Accounts without a live trial server are clamped to the v5 allowance;
 * a running trial keeps what it has. Returns the number clamped.
 */
export async function migrateTrialAllowance(): Promise<number> {
	const result = await TrialAccount.updateMany(
		{
			freeMinutesRemaining: { $gt: FREE_MINUTES_TOTAL },
			trialServerId: null,
		},
		{ $set: { freeMinutesRemaining: FREE_MINUTES_TOTAL } }
	).exec();
	return result.modifiedCount;
}
