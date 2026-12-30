#!/usr/bin/env bash
set -euo pipefail

: "${WATCHDOG_STATE_WORKTREE:?WATCHDOG_STATE_WORKTREE is required}"
: "${WATCHDOG_STATE_DIR:?WATCHDOG_STATE_DIR is required}"

mkdir -p "$WATCHDOG_STATE_DIR"
cd "$WATCHDOG_STATE_WORKTREE"
git add -A

if git diff --cached --quiet; then
  echo "No watchdog state changes to persist."
  exit 0
fi

git -c user.name="github-actions[bot]" \
  -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
  commit -q -m "chore(state): watchdog snapshot ${GITHUB_RUN_ID:-local}"

git push origin "HEAD:refs/heads/watchdog-state"
echo "Watchdog state pushed to watchdog-state branch."
