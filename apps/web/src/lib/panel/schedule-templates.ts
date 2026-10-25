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

function hibernates(draft: Pick<ScheduleDraft, "steps">): boolean {
	return draft.steps.some((step) => step.type === "hibernate");
}

/**
 * Drafts in save order: schedules that hibernate go last (stable otherwise).
 * Templates save one schedule at a time, and a wake saved without its
 * hibernate is harmless while the reverse leaves a server asleep for good.
 */
export function hibernateLast<T extends Pick<ScheduleDraft, "steps">>(
	drafts: readonly T[]
): T[] {
	return [
		...drafts.filter((draft) => !hibernates(draft)),
		...drafts.filter(hibernates),
	];
}

/** Editor drafts for a template's schedules (fresh step keys from `newKey`). */
export function editorDraftsFromTemplate(
	drafts: readonly ScheduleDraft[],
	newKey: () => string
): EditorDraft[] {
	return hibernateLast(drafts).map((draft) => ({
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

/** A sequential save stopped part way; `saved` were created before `cause`. */
export class PartialSaveError<R> extends Error {
	readonly saved: readonly R[];

	constructor(
		message: string,
		options: { cause: unknown; saved: readonly R[] }
	) {
		super(message, { cause: options.cause });
		this.name = "PartialSaveError";
		this.saved = options.saved;
	}
}

/**
 * Save `items` one at a time, in order. On a failure, throws a
 * {@link PartialSaveError} carrying what was saved, so the caller can drop
 * those drafts (`items.slice(saved.length)`) and a retry only creates what
 * is missing.
 */
export async function saveSequentially<T, R>(
	items: readonly T[],
	save: (item: T) => Promise<R>,
	describe: (saved: readonly R[], failed: T, cause: unknown) => string
): Promise<R[]> {
	const saved: R[] = [];
	for (const item of items) {
		try {
			// biome-ignore lint/performance/noAwaitInLoops: sequential on purpose.
			saved.push(await save(item));
		} catch (cause) {
			throw new PartialSaveError(describe(saved, item, cause), {
				cause,
				saved,
			});
		}
	}
	return saved;
}

/** Drafts still to create after the first `savedCount` were created in order. */
export function remainingDrafts<T>(
	drafts: readonly T[],
	savedCount: number
): T[] {
	return drafts.slice(savedCount);
}
