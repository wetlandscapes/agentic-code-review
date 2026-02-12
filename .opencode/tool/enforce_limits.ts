import { tool } from "@opencode-ai/plugin"
import * as fs from "fs/promises"
import * as path from "path"

function normalizePosix(p: string) {
  return p.replace(/\\/g, "/")
}

function looksLikeWindowsAbs(p: string) {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p)
}

function mustBeRelativePath(p: string, name: string) {
  if (looksLikeWindowsAbs(p)) throw new Error(`${name}: windows absolute paths are not allowed`)
  if (path.isAbsolute(p)) throw new Error(`${name}: absolute paths are not allowed`)
  if (p.includes("\u0000")) throw new Error(`${name}: NUL byte is not allowed`)
}

function errnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return
  const rec = err as Record<string, unknown>
  if (typeof rec.code === "string") return rec.code
  return
}

async function ensureRealDirectory(dirPath: string, name: string) {
  try {
    const st = await fs.lstat(dirPath)
    if (st.isSymbolicLink()) throw new Error(`${name} must not be a symlink`)
    if (!st.isDirectory()) throw new Error(`${name} must be a directory`)
  } catch (err) {
    if (errnoCode(err) !== "ENOENT") throw err
    await fs.mkdir(dirPath, { recursive: true })
    const st = await fs.lstat(dirPath)
    if (st.isSymbolicLink()) throw new Error(`${name} must not be a symlink`)
    if (!st.isDirectory()) throw new Error(`${name} must be a directory`)
  }
}

async function mkdirpNoSymlink(rootDir: string, fullTargetDir: string, name: string) {
  const rel = path.relative(rootDir, fullTargetDir)
  if (!rel || rel === ".") return
  if (rel.startsWith(".." + path.sep) || rel === ".." || path.isAbsolute(rel)) {
    throw new Error(`${name}: path must be under ${rootDir}`)
  }

  let cur = rootDir
  for (const part of rel.split(path.sep)) {
    if (!part) continue
    cur = path.join(cur, part)
    try {
      const st = await fs.lstat(cur)
      if (st.isSymbolicLink()) throw new Error(`${name} must not traverse symlinks`)
      if (!st.isDirectory()) throw new Error(`${name} must be a directory`)
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") throw err
      await fs.mkdir(cur)
    }
  }
}

function mustBeUnderRoot(fullPath: string, fullRoot: string, name: string) {
  const root = fullRoot.endsWith(path.sep) ? fullRoot : fullRoot + path.sep
  if (fullPath !== fullRoot && !fullPath.startsWith(root)) {
    throw new Error(`${name}: path must be under ${fullRoot}`)
  }
}

function clampInt(n: number, min: number, max: number, name: string) {
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${name}: must be an integer`)
  if (n < min || n > max) throw new Error(`${name}: must be between ${min} and ${max}`)
  return n
}

async function readJson<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await fs.readFile(filePath, "utf-8")
    return JSON.parse(raw) as T
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return
    throw err
  }
}

async function writeJsonAtomic(filePath: string, obj: unknown) {
  const dir = path.dirname(filePath)
  const tmp = path.join(dir, `.tmp-${path.basename(filePath)}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const raw = JSON.stringify(obj)
  await fs.writeFile(tmp, raw, { encoding: "utf-8" })
  await fs.rename(tmp, filePath)
}

type LimitsState = {
  started_at_ms: number
  rounds_started: number
}

export default tool({
  description: "Enforce review/research run hard limits (rounds/runtime/lines)",
  args: {
    runRoot: tool.schema.string().describe("Run root directory (must be under docs/opencode/{review,research}/runs/)") ,
    artifactPath: tool.schema.string().describe("Artifact path (must be under docs/opencode/{review,research}/)") ,
    phase: tool.schema.enum(["start", "before_round", "after_round"]).describe("Which check to run"),
    round: tool.schema.number().int().optional().describe("Current round number (1-based)") ,
    maxRounds: tool.schema.number().int().optional().describe("Maximum rounds (default: 10)") ,
    maxRuntimeMinutes: tool.schema.number().int().optional().describe("Maximum runtime minutes (default: 30)") ,
    maxArtifactLines: tool.schema.number().int().optional().describe("Maximum artifact lines (default: 1200)") ,
  },
  async execute(args, ctx) {
    // Validate raw inputs before normalization.
    mustBeRelativePath(args.runRoot, "runRoot")
    mustBeRelativePath(args.artifactPath, "artifactPath")

    const runRootRel = normalizePosix(args.runRoot).replace(/\/+$/, "")
    const artifactRel = normalizePosix(args.artifactPath)

    mustBeRelativePath(runRootRel, "runRoot")
    mustBeRelativePath(artifactRel, "artifactPath")

    const fullRunRoot = path.resolve(ctx.directory, runRootRel)
    const fullArtifact = path.resolve(ctx.directory, artifactRel)

    const allowedReviewRuns = path.resolve(ctx.directory, "docs/opencode/review/runs")
    const allowedResearchRuns = path.resolve(ctx.directory, "docs/opencode/research/runs")
    const allowedReviewRoot = path.resolve(ctx.directory, "docs/opencode/review")
    const allowedResearchRoot = path.resolve(ctx.directory, "docs/opencode/research")

    // Disallow using the runs root itself (must be a subdirectory).
    if (fullRunRoot === allowedReviewRuns || fullRunRoot === allowedResearchRuns) {
      throw new Error("runRoot must be a subdirectory under the runs root")
    }

    const isReviewRun = fullRunRoot.startsWith(allowedReviewRuns + path.sep)
    const isResearchRun = fullRunRoot.startsWith(allowedResearchRuns + path.sep)
    if (!isReviewRun && !isResearchRun) {
      throw new Error("runRoot must be under docs/opencode/review/runs/ or docs/opencode/research/runs/")
    }

    if (isReviewRun) mustBeUnderRoot(fullArtifact, allowedReviewRoot, "artifactPath")
    if (isResearchRun) mustBeUnderRoot(fullArtifact, allowedResearchRoot, "artifactPath")

    const maxRounds = clampInt(args.maxRounds ?? 10, 1, 100, "maxRounds")
    const maxRuntimeMinutes = clampInt(args.maxRuntimeMinutes ?? 30, 1, 24 * 60, "maxRuntimeMinutes")
    const maxArtifactLines = clampInt(args.maxArtifactLines ?? 1200, 1, 50_000, "maxArtifactLines")

    const allowedRunsRoot = isReviewRun ? allowedReviewRuns : allowedResearchRuns

    // Create runRoot safely: ensure we never traverse symlinks while creating directories.
    await ensureRealDirectory(allowedRunsRoot, "runs root")
    await mkdirpNoSymlink(allowedRunsRoot, fullRunRoot, "runRoot")

    // Defense-in-depth: reject symlink escapes for runRoot even if it already existed.
    const allowedRunsRootReal = await fs.realpath(allowedRunsRoot).catch(() => allowedRunsRoot)
    const fullRunRootReal = await fs.realpath(fullRunRoot).catch(() => fullRunRoot)
    mustBeUnderRoot(fullRunRootReal, allowedRunsRootReal, "runRoot")
    const statePath = path.join(fullRunRoot, "limits.json")
    const now = Date.now()

    const existing = await readJson<LimitsState>(statePath)
    let state: LimitsState

    if (args.phase === "start") {
      state = {
        started_at_ms: now,
        rounds_started: 0,
      }
      await writeJsonAtomic(statePath, state)
      return JSON.stringify({
        ok: true,
        phase: args.phase,
        state,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      })
    }

    if (!existing) {
      return JSON.stringify({
        ok: false,
        phase: args.phase,
        reason: "limits_state_missing",
        state: undefined,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      })
    }

    state = existing

    const elapsedMs = now - state.started_at_ms
    const elapsedMinutes = Math.floor(elapsedMs / 60000)

    if (elapsedMs >= maxRuntimeMinutes * 60_000) {
      return JSON.stringify({
        ok: false,
        phase: args.phase,
        reason: "max_runtime_minutes",
        elapsedMinutes,
        state,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      })
    }

    if (args.phase === "before_round") {
      const round = clampInt(args.round ?? state.rounds_started + 1, 1, 10_000, "round")
      if (round > maxRounds) {
        return JSON.stringify({
          ok: false,
          phase: args.phase,
          reason: "max_rounds",
          round,
          elapsedMinutes,
          state,
          limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
        })
      }
      state.rounds_started = Math.max(state.rounds_started, round)
      await writeJsonAtomic(statePath, state)
      return JSON.stringify({
        ok: true,
        phase: args.phase,
        round,
        elapsedMinutes,
        state,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      })
    }

    // after_round
    let lines = 0
    try {
      const lst = await fs.lstat(fullArtifact)
      if (lst.isSymbolicLink()) {
        throw new Error("artifactPath must not be a symlink")
      }
      const content = await fs.readFile(fullArtifact, "utf-8")
      lines = content.split("\n").length
    } catch (err) {
      if (errnoCode(err) === "ENOENT") {
        // If artifact doesn't exist, treat as 0 lines.
        lines = 0
      } else {
        throw err
      }
    }

    return JSON.stringify({
      ok: true,
      phase: args.phase,
      elapsedMinutes,
      state,
      limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      artifact: {
        lines,
        over_limit: lines > maxArtifactLines,
      },
    })
  },
})
