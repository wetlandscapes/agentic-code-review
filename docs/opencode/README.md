# OpenCode Artifacts

This directory holds project-local artifacts produced by the `.opencode` research/review workflows.

## Layout

- `docs/opencode/research/`: research writeups
- `docs/opencode/review/`: review writeups

The orchestrators write scratch run outputs for each run (more rounds when `power=true`):

- `docs/opencode/review/runs/<run-id>/...`
- `docs/opencode/research/runs/<run-id>/...`

## Scratch Files

- `**/_current.md` files are scratch working artifacts.
- They are ignored by git via `/.gitignore`.

Additionally, these are treated as scratch and ignored:

- `docs/opencode/**/runs/**` (per-run event logs and per-round worker outputs)
- `docs/opencode/.snapshots/**` (content-addressed snapshots created during runs)

If you want to keep a result, write it to a dated or named file under the same directory (for example: `docs/opencode/review/2026-02-10.md`).

## How To Run

- Run review: `/review <what to review> [rounds=N] [power=true] [artifact=docs/opencode/review/<file>.md]`
- Run research: `/research <topic> [rounds=N] [power=true] [artifact=docs/opencode/research/<file>.md]`

Additional options (power=true):

- `max_rounds=N` (default: 10)
- `max_runtime_minutes=M` (default: 30)
- `max_artifact_lines=L` (default: 1200)

Optional:

- `run_id=ID` to group outputs under `docs/opencode/**/runs/ID/`

Notes:

- `artifact=` must be either the default `_current.md` or a single file directly under the directory (no nested subdirectories).
  - OK: `docs/opencode/review/2026-02-10.md`
  - Not OK: `docs/opencode/review/foo/bar.md`

### power=true

`power=true` iterates until convergence (no new High/Med findings for 2 consecutive rounds) or until runtime limits are hit.

When High/Med converge, the orchestrator will ask whether you want a Low-only polish pass:

- No (stop)
- Yes (all Low)
- Yes (top 10 Low)

## Safety Notes

The commands inject git context via `!` shell expansions. They use hardened git diff flags (`--no-ext-diff --no-textconv`) to reduce risk when running in untrusted repos.

Snapshots are created via the custom tool `snapshot_artifact` and written under `docs/opencode/.snapshots/`.
