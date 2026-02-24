# Implementation Plan: Top Priority Gaps from 20260222 Gap Analysis

**Source:** `docs/code-review/research/runs/20260222-gap-analysis/`  
**Date:** 2026-02-22  
**Priority:** Implement items 1-5 for immediate operational impact

---

## 1. Referee Invocation Policy (HIGH impact, LOW complexity)

### Problem
`.opencode/agents/review.md:L104` says "Optionally call review_referee" with zero policy for when to invoke it. Two identical runs can produce different outputs depending on LLM orchestrator decision.

### Solution
Add `referee_mode` option with explicit decision logic.

### Implementation

#### File: `.opencode/agents/review.md`

**Location:** Line 104 (replace "Optionally call review_referee...")

**Replace:**
```markdown
Optionally call review_referee to reconcile disagreements into consensus findings and disputed findings.
```

**With:**
```markdown
Call review_referee according to `referee_mode` option (default: `auto`):
- `always`: Call referee after every round (highest quality, highest cost)
- `auto`: Call referee when critics disagree:
  - 2+ critics assign different severities to the same `(path, anchor)` location, OR
  - A finding is flagged by only 1 critic (others did not mention it)
- `never`: Skip referee entirely (use first critic's output or merge by ID only)

Detection logic for `auto` mode:
1. Group findings by `(category, path, anchor)` tuple (ignore slug)
2. If 2+ findings in same group have different severities → disagreement
3. If any finding has no matches in other critics' outputs → single-critic finding
4. Call referee with all critics' outputs if disagreement detected

The referee produces two lists: consensus findings (2+ critics agree) and disputed findings (unresolved disagreement).
```

**Additional changes:**

1. **Parse `referee_mode` from inline options** (Line 75-81):
```markdown
Inputs (inline options):
- rounds=N (default: 2)
- power=true (iterate until convergence)
- artifact=PATH (must be under docs/code-review/review/)
- run_id=ID (optional)
- referee_mode=always|auto|never (default: auto)
- max_rounds, max_runtime_minutes, max_artifact_lines (power mode limits)
```

2. **Update event log** (Line 111):
```markdown
- Append JSONL events: worker_started/worker_completed, round_completed
- Include referee invocation reason in worker_started event:
  {"event":"worker_started","worker":"review_referee","reason":"auto:severity_disagreement","locations":[...]}
```

**Complexity:** LOW (text-only changes, no tool edits)  
**Impact:** HIGH (eliminates non-determinism bug)  
**Verification:** Manual review + smoke test with explicit `referee_mode=always` vs `referee_mode=never`

---

## 2. Worker Timeout & Error Handling Policy (HIGH impact, MED complexity)

### Problem
- No timeout for individual critics (only global `max_runtime_minutes`)
- No retry/skip/abort policy when a critic throws an exception or hangs
- Snapshot failures fail-open ("retry once, then continue")

### Solution
Add worker-level timeouts and explicit error handling policies.

### Implementation

#### File: `.opencode/agents/review.md`

**Location:** Line 98-111 (worker orchestration section)

**Replace:**
```markdown
Run rounds. In each round:
  - Call review_critic_claude, review_critic_codex, review_critic_pickle (in parallel or sequential)
  - Write raw outputs to docs/code-review/review/runs/<run_id>/round-<n>/{critic-claude.md, critic-codex.md, critic-pickle.md}
  - Optionally call review_referee...
  - Update artifact...
  - Append JSONL events...
```

**With:**
```markdown
Run rounds. In each round:
  - Call review_critic_claude, review_critic_codex, review_critic_pickle with per-worker timeout (default: 5 minutes per critic)
  - Error handling policy:
    - **Worker timeout:** If critic exceeds timeout, write `worker_timeout` event, skip that critic, continue with remaining critics
    - **Worker exception:** If critic throws (network error, API error, invalid output), write `worker_failed` event with error details, skip that critic
    - **Minimum viable round:** Require at least 1 critic success per round; if all 3 critics fail, abort run with `termination_reason=all_critics_failed`
  - Write raw outputs to docs/code-review/review/runs/<run_id>/round-<n>/{critic-claude.md, critic-codex.md, critic-pickle.md}
    - For failed/timed-out critics, write error log file: `critic-<name>-error.log`
  - Call review_referee according to `referee_mode` (only if 2+ critics succeeded)
  - Update artifact (mark findings from failed critics as `source=<critic> [INCOMPLETE]`)
  - Append JSONL events:
    - worker_started: {"event":"worker_started","worker":"review_critic_claude","timestamp":"..."}
    - worker_completed: {"event":"worker_completed","worker":"review_critic_claude","duration_seconds":8.3,"status":"success|timeout|failed","error":"..."}
    - round_started: {"event":"round_started","round":N,"timestamp":"..."}
    - round_completed: {"event":"round_completed","round":N,"critics_succeeded":2,"critics_failed":1,"duration_seconds":25.7}
```

**Add new section** (after Line 111, before snapshot):

```markdown
### Worker timeout configuration

- `worker_timeout_seconds` option (default: 300 = 5 minutes)
- Applies to each critic individually
- Timeout includes specialist delegation time
- On timeout:
  - Kill worker gracefully (send interrupt signal)
  - Wait 5 seconds for cleanup
  - Force-kill if still running
  - Write timeout event: `{"event":"worker_timeout","worker":"review_critic_claude","elapsed_seconds":305}`
```

**Location:** Line 125-127 (snapshot retry logic)

**Replace:**
```markdown
- Call snapshot_artifact...
- If snapshot_artifact fails:
  - Retry once.
  - If it still fails, write a `snapshot_failed` event, replace `PENDING` with `FAILED`, and continue.
```

**With:**
```markdown
- Call snapshot_artifact...
- If snapshot_artifact fails:
  - Retry once with 2-second delay.
  - If retry fails, **abort run** with `termination_reason=snapshot_failed_critical`
  - Rationale: Snapshots are critical audit infrastructure; failed snapshots = incomplete provenance trail
  - Write final event: `{"event":"run_aborted","reason":"snapshot_failed","round":N,"snapshot_attempts":2}`
  
**Optional fail-open mode:** Add `--snapshot-optional` flag to allow continuing on snapshot failures (for debugging only, not production).
```

**Complexity:** MED (requires timeout implementation in orchestrator runtime)  
**Impact:** HIGH (prevents hung runs, improves observability)  
**Verification:** 
- Smoke test with deliberately slow critic (sleep 10 minutes)
- Smoke test with failing snapshot (chmod permissions test)

---

## 3. Diff-Scoped Review Mode (HIGH impact, HIGH complexity)

### Problem
Git diff context is injected at command level but critics always read full codebase. For PR workflows, this is economically unviable (3 models × 100K LOC for a 10-line change).

### Solution
Add `mode` option: `full|diff-only|diff-plus-context`. Wire git diff through to critic read scoping.

### Implementation

#### File: `.opencode/command/review.md`

**Location:** Line 22-36 (git context injection)

**Add after Line 22:**
```markdown
## Mode selection

The review can operate in three modes:

- **full** (default for manual runs): Review entire codebase
- **diff-only**: Review only changed lines ± 5 lines context from most recent commit
- **diff-plus-context**: Review changed files + direct callers/imports (1-hop dependency graph)

Set via inline option: `mode=full|diff-only|diff-plus-context`

When `mode=diff-only` or `diff-plus-context`:
- Parse git diff output to extract changed file list + line ranges
- Pass scoped file list to critics via orchestrator
- Critics receive focused read scope (cannot read unchanged files)
```

**Keep existing git context injection** (Lines 23-36) but add note:
```markdown
Git context (always provided to orchestrator for awareness):

!`git --no-pager status...` (unchanged)
!`git --no-pager diff...` (unchanged)

**Note:** In `diff-only` or `diff-plus-context` modes, this diff output is parsed to restrict critic file access.
```

#### File: `.opencode/agents/review.md`

**Location:** Line 75-81 (parse options)

**Add:**
```markdown
- mode=full|diff-only|diff-plus-context (default: full)
```

**Location:** Line 98-101 (call critics)

**Add before calling critics:**
```markdown
- If mode=diff-only:
  - Parse git diff output to extract: changed_files = [list of file paths], changed_ranges = {file: [(start_line, end_line), ...]}
  - Construct scoped_files list: all files in changed_files
  - Pass scoped_files to each critic as a constraint (read permission limited to these files only)

- If mode=diff-plus-context:
  - Parse git diff for changed_files
  - For each changed file, extract import/require statements (language-specific)
  - Add imported files to scoped_files (1-hop only, not transitive)
  - Pass scoped_files to critics

- If mode=full:
  - No file scoping (critics have full read access)
```

**Complexity:** HIGH (requires git diff parsing + file scoping mechanism)  
**Impact:** HIGH (enables CI/CD integration with cost control)  
**Verification:**
- Unit test: Parse sample git diff output, verify correct file+range extraction
- Integration test: Run review with `mode=diff-only` on a 10-line PR, verify critics only read changed files
- Cost test: Compare token usage `mode=full` vs `mode=diff-only` on same PR (expect 90%+ reduction)

#### Implementation Notes

**Git diff parsing** (pseudo-code for orchestrator):
```typescript
function parseGitDiff(diffOutput: string): {files: string[], ranges: Map<string, [number, number][]>} {
  const files = new Set<string>();
  const ranges = new Map<string, [number, number][]>();
  
  const lines = diffOutput.split('\n');
  let currentFile: string | null = null;
  
  for (const line of lines) {
    if (line.startsWith('diff --git')) {
      const match = line.match(/b\/(.+)$/);
      if (match) {
        currentFile = match[1];
        files.add(currentFile);
      }
    } else if (line.startsWith('@@') && currentFile) {
      // @@ -10,7 +10,8 @@ means: old start=10 len=7, new start=10 len=8
      const match = line.match(/@@ -\d+,\d+ \+(\d+),(\d+) @@/);
      if (match) {
        const start = parseInt(match[1]);
        const len = parseInt(match[2]);
        if (!ranges.has(currentFile)) ranges.set(currentFile, []);
        // Add ±5 lines context
        ranges.get(currentFile)!.push([Math.max(1, start - 5), start + len + 5]);
      }
    }
  }
  
  return {files: Array.from(files), ranges};
}
```

**Critic file scoping** (requires changes to critic runtime):
- Pass `scoped_files: string[]` to each critic
- Critic's `read` tool checks requested path against scoped_files
- If path not in scoped_files → return error "File not in review scope (mode=diff-only)"

---

## 4. Persistent Known-Issues Registry (MED impact, LOW complexity)

### Problem
No cross-session mechanism to mark findings as "won't fix" or "false positive". Every run re-flags dismissed issues → alarm fatigue after 20+ runs.

### Solution
Add `.opencode/review/known_issues.json` (git-tracked) with structured dismissal workflow.

### Implementation

#### File: `.opencode/review/known_issues.json` (NEW)

**Create file:**
```json
{
  "$schema": "https://opencode.ai/schemas/known_issues_v1.json",
  "version": 1,
  "issues": [
    {
      "finding_id": "rev:M:security:src/utils.ts:L42-L45:unused-import-intentional",
      "status": "wont_fix",
      "reason": "Import reserved for future use (planned feature)",
      "marked_by": "alice@example.com",
      "marked_at": "2026-02-15T10:30:00Z",
      "expires_on": "2026-05-15T00:00:00Z"
    }
  ]
}
```

**Schema fields:**
- `finding_id`: Stable ID from findings registry
- `status`: `wont_fix` | `false_positive` | `deferred`
- `reason`: Human-readable explanation (required)
- `marked_by`: Email or username
- `marked_at`: ISO 8601 timestamp
- `expires_on`: Optional expiration date (auto-reopen after this date)

#### File: `.opencode/agents/review.md`

**Location:** Line 82-84 (read artifact)

**Add after "Read the artifact if it exists...":**
```markdown
- Load known issues registry: `docs/code-review/review/known_issues.json` (if exists)
- Parse JSON, validate schema
- Build exclusion set: `known_issue_ids = Set(issue.finding_id for issue in registry where status in ['wont_fix', 'false_positive'])`
```

**Location:** Line 106-108 (update artifact)

**Add after critics run, before writing artifact:**
```markdown
- Filter findings: Remove any finding whose ID is in `known_issue_ids`
- Add metadata to artifact: `## Known issues (suppressed): N findings` with count
- If a known issue's `expires_on` date has passed:
  - Remove from `known_issue_ids` (allow re-flagging)
  - Add note in artifact: `## Expired dismissals: M findings re-opened`
```

**Add new section** (after Line 236, in workflow):

```markdown
### Managing known issues

To dismiss a finding:
1. Run review, get finding ID from artifact (e.g., `rev:M:security:...`)
2. Add entry to `.opencode/review/known_issues.json`:
   ```json
   {
     "finding_id": "rev:M:...",
     "status": "wont_fix",
     "reason": "Accepted risk: low-priority refactor",
     "marked_by": "your-email@example.com",
     "marked_at": "2026-02-22T15:00:00Z",
     "expires_on": "2026-08-22T00:00:00Z"  // 6 months
   }
   ```
3. Commit `known_issues.json` to git
4. Next review run will automatically filter this finding

To un-dismiss:
- Remove the entry from `known_issues.json` or change `status` to `reopened`
```

**Complexity:** LOW (JSON file + filter logic)  
**Impact:** MED (reduces alarm fatigue, improves usability)  
**Verification:**
- Smoke test: Add known issue, run review, verify finding suppressed
- Expiration test: Set `expires_on` to past date, verify finding re-appears

---

## 5. Cost/Token Tracking in Event Log (MED impact, LOW complexity)

### Problem
Event log schema doesn't mandate token/cost fields. Power mode can run 3 models × 10 rounds with no budget visibility or enforcement.

### Solution
Add required cost fields to event schema + budget enforcement.

### Implementation

#### File: `.opencode/agents/review.md`

**Location:** Line 86-87 (event log spec)

**Replace:**
```markdown
- Write an initial run_started JSONL event (one line JSON) including run_id, artifact path, options, and timestamp.
```

**With:**
```markdown
- Write an initial run_started JSONL event with schema:
  ```json
  {
    "event": "run_started",
    "run_id": "20260222-example",
    "artifact_path": "docs/code-review/review/_current.md",
    "options": {"rounds": 2, "power": false, "max_cost_usd": 10.0},
    "timestamp": "2026-02-22T10:00:00Z"
  }
  ```
- If `max_cost_usd` option is provided, enforce budget (abort run when exceeded)
```

**Location:** Line 111 (worker events)

**Replace:**
```markdown
- Append JSONL events for worker_started/worker_completed/round_completed.
```

**With:**
```markdown
- Append JSONL events with required cost fields:
  - `worker_completed`:
    ```json
    {
      "event": "worker_completed",
      "run_id": "...",
      "round": 1,
      "worker": "review_critic_claude",
      "timestamp": "...",
      "duration_seconds": 8.3,
      "tokens_input": 12500,
      "tokens_output": 3200,
      "cost_usd": 0.221,
      "model_id": "anthropic/claude-sonnet-4-5"
    }
    ```
  - `round_completed`:
    ```json
    {
      "event": "round_completed",
      "run_id": "...",
      "round": 1,
      "timestamp": "...",
      "duration_seconds": 25.7,
      "total_tokens": 47300,
      "total_cost_usd": 0.803
    }
    ```
  - If cumulative cost exceeds `max_cost_usd`, write:
    ```json
    {"event": "run_aborted", "reason": "max_cost_usd_exceeded", "cumulative_cost_usd": 10.15, "max_cost_usd": 10.0}
    ```
```

**Location:** Line 75-81 (parse options)

**Add:**
```markdown
- max_cost_usd=N (optional; abort run when cumulative cost exceeds N USD)
```

**Add new section** (after Line 111):

```markdown
### Cost tracking & budget enforcement

- After each worker completes, log token usage + cost (get from LLM API response metadata)
- Maintain running total: `cumulative_cost_usd += worker_cost`
- If `max_cost_usd` option is set:
  - Before starting next worker, check: `cumulative_cost_usd < max_cost_usd`
  - If exceeded, abort run with `termination_reason=max_cost_usd_exceeded`
  - Write `run_aborted` event with cost details
- At end of run, write `docs/code-review/review/runs/<run_id>/cost_report.json`:
  ```json
  {
    "run_id": "...",
    "total_cost_usd": 2.45,
    "rounds": 2,
    "workers": {
      "review_critic_claude": {"count": 2, "total_cost_usd": 0.91},
      "review_critic_codex": {"count": 2, "total_cost_usd": 0.78},
      "review_critic_pickle": {"count": 2, "total_cost_usd": 0.65},
      "review_referee": {"count": 1, "total_cost_usd": 0.11}
    }
  }
  ```
```

**Complexity:** LOW (extract metadata from API responses, add fields to events)  
**Impact:** MED (enables cost control, improves observability)  
**Verification:**
- Smoke test: Run review with `max_cost_usd=0.50`, verify abort when budget exceeded
- Inspect `cost_report.json` for accuracy vs. actual API charges

---

## 6. Event Log Observability Enhancements (MED impact, LOW complexity)

### Problem
No heartbeat/progress events, no per-round timing breakdown. Operators can't diagnose stuck runs or identify slow critics.

### Solution
Add `round_started`, `progress`, heartbeat events.

### Implementation

#### File: `.opencode/agents/review.md`

**Location:** Line 96 (before "Run rounds")

**Add:**
```markdown
### Observability events

Emit structured events for operational visibility:
- `round_started`: Before starting critic calls
- `progress`: Every 30 seconds during long-running workers (heartbeat)
- `worker_timeout`, `worker_failed`: On worker errors
- All events include `elapsed_seconds` field (time since `run_started`)
```

**Location:** Line 98 (inside "Run rounds" loop)

**Add at start of each round:**
```markdown
- Emit `round_started` event:
  ```json
  {"event": "round_started", "round": N, "timestamp": "...", "elapsed_seconds": 45}
  ```
```

**Add during long worker calls:**
```markdown
- While worker is running, emit progress heartbeat every 30 seconds:
  ```json
  {"event": "progress", "worker": "review_critic_claude", "elapsed_seconds": 180, "status": "running"}
  ```
- This allows external monitors to detect hung runs (no progress event for >60 seconds = likely stuck)
```

**Complexity:** LOW (add event emissions)  
**Impact:** MED (improves debugging, operational visibility)  
**Verification:** Tail `events.jsonl` during long run, verify heartbeat emissions

---

## Implementation Priority

### Phase 1: Immediate (1-2 days)
1. **Referee invocation policy** (Item 1) — Text-only changes, zero risk
2. **Cost tracking** (Item 5) — Low complexity, high operational value
3. **Known-issues registry** (Item 4) — Improves usability significantly

### Phase 2: Critical hardening (3-5 days)
4. **Worker timeout & error handling** (Item 2) — Prevents hung runs, requires runtime changes
5. **Observability events** (Item 6) — Pairs well with Item 2

### Phase 3: Feature expansion (1-2 weeks)
6. **Diff-scoped mode** (Item 3) — Highest complexity, enables new use cases (CI/CD)

---

## Verification Strategy

### Unit Tests
- Git diff parser: Test with various diff formats (added files, deleted files, renamed, binary)
- Known-issues filter: Test expiration logic, status filtering
- Cost aggregation: Test rounding, multi-round accumulation

### Integration Tests
- End-to-end smoke test with `mode=diff-only` on real PR
- Timeout test: Deliberately slow critic (sleep), verify abort
- Snapshot failure test: Make `.snapshots/` read-only, verify abort

### Acceptance Criteria
- [ ] Referee mode `auto` produces deterministic outputs (run same input twice, identical results)
- [ ] Worker timeout triggers within 5 minutes + 10 seconds tolerance
- [ ] Snapshot failure aborts run (no silent continuation)
- [ ] Diff-only mode reads <10% of files for typical PR (vs full mode)
- [ ] Known-issues suppression works across runs (dismissed finding stays dismissed)
- [ ] Cost tracking accurate within ±5% of actual API charges
- [ ] Event log includes all required fields (no missing duration_seconds, tokens, cost)

---

## Rollback Plan

All changes are additive (new options, new fields, new files). Rollback strategy:
1. Revert changes to `.opencode/agents/review.md`
2. Delete `.opencode/review/known_issues.json` (or leave empty: `{"version":1,"issues":[]}`)
3. Old runs (without new event fields) remain parseable (treat missing fields as null/0)

No breaking changes to existing workflows.

---

## Future Enhancements (Not in Scope)

- **Monorepo scoping** (Item #6 from round 2 skeptic) — Add `scope=path/to/subdir` option
- **Re-verification workflow** (Item #8) — Explicit "verify closed findings" task in next round
- **Business stakeholder reports** (Item #7) — Executive summary section, business_impact field
- **Baseline comparison** — `--baseline=<snapshot_sha>` for regression detection

These are valuable but lower priority than operational hardening (Phase 1-2 above).
