#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_SERVER_URL:?GITHUB_SERVER_URL is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"

state_worktree="${RUNNER_TEMP:?RUNNER_TEMP is required}/parthenope-watchdog-state"
state_branch="watchdog-state"

rm -rf "$state_worktree"
git worktree prune

if git ls-remote --exit-code --heads origin "$state_branch" >/dev/null 2>&1; then
  echo "Restoring state from origin/${state_branch}"
  git worktree add --detach "$state_worktree" "origin/${state_branch}"
  git -C "$state_worktree" checkout -B "$state_branch"
else
  echo "State branch origin/${state_branch} does not exist yet; creating an orphan worktree"
  mkdir -p "$state_worktree"
  git -C "$state_worktree" init -q
  git -C "$state_worktree" checkout -q -b "$state_branch"
  git -C "$state_worktree" remote add origin "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git"
fi

mkdir -p "${state_worktree}/.watchdog-state"
{
  echo "WATCHDOG_STATE_WORKTREE=${state_worktree}"
  echo "WATCHDOG_STATE_DIR=${state_worktree}/.watchdog-state"
} >> "$GITHUB_ENV"
