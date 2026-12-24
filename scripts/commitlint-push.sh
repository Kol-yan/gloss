#!/usr/bin/env bash
# Lints the commit messages a push to a long-lived branch brings in.
#
# usage: commitlint-push.sh <sha before the push> <sha after the push> <baseline sha>
#
# Older commits predate enforcement, including some in the first push.
# If the push starts at or before the baseline, check only commits after it.
# Skip branch creation because an all-zero "before" provides no range.
set -euo pipefail

before="${1:?sha before the push}"
after="${2:?sha after the push}"
baseline="${3:?baseline sha}"

if [[ "$before" =~ ^0+$ ]]; then
  echo "New branch: no commit range to lint."
  exit 0
fi

from="$before"
if git cat-file -e "${baseline}^{commit}" 2>/dev/null \
  && git merge-base --is-ancestor "$before" "$baseline" 2>/dev/null; then
  from="$baseline"
fi

if [ "$(git rev-list --count "${from}..${after}")" = "0" ]; then
  echo "No new commits after ${from}."
  exit 0
fi

echo "Linting ${from}..${after}"
npx --no-install commitlint --config commitlint.config.mjs --from "$from" --to "$after" --verbose
