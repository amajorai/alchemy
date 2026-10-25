/**
 * Docs tables generated from the v6 observability and account-security
 * contract (`@alchemy/shared/observability`, `account-security`), so a new
 * metric, alert or CSV column shows up in the docs without hand edits.
 * Pure functions only: the MDX components in `@/components/observability`
 * render them.
 */
import { AUDIT_CSV_COLUMNS } from "@alchemy/shared/account-security";
import { ActorTypeSchema } from "@alchemy/shared/api-keys";
import {
  LOG_DRAIN_KINDS,
  LOG_DRAIN_OPTIONAL_ENV,
  LOG_DRAIN_REQUIRED_ENV,
  type LogDrainKind,
  PLATFORM_ALERT_KINDS,
  PLATFORM_ALERT_THRESHOLDS,
  PLATFORM_COMPONENTS,
  PLATFORM_METRICS,
  type PlatformAlertKind,
  type PlatformComponentId,
  type PlatformMetricName,
} from "@alchemy/shared/observability";

const SECONDS_PER_MINUTE = 60;

/** "`a`, `b` or `c`" (backticks render as code in the tables). */
export function codeList(values: readonly string[]): string {
  const quoted = values.map((value) => `\`${value}\``);
  if (quoted.length <= 1) {
    return quoted.join("");
  }
  return `${quoted.slice(0, -1).join(", ")} or ${quoted.at(-1)}`;
}

export interface MetricRow {
  help: string;
  labels: string;
  name: PlatformMetricName;
  type: string;
}

/** Every metric of `/internal/metrics`, sorted by name. */
export function metricRows(): MetricRow[] {
  return (Object.keys(PLATFORM_METRICS) as PlatformMetricName[])
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const metric = PLATFORM_METRICS[name];
      return {
        help: metric.help,
        labels: metric.labels.length > 0 ? metric.labels.join(", ") : "–",
        name,
        type: metric.type,
      };
    });
}

/** "15 min", "5 min", "26 h". */
function formatMinutes(seconds: number): string {
  return `${Math.round(seconds / SECONDS_PER_MINUTE)} min`;
}

/** When each watchdog alert opens, and how bad it is. */
const ALERT_DOCS: Record<
  PlatformAlertKind,
  { opensWhen: string; severity: "critical" | "warning" }
> = {
  mongo_down: {
    opensWhen: "The API cannot reach MongoDB (every other check is skipped)",
    severity: "critical",
  },
  not_ready: {
    opensWhen:
      "`/health/ready` fails for another reason: a background loop missed 3 ticks",
    severity: "critical",
  },
  provisioner_backlog: {
    opensWhen: `The oldest queued provision job is older than ${formatMinutes(
      PLATFORM_ALERT_THRESHOLDS.provisionerQueuedAgeSeconds,
    )}`,
    severity: "critical",
  },
  state_backup_stale: {
    opensWhen: `The last Alchemy state backup is older than ${PLATFORM_ALERT_THRESHOLDS.stateBackupMaxAgeHours} h, or none was ever recorded`,
    severity: "warning",
  },
  usage_backlog: {
    opensWhen: `${PLATFORM_ALERT_THRESHOLDS.usagePendingCount} or more usage records have not reached Polar for over an hour`,
    severity: "warning",
  },
  waker_stale: {
    opensWhen: `A waker location has not polled for ${formatMinutes(
      PLATFORM_ALERT_THRESHOLDS.wakerStaleSeconds,
    )}, or a location in \`WAKER_LOCATIONS\` never polled (one alert per location)`,
    severity: "critical",
  },
};

export interface AlertRow {
  kind: PlatformAlertKind;
  opensWhen: string;
  severity: string;
}

/** The watchdog alert kinds in contract order. */
export function alertRows(): AlertRow[] {
  return PLATFORM_ALERT_KINDS.map((kind) => ({
    kind,
    opensWhen: ALERT_DOCS[kind].opensWhen,
    severity: ALERT_DOCS[kind].severity,
  }));
}

const DRAIN_DOCS: Record<LogDrainKind, string> = {
  axiom: "Axiom dataset",
  otlp: "Any OpenTelemetry (OTLP/HTTP) endpoint: Grafana Cloud, Honeycomb, a collector",
  sentry: "Sentry error tracking (error-level events only)",
};

export interface LogDrainRow {
  description: string;
  kind: LogDrainKind;
  optional: string;
  required: string;
}

/** `LOG_DRAIN` values with the env each one reads. */
export function logDrainRows(): LogDrainRow[] {
  return LOG_DRAIN_KINDS.map((kind) => ({
    description: DRAIN_DOCS[kind],
    kind,
    optional: LOG_DRAIN_OPTIONAL_ENV[kind].join(", ") || "–",
    required: LOG_DRAIN_REQUIRED_ENV[kind].join(", "),
  }));
}

/** What each CSV column of the audit export holds. */
const AUDIT_COLUMN_DOCS: Record<(typeof AUDIT_CSV_COLUMNS)[number], string> = {
  actorEmail: "Email of the user who acted (empty for system actions)",
  actorId: "User id of who acted (empty for system actions)",
  actorType: `Who acted: ${codeList(ActorTypeSchema.options)}`,
  createdAt: "When it happened (ISO 8601, UTC)",
  ip: "Client IP address, when you may see it and it is younger than the retention period",
  keyId: "API key id when an API key made the request",
  message: "Human-readable description",
  serverId: "Server id (empty for account events)",
  serverName: "Server name at the time (empty for account events)",
  type: "Event type, e.g. `account.sign_in` or `power.start`",
  userAgent: "Browser or app user agent, same visibility as `ip`",
};

export interface AuditColumnRow {
  description: string;
  name: string;
}

/** `AUDIT_CSV_COLUMNS` in header order. */
export function auditColumnRows(): AuditColumnRow[] {
  return AUDIT_CSV_COLUMNS.map((name) => ({
    description: AUDIT_COLUMN_DOCS[name],
    name,
  }));
}

const COMPONENT_DOCS: Record<PlatformComponentId, string> = {
  api: "Outage while the API cannot reach its database",
  provisioning:
    "Degraded while creates, wakes and plan changes are queuing longer than usual",
  wake: "Degraded when some regions' wake-on-connect is down, outage when all are",
};

export interface ComponentRow {
  id: PlatformComponentId;
  label: string;
  meaning: string;
}

/** The public status page components. */
export function componentRows(): ComponentRow[] {
  return (Object.keys(PLATFORM_COMPONENTS) as PlatformComponentId[]).map(
    (id) => ({
      id,
      label: PLATFORM_COMPONENTS[id].label,
      meaning: COMPONENT_DOCS[id],
    }),
  );
}
