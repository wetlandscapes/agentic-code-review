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
  description: "Create a content-addressed snapshot of a docs/opencode artifact",
  args: {
    artifactPath: tool.schema.string().describe("Path to artifact (must be under docs/opencode/)"),
    snapshotDir: tool.schema
      .string()
      .optional()
      .describe("Snapshot directory (default: docs/opencode/.snapshots; overrides are not allowed)"),
  },
  async execute(args, ctx) {
    const artifactPathRel = normalizePosix(args.artifactPath)
    const snapshotDirRel = normalizePosix(args.snapshotDir ?? "docs/opencode/.snapshots").replace(/\/+$/, "")

    mustBeRelativePath(artifactPathRel, "artifactPath")
    mustBeRelativePath(snapshotDirRel, "snapshotDir")

    // Defense-in-depth: snapshot output location is intentionally fixed.
    if (snapshotDirRel !== "docs/opencode/.snapshots") {
      throw new Error('snapshotDir must be "docs/opencode/.snapshots"')
    }

    const allowedArtifactRoot = path.resolve(ctx.directory, "docs/opencode")
    const allowedSnapshotRoot = path.resolve(ctx.directory, "docs/opencode/.snapshots")

    const fullArtifact = path.resolve(ctx.directory, artifactPathRel)
    mustBeUnderRoot(fullArtifact, allowedArtifactRoot, "artifactPath")

    const allowedArtifactRootReal = await fs.realpath(allowedArtifactRoot).catch(() => allowedArtifactRoot)

    // Ensure snapshot root exists and is a real directory (not a symlink).
    await ensureRealDirectory(allowedSnapshotRoot, "snapshot root")

    const allowedSnapshotRootReal = await fs.realpath(allowedSnapshotRoot).catch(() => allowedSnapshotRoot)
    mustBeUnderRoot(allowedSnapshotRootReal, allowedArtifactRootReal, "snapshot root")

    const noFollow = (fsConstants as Record<string, unknown>).O_NOFOLLOW
    const O_NOFOLLOW = typeof noFollow === "number" ? noFollow : 0

    const fd = await fs.open(fullArtifact, fsConstants.O_RDONLY | O_NOFOLLOW)
    try {
      // Validate the opened file descriptor resolves under docs/opencode/.
      let fdPath: string
      try {
        fdPath = stripDeletedSuffix(await fs.readlink(`/proc/self/fd/${fd.fd}`))
      } catch {
        throw new Error("unable to resolve opened file path via /proc; cannot safely validate artifactPath")
      }
      mustBeUnderRoot(fdPath, allowedArtifactRootReal, "artifactPath")

      const content = await fd.readFile("utf-8")
      const sha = createHash("sha256").update(content, "utf-8").digest("hex")

      const fullSnapshot = path.join(allowedSnapshotRoot, `${sha}.md`)
      mustBeUnderRoot(fullSnapshot, allowedSnapshotRoot, "snapshotPath")

      const snapshotPath = normalizePosix(path.relative(ctx.directory, fullSnapshot))

      // Re-check snapshot root immediately before file operations (defense-in-depth).
      await ensureRealDirectory(allowedSnapshotRoot, "snapshot root")

      try {
        await fs.writeFile(fullSnapshot, content, { encoding: "utf-8", flag: "wx" })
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
          const existing = await snapFd.readFile("utf-8")
          if (existing !== content) {
            throw new Error(`snapshot content mismatch for sha256=${sha}`)
          }
        } finally {
          await snapFd.close()
        }
      }

      return {
        sha256: sha,
        snapshotPath,
      }
    } finally {
      await fd.close()
    }
  },
})
