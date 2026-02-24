# OpenCode Artifacts

This directory holds project-local artifacts produced by the `.opencode` research/review workflows.

## Layout

- `docs/code-review/research/`: research writeups
- `docs/code-review/review/`: review writeups

The orchestrators write scratch run outputs for each run (more rounds when `power=true`):

- `docs/code-review/review/runs/<run-id>/...`
- `docs/code-review/research/runs/<run-id>/...`

## Scratch Files

- `**/_current.md` files are scratch working artifacts.
- They are ignored by git via `/.gitignore`.

Additionally, these are treated as scratch and ignored:

- `docs/code-review/**/runs/**` (per-run event logs and per-round worker outputs)
- `docs/code-review/.snapshots/**` (content-addressed snapshots created during runs)

If you want to keep a result, write it to a dated or named file under the same directory (for example: `docs/code-review/review/2026-02-10.md`).

## How To Run

- Run review: `/review <what to review> [rounds=N] [power=true] [artifact=docs/code-review/review/<file>.md]`
- Run research: `/research <topic> [rounds=N] [power=true] [artifact=docs/code-review/research/<file>.md]`

Additional review options:

- `mode=full|diff-only|diff-plus-context` (default: `full`)
- `referee_mode=always|auto|never` (default: `auto`)
- `worker_timeout_seconds=S` (default: `300`)
- `max_cost_usd=USD` (optional budget cap)
- `snapshot_optional=true` (optional; continue if snapshot fails after one retry)

Additional options (power=true):

- `max_rounds=N` (default: 10)
- `max_runtime_minutes=M` (default: 30)
- `max_artifact_lines=L` (default: 1200)

Optional:

- `run_id=ID` to group outputs under `docs/code-review/**/runs/ID/`

- Review known-issues suppression registry:
  - `docs/code-review/review/known_issues.json`
  - Findings with status `wont_fix` or `false_positive` are suppressed by the orchestrator while not expired

Notes:

- `artifact=` must be either the default `_current.md` or a single file directly under the directory (no nested subdirectories).
  - OK: `docs/code-review/review/2026-02-10.md`
  - Not OK: `docs/code-review/review/foo/bar.md`

## Quick Start

Example review run with the new controls:

- `/review review recent changes mode=diff-only referee_mode=auto max_cost_usd=1.50 worker_timeout_seconds=300`
- Debug-only snapshot behavior: add `snapshot_optional=true` to continue if snapshot creation fails after one retry.

How to suppress a known finding:

1. Copy the finding ID from the review artifact.
2. Add an entry to `docs/code-review/review/known_issues.json`:

```json
{
  "version": 1,
  "issues": [
    {
      "finding_id": "rev:M:security:src/example.ts:L42-L45:example-known-risk",
      "status": "wont_fix",
      "reason": "Accepted risk until migration is complete",
      "marked_by": "team@example.com",
      "marked_at": "2026-02-23T12:00:00Z",
      "expires_on": "2026-06-01T00:00:00Z"
    }
  ]
}
```

3. Run `/review` again; the finding is suppressed while not expired.

### power=true

`power=true` iterates until convergence (no new High/Med findings for 2 consecutive rounds) or until runtime limits are hit.

When High/Med converge, the orchestrator will ask whether you want a Low-only polish pass:

- No (stop)
- Yes (all Low)
- Yes (top 10 Low)

## Safety Notes

The commands inject git context via `!` shell expansions. They use hardened git diff flags (`--no-ext-diff --no-textconv`) to reduce risk when running in untrusted repos.

Snapshots are created via the custom tool `snapshot_artifact` and written under `docs/code-review/.snapshots/`.
