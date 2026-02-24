import { tool } from "@opencode-ai/plugin"
import { createHash } from "crypto"
import { constants as fsConstants } from "fs"
import * as fs from "fs/promises"
import * as path from "path"

function normalizePosix(p: string) {
  return p.replace(/\\/g, "/")
}

function mustBeRelativePath(p: string, name: string) {
  if (path.isAbsolute(p)) throw new Error(`${name}: absolute paths are not allowed`)
  if (p.includes("\u0000")) throw new Error(`${name}: NUL byte is not allowed`)
}

function mustBeUnderRoot(fullPath: string, fullRoot: string, name: string) {
  const root = fullRoot.endsWith(path.sep) ? fullRoot : fullRoot + path.sep
  if (fullPath !== fullRoot && !fullPath.startsWith(root)) {
    throw new Error(`${name}: path must be under ${fullRoot}`)
  }
}

function errnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return
  const rec = err as Record<string, unknown>
  if (typeof rec.code === "string") return rec.code
  return
}

function stripDeletedSuffix(p: string) {
  // Linux readlink("/proc/self/fd/N") may return "... (deleted)".
  return p.replace(/ \(deleted\)$/, "")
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

export default tool({
  description: "Create a content-addressed snapshot of a docs/code-review artifact",
  args: {
    artifactPath: tool.schema.string().describe("Path to artifact (must be under docs/code-review/)"),
    snapshotDir: tool.schema
      .string()
      .optional()
      .describe("Snapshot directory (default: docs/code-review/.snapshots; overrides are not allowed)"),
  },
  async execute(args, ctx) {
    const artifactPathRel = normalizePosix(args.artifactPath)
    const snapshotDirRel = normalizePosix(args.snapshotDir ?? "docs/code-review/.snapshots").replace(/\/+$/, "")

    mustBeRelativePath(artifactPathRel, "artifactPath")
    mustBeRelativePath(snapshotDirRel, "snapshotDir")

    // Defense-in-depth: snapshot output location is intentionally fixed.
    if (snapshotDirRel !== "docs/code-review/.snapshots") {
      throw new Error('snapshotDir must be "docs/code-review/.snapshots"')
    }

    const allowedArtifactRoot = path.resolve(ctx.directory, "docs/code-review")
    const allowedSnapshotRoot = path.resolve(ctx.directory, "docs/code-review/.snapshots")

    const workspaceReal = await fs.realpath(ctx.directory)

    // Ensure our trust roots are real directories under the workspace.
    const artLst = await fs.lstat(allowedArtifactRoot)
    if (artLst.isSymbolicLink()) throw new Error("artifact root must not be a symlink")
    if (!artLst.isDirectory()) throw new Error("artifact root must be a directory")
    const allowedArtifactRootReal = await fs.realpath(allowedArtifactRoot)
    mustBeUnderRoot(allowedArtifactRootReal, workspaceReal, "artifact root")

    await ensureRealDirectory(allowedSnapshotRoot, "snapshot root")
    const allowedSnapshotRootReal = await fs.realpath(allowedSnapshotRoot)
    mustBeUnderRoot(allowedSnapshotRootReal, workspaceReal, "snapshot root")

    const fullArtifact = path.resolve(ctx.directory, artifactPathRel)
    mustBeUnderRoot(fullArtifact, allowedArtifactRoot, "artifactPath")

    mustBeUnderRoot(allowedSnapshotRootReal, allowedArtifactRootReal, "snapshot root")

    const noFollow = (fsConstants as Record<string, unknown>).O_NOFOLLOW
    const O_NOFOLLOW = typeof noFollow === "number" ? noFollow : 0

    const fd = await fs.open(fullArtifact, fsConstants.O_RDONLY | O_NOFOLLOW)
    try {
      const stFd = await fd.stat()
      if (!stFd.isFile()) throw new Error("artifactPath must be a regular file")

      // Validate the opened file descriptor resolves under docs/code-review/.
      // Prefer procfs (Linux). Fallback to realpath-based validation when procfs is unavailable.
      let fdPath: string | undefined
      try {
        fdPath = stripDeletedSuffix(await fs.readlink(`/proc/self/fd/${fd.fd}`))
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

      const contentBuf = await fd.readFile()
      const sha = createHash("sha256").update(contentBuf).digest("hex")

      const fullSnapshot = path.join(allowedSnapshotRoot, `${sha}.md`)
      mustBeUnderRoot(fullSnapshot, allowedSnapshotRoot, "snapshotPath")

      const snapshotPath = normalizePosix(path.relative(ctx.directory, fullSnapshot))

      // Re-check snapshot root immediately before file operations (defense-in-depth).
      await ensureRealDirectory(allowedSnapshotRoot, "snapshot root")

      try {
        await fs.writeFile(fullSnapshot, contentBuf, { flag: "wx" })
      } catch (err) {
        if (errnoCode(err) !== "EEXIST") throw err

        await ensureRealDirectory(allowedSnapshotRoot, "snapshot root")

        // Do not follow symlinks when verifying existing snapshot content.
        const snapLst = await fs.lstat(fullSnapshot)
        if (snapLst.isSymbolicLink()) {
          throw new Error(`snapshot path must not be a symlink for sha256=${sha}`)
        }

        const snapFd = await fs.open(fullSnapshot, fsConstants.O_RDONLY | O_NOFOLLOW)
        try {
          const snapStat = await snapFd.stat()
          if (!snapStat.isFile()) {
            throw new Error(`snapshot path is not a file for sha256=${sha}`)
          }
          const existingBuf = await snapFd.readFile()
          if (Buffer.compare(existingBuf, contentBuf) !== 0) {
            throw new Error(`snapshot content mismatch for sha256=${sha}`)
          }
        } finally {
          await snapFd.close()
        }
      }

      return JSON.stringify({
        sha256: sha,
        snapshotPath,
      })
    } finally {
      await fd.close()
    }
  },
})
