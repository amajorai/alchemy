import {
	PERMISSION_LABELS,
	type Permission,
} from "@alchemy/shared/permissions";
import {
	type ScheduleDraft,
	type ScheduleTemplate,
	type ScheduleTemplateContext,
	scheduleTemplatePermissions,
	scheduleTemplatesFor,
} from "@alchemy/shared/schedule-templates";
import {
	type ScheduleStep,
	ScheduleStepSchema,
} from "@alchemy/shared/schedules";

/**
 * v7 P2: "Start from a template" in the schedules tab. Templates are pure
 * client data (`@alchemy/shared/schedule-templates`); picking one prefills
 * the schedule editor, which saves through the normal create route.
 */

export interface TemplateContextInput {
	gameId: ScheduleTemplateContext["gameId"];
	/** CatalogFeatures.offsiteBackups. */
	offsiteBackups: boolean;
	/** Plan's offsite backup slots (`Plan.backupSlots`). */
	planBackupSlots: number;
	timezone: string;
	trial: boolean;
}

export function templateContext(
	input: TemplateContextInput
): ScheduleTemplateContext {
	return {
		backupSlots: input.planBackupSlots > 0,
		gameId: input.gameId,
		offsiteBackups: input.offsiteBackups,
		timezone: input.timezone,
		trial: input.trial,
	};
}

export interface TemplateOption {
	/** Why it can't be picked (missing permission or no free slot); null = available. */
	disabledReason: string | null;
	/** Schedules the template creates. */
	drafts: ScheduleDraft[];
	missing: Permission[];
	template: ScheduleTemplate;
}

/** Sentence naming the permissions a template still needs. */
export function missingPermissionsReason(
	missing: readonly Permission[]
): string {
	const labels = missing.map(
		(permission) => PERMISSION_LABELS[permission].label
	);
	const noun = labels.length === 1 ? "permission" : "permissions";
	return `Needs the ${labels.join(" and ")} ${noun}`;
}

/**
 * Templates offered for this server with what disables each: permissions
 * the caller lacks, or too few free schedule slots (`remaining`).
 */
export function templateOptions(
	ctx: ScheduleTemplateContext,
	can: (permission: Permission) => boolean,
	remaining: number
): TemplateOption[] {
	return scheduleTemplatesFor(ctx).map((template) => {
		const drafts = template.schedules(ctx);
		const missing = scheduleTemplatePermissions(template, ctx).filter(
			(permission) => !can(permission)
		);
		let disabledReason: string | null = null;
		if (missing.length > 0) {
			disabledReason = missingPermissionsReason(missing);
		} else if (drafts.length > remaining) {
			disabledReason =
				remaining <= 0
					? "No free schedule slots"
					: `Needs ${drafts.length} free schedule slots`;
		}
		return { disabledReason, drafts, missing, template };
	});
}

export interface EditorDraft {
	cron: string;
	enabled: boolean;
	name: string;
	onlyWhenEmpty: boolean;
	steps: { key: string; step: ScheduleStep }[];
	timezone: string;
}

/** Editor drafts for a template's schedules (fresh step keys from `newKey`). */
export function editorDraftsFromTemplate(
	drafts: readonly ScheduleDraft[],
	newKey: () => string
): EditorDraft[] {
	return drafts.map((draft) => ({
		cron: draft.cron,
		enabled: draft.enabled,
		name: draft.name,
		onlyWhenEmpty: draft.onlyWhenEmpty,
		steps: draft.steps.map((step) => ({
			key: newKey(),
			// Parsing fills defaults (e.g. the backup name template).
			step: ScheduleStepSchema.parse(step),
		})),
		timezone: draft.timezone,
	}));
}

/** Submit button text of the editor ("Create schedule" / "Create 2 schedules"). */
export function createButtonLabel(count: number): string {
	return count > 1 ? `Create ${count} schedules` : "Create schedule";
}
