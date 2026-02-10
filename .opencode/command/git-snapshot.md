---
description: "Print a compact git snapshot"
---

This command prints a compact git snapshot suitable for pasting into an agent prompt.

Note: This is a command template that runs shell expansions (the !`...` blocks). It does not invoke an agent.

## Repo

!`git rev-parse --is-inside-work-tree >/dev/null 2>&1 && echo "git: yes" || echo "git: no"`

## Status

!`git --no-pager status --porcelain=v1 -b 2>/dev/null || echo "[git status unavailable]"`

## Diff (names)

!`git --no-pager diff --no-ext-diff --no-textconv --name-only 2>/dev/null || echo "[git diff unavailable]"`

## Diff (names, staged)

!`git --no-pager diff --no-ext-diff --no-textconv --name-only --cached 2>/dev/null || echo "[no staged changes or git unavailable]"`

## Diff (stat)

!`git --no-pager diff --no-ext-diff --no-textconv --stat 2>/dev/null || echo "[git diff --stat unavailable]"`

## Diff (stat, staged)

!`git --no-pager diff --no-ext-diff --no-textconv --stat --cached 2>/dev/null || echo "[no staged changes or git unavailable]"`

## Recent commits

!`git --no-pager log -n 10 --oneline --decorate --no-color 2>/dev/null || echo "[git log unavailable]"`
