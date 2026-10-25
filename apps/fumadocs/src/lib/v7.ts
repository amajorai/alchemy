import {
  CRASH_SIGNATURES,
  type CrashAction,
  type CrashSignature,
} from "@alchemy/shared/crashes";
import { GAMES, type GameId } from "@alchemy/shared/games";
import {
  SCHEDULE_TEMPLATES,
  type ScheduleDraft,
  type ScheduleTemplate,
  type ScheduleTemplateContext,
  scheduleTemplatePermissions,
} from "@alchemy/shared/schedule-templates";

/**
 * Rows for the v7 docs tables (schedule templates, crash signatures),
 * computed from `@alchemy/shared` at build time so the docs never drift
 * from what the panel offers.
 */

/** Context the docs render templates with: a paid Minecraft Java server with offsite slots. */
export const DOCS_TEMPLATE_CONTEXT: ScheduleTemplateContext = {
  backupSlots: true,
  gameId: "minecraft-java",
  offsiteBackups: true,
  timezone: "UTC",
  trial: false,
};

const SECONDS_PER_MINUTE = 60;

function waitText(seconds: number): string {
  if (seconds % SECONDS_PER_MINUTE === 0) {
    const minutes = seconds / SECONDS_PER_MINUTE;
    return `wait ${minutes} min`;
  }
  return `wait ${seconds} s`;
}

/** A template step as written (backup `nameTemplate` may be omitted). */
type DraftStep = ScheduleDraft["steps"][number];

/** Backup name used when a step omits `nameTemplate` (the schema default). */
const DEFAULT_BACKUP_NAME = "Scheduled {date} {time}";

/** One step as short prose: "`say …`", "wait 10 min", "restart". */
export function stepText(step: DraftStep): string {
  switch (step.type) {
    case "command":
      return `\`${step.command}\``;
    case "wait":
      return waitText(step.seconds);
    case "power":
      return step.action;
    case "backup": {
      const keep = step.keepLast === undefined ? "" : `, keep ${step.keepLast}`;
      const copy = step.offsite ? ", offsite" : "";
      return `backup "${step.nameTemplate ?? DEFAULT_BACKUP_NAME}"${keep}${copy}`;
    }
    case "hibernate":
      return "hibernate";
    default:
      return "wake";
  }
}

function gamesText(games: ScheduleTemplate["games"]): string {
  if (games === "*") {
    return "All games";
  }
  return games.map((id: GameId) => GAMES[id]?.name ?? id).join(", ");
}

export interface ScheduleTemplateRow {
  description: string;
  games: string;
  id: string;
  label: string;
  /** Who may use it beyond the game filter (empty = everyone). */
  note: string;
  permissions: string;
  schedules: {
    cron: string;
    name: string;
    onlyWhenEmpty: boolean;
    steps: string;
  }[];
}

/** Every template, in the order the panel lists them. */
export function scheduleTemplateRows(
  ctx: ScheduleTemplateContext = DOCS_TEMPLATE_CONTEXT,
): ScheduleTemplateRow[] {
  return SCHEDULE_TEMPLATES.map((template) => {
    const trialCtx = { ...ctx, trial: true };
    const hiddenForTrials = template.available
      ? !template.available(trialCtx)
      : false;
    return {
      description: template.description,
      games: gamesText(template.games),
      id: template.id,
      label: template.label,
      note: hiddenForTrials
        ? "Not offered on free trials (they already sleep when idle)."
        : "",
      permissions: scheduleTemplatePermissions(template, ctx).join(", "),
      schedules: template.schedules(ctx).map((schedule) => ({
        cron: schedule.cron,
        name: schedule.name,
        onlyWhenEmpty: schedule.onlyWhenEmpty,
        steps: schedule.steps.map(stepText).join(" → "),
      })),
    };
  });
}

/** Where each crash action sends the owner in the panel. */
export const CRASH_ACTION_LABELS: Record<CrashAction, string> = {
  files: "File manager / Worlds",
  mods: "Mods tab",
  plan: "Change plan",
  ports: "Settings → Ports",
  settings: "Settings",
  version: "Version switcher",
};

export interface CrashSignatureRow {
  action: string;
  advice: string;
  games: string;
  id: string;
  title: string;
}

function signatureGames(games: CrashSignature["games"]): string {
  return games === "*" ? "All games" : gamesText(games);
}

/** Every recognised crash cause, most specific first. */
export function crashSignatureRows(): CrashSignatureRow[] {
  return CRASH_SIGNATURES.map((signature) => ({
    action: signature.action ? CRASH_ACTION_LABELS[signature.action] : "–",
    advice: signature.advice,
    games: signatureGames(signature.games),
    id: signature.id,
    title: signature.title,
  }));
}
