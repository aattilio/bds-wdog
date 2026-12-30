# GitHub Actions automation

GitHub only executes workflows stored under `.github/workflows`, so the active
scheduled workflow lives at [`../../.github/workflows/watchdog.yml`](../../.github/workflows/watchdog.yml).
This directory contains the shell helpers it calls.

| File | Purpose |
| --- | --- |
| `restore-state.sh` | Restores `.watchdog-state/` from the `watchdog-state` branch (or creates an orphan worktree if the branch does not exist yet) into `$RUNNER_TEMP/parthenope-watchdog-state`. |
| `persist-state.sh` | Commits and pushes snapshot/report changes back to `watchdog-state` using the workflow `GITHUB_TOKEN`. |
| `../../.github/workflows/watchdog.yml` | Runs every 20 minutes, executes `pnpm check`, runs `pnpm watchdog`, uploads the state directory as an artifact (30 days) and persists it. |

## Why a dedicated `watchdog-state` branch?

- The default branch stays clean: no bot commits every 20 minutes and no
  branch-protection bypass is needed.
- `concurrency: parthenope-watchdog` serializes runs, preventing two snapshots
  from racing and sending duplicate notifications.
- The state directory is also uploaded as an artifact on every run (including
  failures) so recent state is always available for debugging.
- Persisting state is only attempted when the job reached the restore step. A
  notification failure leaves `latest.json` at the previous snapshot on purpose:
  the next run re-detects the same change and retries with the same `eventId`.

## Required secrets / variables

| Name | Where | Required | Notes |
| --- | --- | --- | --- |
| `GITHUB_TOKEN` | automatic | yes | Workflow permissions already declare `contents: write` and `issues: write`. |
| `WATCHDOG_EMAIL_API_KEY` | Actions secret | only for opt-in email | Provider API key (Resend-compatible). |
| `WATCHDOG_OPTIN_EMAILS` | Actions secret | only for opt-in email | Comma-separated explicit recipients. Overrides the empty list in `config-data`. |
| `WATCHDOG_WEBHOOK_SECRET` | Actions secret | only for webhook app | Not consumed by this scheduled workflow. |

Update `github.repository.owner/name` in `packages/config-data/sources/uniparthenope.json`
or rely on GitHub's automatic `GITHUB_REPOSITORY` environment variable.
