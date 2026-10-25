import { Fragment } from "react";

import {
  alertRows,
  auditColumnRows,
  componentRows,
  logDrainRows,
  metricRows,
} from "@/lib/observability";

/**
 * MDX components rendering the v6 observability and account-security
 * tables straight from `@alchemy/shared` (server components, read at build
 * time).
 */

const BACKTICK_SPANS = /(`[^`]+`)/;

/** Text with `code` spans, as the row descriptions are written. */
function RichText({ text }: { text: string }) {
  const parts = text.split(BACKTICK_SPANS);
  return (
    <>
      {parts.map((part, index) => {
        const key = `${index}:${part}`;
        if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
          return <code key={key}>{part.slice(1, -1)}</code>;
        }
        return <Fragment key={key}>{part}</Fragment>;
      })}
    </>
  );
}

/** Comma-separated env names or labels as code, "–" when empty. */
function CodeList({ value }: { value: string }) {
  if (value === "–") {
    return <>–</>;
  }
  const items = value.split(", ");
  return (
    <>
      {items.map((item, index) => (
        <Fragment key={item}>
          {index > 0 ? ", " : null}
          <code>{item}</code>
        </Fragment>
      ))}
    </>
  );
}

/** Every metric served at `/internal/metrics`. */
export function MetricsTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Metric</th>
          <th>Type</th>
          <th>Labels</th>
          <th>Meaning</th>
        </tr>
      </thead>
      <tbody>
        {metricRows().map((row) => (
          <tr key={row.name}>
            <td>
              <code>{row.name}</code>
            </td>
            <td>{row.type}</td>
            <td>
              <CodeList value={row.labels} />
            </td>
            <td>{row.help}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The platform watchdog's alert kinds and thresholds. */
export function PlatformAlertsTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Alert</th>
          <th>Severity</th>
          <th>Opens when</th>
        </tr>
      </thead>
      <tbody>
        {alertRows().map((row) => (
          <tr key={row.kind}>
            <td>
              <code>{row.kind}</code>
            </td>
            <td>{row.severity}</td>
            <td>
              <RichText text={row.opensWhen} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** `LOG_DRAIN` values and the env each drain reads. */
export function LogDrainTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>
            <code>LOG_DRAIN</code>
          </th>
          <th>Sends to</th>
          <th>Required</th>
          <th>Optional</th>
        </tr>
      </thead>
      <tbody>
        {logDrainRows().map((row) => (
          <tr key={row.kind}>
            <td>
              <code>{row.kind}</code>
            </td>
            <td>{row.description}</td>
            <td>
              <CodeList value={row.required} />
            </td>
            <td>
              <CodeList value={row.optional} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Columns of the audit log CSV export, in order. */
export function AuditCsvColumns() {
  return (
    <table>
      <thead>
        <tr>
          <th>Column</th>
          <th>Contents</th>
        </tr>
      </thead>
      <tbody>
        {auditColumnRows().map((row) => (
          <tr key={row.name}>
            <td>
              <code>{row.name}</code>
            </td>
            <td>
              <RichText text={row.description} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Components of the public status page. */
export function StatusComponentsTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Component</th>
          <th>
            Id in <code>/api/status</code>
          </th>
          <th>Not operational when</th>
        </tr>
      </thead>
      <tbody>
        {componentRows().map((row) => (
          <tr key={row.id}>
            <td>{row.label}</td>
            <td>
              <code>{row.id}</code>
            </td>
            <td>{row.meaning}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
