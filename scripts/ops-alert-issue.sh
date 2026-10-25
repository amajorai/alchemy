#!/usr/bin/env bash
# v6 N-ci-schedules / H4 / CI-4: keeps ONE GitHub issue per scheduled check
# (.github/workflows/platform-scheduled.yml) in sync with its last result.
#
#   scripts/ops-alert-issue.sh <check> <exit-code> [log-file]
#
# - exit code != 0: open the issue "ops-alert: <check> failing" (label
#   ops-alert), or comment on it when it is already open, with the run link
#   and the tail of the check's output;
# - exit code 0: close that issue (if open) with a comment.
#
# Needs the GitHub CLI with GH_TOKEN (permissions: issues: write) and the
# usual GITHUB_SERVER_URL / GITHUB_REPOSITORY / GITHUB_RUN_ID of a workflow
# run. OPS_ALERT_LABEL overrides the label.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: $0 <check> <exit-code> [log-file]" >&2
  exit 2
fi
check="$1"
code="$2"
log_file="${3:-}"
label="${OPS_ALERT_LABEL:-ops-alert}"
title="ops-alert: ${check} failing"
run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-unknown}/actions/runs/${GITHUB_RUN_ID:-0}"
# GitHub refuses issue bodies and comments over 65536 characters.
max_log_bytes=60000

# The open issue of this check (exact title match), if any.
existing="$(
  gh issue list --state open --label "$label" --limit 100 \
    --json number,title --jq '.[] | "\(.number)\t\(.title)"' |
    awk -F '\t' -v want="$title" '$2 == want { print $1; exit }'
)"

if [ "$code" = "0" ]; then
  if [ -n "$existing" ]; then
    gh issue close "$existing" --reason completed \
      --comment "\`${check}\` is green again: ${run_url}"
    echo "closed #${existing} (${check} passed)"
  else
    echo "${check} passed; no open ${label} issue"
  fi
  exit 0
fi

body="$(mktemp)"
trap 'rm -f "$body"' EXIT
{
  echo "The scheduled \`${check}\` check failed (exit code \`${code}\`)."
  echo
  echo "- Run: ${run_url}"
  echo "- When: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "- Exit 1 means the check found a problem; exit 2 a usage or Hetzner API error; anything else a setup failure before the check ran."
  echo
  echo "This issue is updated on every failing run and closed by the next green run."
  if [ -n "$log_file" ] && [ -s "$log_file" ]; then
    echo
    echo "<details><summary>Output (last ${max_log_bytes} bytes)</summary>"
    echo
    echo '```'
    # Strip ANSI colours and fence markers so the block stays intact.
    tail -c "$max_log_bytes" "$log_file" | sed -e 's/\x1b\[[0-9;]*[A-Za-z]//g' -e 's/```/` ` `/g'
    echo '```'
    echo
    echo "</details>"
  fi
} >"$body"

if [ -n "$existing" ]; then
  gh issue comment "$existing" --body-file "$body"
  echo "updated #${existing} (${check} failed with ${code})"
else
  gh label create "$label" --force --color B60205 \
    --description "Scheduled platform check failing" >/dev/null
  gh issue create --title "$title" --label "$label" --body-file "$body"
  echo "opened an ${label} issue (${check} failed with ${code})"
fi
