#!/usr/bin/env bash
# Update the packages reported by `pnpm audit`, within the version ranges and overrides
# that are already declared. Only pnpm-lock.yaml is changed.
#
# `pnpm audit --fix` is not used, because it adds uncapped `>=` overrides that pull in
# breaking major versions, and drops the comments in pnpm-workspace.yaml.
#
# Usage: refresh-vulnerable-deps.sh <report>
#   <report>  where to write a Markdown summary of what was fixed and what is left
#
# Prints `unresolved=<number of advisories left>`, for $GITHUB_OUTPUT. Logs go to stderr.
set -euo pipefail

report=$1

# Print the audit's advisories as a JSON array. Fails if the audit itself failed:
# `pnpm audit` exits with 1 both for that and for finding vulnerabilities.
audit() {
  local out
  out=$(pnpm audit --json) || true
  if ! jq -e '.advisories | type == "object"' <<<"$out" >/dev/null 2>&1; then
    echo "pnpm audit did not return a report:" >&2
    echo "$out" >&2
    return 1
  fi
  jq -c '[.advisories[] | {
    id: .github_advisory_id,
    name: .module_name,
    severity,
    patched: .patched_versions,
    installed: ([.findings[].version] | unique | join(", "))
  }] | sort_by(.name, .id)' <<<"$out"
}

# Print a JSON array of advisories as a Markdown table.
table() {
  echo '| Package | Installed | Patched | Severity | Advisory |'
  echo '| --- | --- | --- | --- | --- |'
  jq -r '.[] | "| `\(.name)` | \(.installed) | `\(.patched | gsub("\\|"; "\\|"))` | \(.severity) | [\(.id)](https://github.com/advisories/\(.id)) |"' <<<"$1"
}

before=$(audit)

# One package at a time: given several names at once, pnpm can leave some of them as they are.
while IFS= read -r name; do
  [ -n "$name" ] || continue
  echo "Updating $name" >&2
  pnpm update --recursive --depth Infinity --no-save --lockfile-only "$name" >&2
done < <(jq -r '[.[].name] | unique | .[]' <<<"$before")

after=$(audit)
fixed=$(jq -cn --argjson before "$before" --argjson after "$after" \
  '($after | map(.id)) as $left | $before | map(select(.id | IN($left[]) | not))')

if [ "$(jq length <<<"$fixed")" -gt 0 ]; then
  pnpm exec prettier --write pnpm-lock.yaml >&2
else
  # Don't propose unrelated updates that fix nothing.
  git checkout -- pnpm-lock.yaml
fi

{
  if [ "$(jq length <<<"$fixed")" -gt 0 ]; then
    printf '## Fixed\n\n'
    table "$fixed"
    echo
  fi
  if [ "$(jq length <<<"$after")" -gt 0 ]; then
    printf '## Needs manual follow-up\n\n'
    echo 'No version that is allowed by the declared ranges, the overrides and `minimumReleaseAge` fixes these. Add a capped override or an ignore with a reason to `pnpm-workspace.yaml`, or wait for the patched version to be old enough.'
    echo
    table "$after"
  fi
} >"$report"

echo "unresolved=$(jq length <<<"$after")"
