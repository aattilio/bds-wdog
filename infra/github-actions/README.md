# GitHub Actions automation

GitHub only executes workflows stored under `.github/workflows`, so the active
scheduled workflow lives at
[`../../.github/workflows/watchdog.yml`](../../.github/workflows/watchdog.yml)
and this directory contains the shell helpers it invokes.
`restore-state.sh` restores `.watchdog-state/` from the `watchdog-state` branch
into `$RUNNER_TEMP/parthenope-watchdog-state`, or creates an orphan worktree and
copies the checkout authentication header when the branch does not exist yet.
`persist-state.sh` commits and pushes snapshot and report changes back to the
`watchdog-state` branch using the workflow `GITHUB_TOKEN`.

The dedicated state branch keeps the default branch clean so there are no bot
commits every 20 minutes and no branch-protection bypass is required. The
workflow uses `concurrency: parthenope-watchdog`, which serialises runs and
prevents two snapshots from racing or sending duplicate notifications. The state
directory is also uploaded as an artifact on every run, including failures, so
recent state is always available for debugging. Persisting state is only
attempted when the job reached the restore step; a notification failure leaves
`latest.json` at the previous snapshot on purpose so the next run re-detects the
same change and retries with the same event identifier.

The workflow uses the automatic `GITHUB_TOKEN` with the declared `contents:
write` and `issues: write` permissions and does not need any other mandatory
secret. `WATCHDOG_NTFY_TOPIC` is an optional Actions secret holding the random
ntfy topic for free push notifications; when it is unset the ntfy channel
returns skipped without failing the run. `GITHUB_WEBHOOK_SECRET` is optional and
is only consumed by the separate webhook application, not by the scheduled
workflow. The repository owner and name come from
`github.repository.owner/name` in
`packages/config-data/sources/uniparthenope.json` or from the automatic
`GITHUB_REPOSITORY` variable provided by Actions.
