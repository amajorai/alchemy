import { Fragment } from "react";

import { crashSignatureRows, scheduleTemplateRows } from "@/lib/v7";

/**
 * MDX components for the v7 panel features, rendered from `@alchemy/shared`
 * at build time: the schedule templates and the recognised crash causes.
 */

const BACKTICK_SPANS = /(`[^`]+`)/;

/** Text with `code` spans. */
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

/** Every schedule template, its schedules (cron in the browser's time zone) and steps. */
export function ScheduleTemplatesTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Template</th>
          <th>Games</th>
          <th>Schedules</th>
          <th>Needs</th>
        </tr>
      </thead>
      <tbody>
        {scheduleTemplateRows().map((row) => (
          <tr key={row.id}>
            <td>
              <strong>{row.label}</strong>
              <br />
              {row.description}
              {row.note ? (
                <>
                  <br />
                  <em>{row.note}</em>
                </>
              ) : null}
            </td>
            <td>{row.games}</td>
            <td>
              {row.schedules.map((schedule) => (
                <p key={schedule.name}>
                  <strong>{schedule.name}</strong> <code>{schedule.cron}</code>
                  {schedule.onlyWhenEmpty
                    ? " (only when nobody is online)"
                    : ""}
                  <br />
                  <RichText text={schedule.steps} />
                </p>
              ))}
            </td>
            <td>
              {row.permissions.split(", ").map((permission, index) => (
                <Fragment key={permission}>
                  {index > 0 ? ", " : null}
                  <code>{permission}</code>
                </Fragment>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The crash causes the panel recognises and what it suggests for each. */
export function CrashSignaturesTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Cause</th>
          <th>Games</th>
          <th>What to do</th>
          <th>Button</th>
        </tr>
      </thead>
      <tbody>
        {crashSignatureRows().map((row) => (
          <tr key={row.id}>
            <td>
              <strong>{row.title}</strong>
              <br />
              <code>{row.id}</code>
            </td>
            <td>{row.games}</td>
            <td>{row.advice}</td>
            <td>{row.action}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
