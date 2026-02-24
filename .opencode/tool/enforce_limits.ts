import { tool } from "@opencode-ai/plugin"
import { constants as fsConstants, createReadStream } from "fs"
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

function stripDeletedSuffix(p: string) {
  return p.replace(/ \(deleted\)$/, "")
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

function isSafeInt(n: unknown) {
  return typeof n === "number" && Number.isFinite(n) && Number.isInteger(n)
}

function validateState(state: LimitsState, now: number): string | undefined {
  if (!isSafeInt(state.started_at_ms) || !isSafeInt(state.rounds_started)) return "limits_state_invalid"
  if (state.started_at_ms < 0) return "limits_state_invalid"
  // Allow small clock skew but reject obviously bogus future timestamps.
  if (state.started_at_ms > now + 10 * 60_000) return "limits_state_invalid"
  if (state.rounds_started < 0 || state.rounds_started > 100_000) return "limits_state_invalid"
  return
}

async function countLinesFromFd(filePath: string, fd: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    let sawData = false
    let newlines = 0
    const stream = createReadStream(filePath, { fd, autoClose: false })
    stream.on("data", (chunk: Buffer) => {
      sawData = true
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 10) newlines++
      }
    })
    stream.on("error", (err) => {
      stream.destroy()
      reject(err)
    })
    stream.on("end", () => {
      // Match split("\n").length semantics:
      // - empty file => 1
      // - otherwise => (# of '\n') + 1
      resolve(sawData ? newlines + 1 : 1)
    })
  })
}

const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024

export default tool({
  description: "Enforce review/research run hard limits (rounds/runtime/lines)",
  args: {
    runRoot: tool.schema.string().describe("Run root directory (must be under docs/code-review/{review,research}/runs/)") ,
    artifactPath: tool.schema.string().describe("Artifact path (must be under docs/code-review/{review,research}/)") ,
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

    const allowedReviewRuns = path.resolve(ctx.directory, "docs/code-review/review/runs")
    const allowedResearchRuns = path.resolve(ctx.directory, "docs/code-review/research/runs")
    const allowedReviewRoot = path.resolve(ctx.directory, "docs/code-review/review")
    const allowedResearchRoot = path.resolve(ctx.directory, "docs/code-review/research")

    // Disallow using the runs root itself (must be a subdirectory).
    if (fullRunRoot === allowedReviewRuns || fullRunRoot === allowedResearchRuns) {
      throw new Error("runRoot must be a subdirectory under the runs root")
    }

    const isReviewRun = fullRunRoot.startsWith(allowedReviewRuns + path.sep)
    const isResearchRun = fullRunRoot.startsWith(allowedResearchRuns + path.sep)
    if (!isReviewRun && !isResearchRun) {
      throw new Error("runRoot must be under docs/code-review/review/runs/ or docs/code-review/research/runs/")
    }

    if (isReviewRun) mustBeUnderRoot(fullArtifact, allowedReviewRoot, "artifactPath")
    if (isResearchRun) mustBeUnderRoot(fullArtifact, allowedResearchRoot, "artifactPath")

    const maxRounds = clampInt(args.maxRounds ?? 10, 1, 100, "maxRounds")
    const maxRuntimeMinutes = clampInt(args.maxRuntimeMinutes ?? 30, 1, 24 * 60, "maxRuntimeMinutes")
    const maxArtifactLines = clampInt(args.maxArtifactLines ?? 1200, 1, 50_000, "maxArtifactLines")

    const allowedRunsRoot = isReviewRun ? allowedReviewRuns : allowedResearchRuns
    const allowedArtifactRoot = isReviewRun ? allowedReviewRoot : allowedResearchRoot

    // Workspace boundary: never traverse symlinks under ctx.directory.
    const workspaceReal = await fs.realpath(ctx.directory)

    // Do not assume ctx.directory is non-symlink; use workspaceReal as the trust boundary.
    await mkdirpNoSymlink(ctx.directory, allowedRunsRoot, "runs root")
    await mkdirpNoSymlink(ctx.directory, allowedArtifactRoot, "artifact root")

    const allowedRunsRootReal = await fs.realpath(allowedRunsRoot)
    const allowedArtifactRootReal = await fs.realpath(allowedArtifactRoot)
    mustBeUnderRoot(allowedRunsRootReal, workspaceReal, "runs root")
    mustBeUnderRoot(allowedArtifactRootReal, workspaceReal, "artifact root")

    // Create runRoot safely: ensure we never traverse symlinks while creating directories.
    await mkdirpNoSymlink(allowedRunsRoot, fullRunRoot, "runRoot")

    // Defense-in-depth: ensure runRoot stays under the runs root.
    const fullRunRootReal = await fs.realpath(fullRunRoot)
    mustBeUnderRoot(fullRunRootReal, allowedRunsRootReal, "runRoot")
    const statePath = path.join(fullRunRoot, "limits.json")
    const now = Date.now()

    const existing = await readJson<LimitsState>(statePath)
    let state: LimitsState

    if (args.phase === "start") {
      if (existing) {
        const stateErr = validateState(existing, now)
        if (!stateErr) {
          return JSON.stringify({
            ok: true,
            phase: args.phase,
            state: existing,
            limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
          })
        }
      }

      state = { started_at_ms: now, rounds_started: 0 }
      await writeJsonAtomic(statePath, state)
      return JSON.stringify({ ok: true, phase: args.phase, state, limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines } })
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

    const stateErr = validateState(state, now)
    if (stateErr) {
      return JSON.stringify({
        ok: false,
        phase: args.phase,
        reason: stateErr,
        state,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
      })
    }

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
    const noFollow = (fsConstants as Record<string, unknown>).O_NOFOLLOW
    const O_NOFOLLOW = typeof noFollow === "number" ? noFollow : 0

    let fh: fs.FileHandle | undefined
    try {
      fh = await fs.open(fullArtifact, fsConstants.O_RDONLY | O_NOFOLLOW)
    } catch (err) {
      if (errnoCode(err) === "ENOENT") {
        // If artifact doesn't exist, treat as 0 lines.
        return JSON.stringify({
          ok: true,
          phase: args.phase,
          elapsedMinutes,
          state,
          limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
          artifact: {
            lines: 0,
            over_limit: false,
          },
        })
      }
      throw err
    }

    try {
      const stFd = await fh.stat()
      if (!stFd.isFile()) throw new Error("artifactPath must be a regular file")

      if (stFd.size > MAX_ARTIFACT_BYTES) {
        return JSON.stringify({
          ok: false,
          phase: args.phase,
          reason: "artifact_too_large",
          elapsedMinutes,
          state,
          limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
          artifact: { bytes: stFd.size, max_bytes: MAX_ARTIFACT_BYTES },
        })
      }

      // Validate the opened fd resolves under the expected artifact root.
      let fdPath: string | undefined
      try {
        fdPath = stripDeletedSuffix(await fs.readlink(`/proc/self/fd/${fh.fd}`))
      } catch (err) {
        const code = errnoCode(err)
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EINVAL") throw err
      }

      if (fdPath) {
        mustBeUnderRoot(fdPath, allowedArtifactRootReal, "artifactPath")
      } else {
        const fullArtifactReal = await fs.realpath(fullArtifact)
        mustBeUnderRoot(fullArtifactReal, allowedArtifactRootReal, "artifactPath")
        const stPath = await fs.stat(fullArtifactReal)
        if (stPath.dev !== stFd.dev || stPath.ino !== stFd.ino) {
          throw new Error("artifactPath fd identity mismatch")
        }
      }

      const lines = await countLinesFromFd(fullArtifact, fh.fd)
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
    } catch (err) {
      return JSON.stringify({
        ok: false,
        phase: args.phase,
        reason: "artifact_check_failed",
        elapsedMinutes,
        state,
        limits: { maxRounds, maxRuntimeMinutes, maxArtifactLines },
        error: { code: errnoCode(err), message: String(err) },
      })
    } finally {
      await fh.close()
    }

    // Unreachable (all after_round paths return above).
  },
})
