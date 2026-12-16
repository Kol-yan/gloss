#!/usr/bin/env bash
# Lints the commit messages a push to a long-lived branch brings in.
#
# usage: commitlint-push.sh <sha before the push> <sha after the push> <baseline sha>
#
# History up to the baseline was published before the rules were enforced and
# is never rewritten, so it is not linted: a push whose range starts before
# the baseline is linted from the baseline on. A push that creates a branch
# (all-zero "before") has no range and is skipped.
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
