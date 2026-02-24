---
description: "Run iterative review (writes docs/code-review/review/_current.md)"
agent: review
subtask: true
---

You are running the review workflow.

Artifact (default): docs/code-review/review/_current.md
- If the user provides artifact=PATH, use it (PATH must be under docs/code-review/review/).

Options:
- rounds=N (default: 2)
- power=true (iterate until convergence; higher cost/latency)
- mode=full|diff-only|diff-plus-context (default: full)
- referee_mode=always|auto|never (default: auto)
- worker_timeout_seconds=S (default: 300)
- max_cost_usd=USD (optional)
- snapshot_optional=true (optional; continue on snapshot failure after retry)
- max_rounds=N (default: 10 when power=true)
- max_runtime_minutes=M (default: 30 when power=true)
- max_artifact_lines=L (default: 1200)

Inputs:

$ARGUMENTS

Git snapshot:

!`git rev-parse --is-inside-work-tree >/dev/null 2>&1 && echo "git: yes" || echo "git: no"`

!`git --no-pager status --porcelain=v1 -b 2>/dev/null || echo "[git status unavailable]"`

!`git --no-pager diff --no-ext-diff --no-textconv --name-only 2>/dev/null || echo "[git diff unavailable]"`

!`git --no-pager diff --no-ext-diff --no-textconv --name-only --cached 2>/dev/null || echo "[no staged changes or git unavailable]"`

!`git --no-pager diff --no-ext-diff --no-textconv --stat 2>/dev/null || echo "[git diff --stat unavailable]"`

!`git --no-pager diff --no-ext-diff --no-textconv --stat --cached 2>/dev/null || echo "[no staged changes or git unavailable]"`

!`git --no-pager log -n 10 --oneline --decorate --no-color 2>/dev/null || echo "[git log unavailable]"`
