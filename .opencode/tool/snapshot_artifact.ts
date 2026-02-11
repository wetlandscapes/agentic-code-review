import { tool } from "@opencode-ai/plugin"
import { createHash } from "crypto"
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

    // Prevent symlink escapes for the artifact path.
    const fullArtifactReal = await fs.realpath(fullArtifact)
    const allowedArtifactRootReal = await fs.realpath(allowedArtifactRoot).catch(() => allowedArtifactRoot)
    mustBeUnderRoot(fullArtifactReal, allowedArtifactRootReal, "artifactPath")

    // Ensure snapshot root exists and is a real directory (not a symlink).
    await fs.mkdir(allowedSnapshotRoot, { recursive: true })
    const snapStat = await fs.lstat(allowedSnapshotRoot)
    if (snapStat.isSymbolicLink()) throw new Error("snapshot root must not be a symlink")
    if (!snapStat.isDirectory()) throw new Error("snapshot root must be a directory")

    const fd = await fs.open(fullArtifactReal, "r")
    try {
      const content = await fd.readFile("utf-8")
      const sha = createHash("sha256").update(content, "utf-8").digest("hex")

      const fullSnapshot = path.join(allowedSnapshotRoot, `${sha}.md`)
      mustBeUnderRoot(fullSnapshot, allowedSnapshotRoot, "snapshotPath")

      const snapshotPath = normalizePosix(path.relative(ctx.directory, fullSnapshot))

      try {
        await fs.writeFile(fullSnapshot, content, { encoding: "utf-8", flag: "wx" })
      } catch (err: any) {
        if (err && err.code === "EEXIST") {
          const existing = await fs.readFile(fullSnapshot, "utf-8")
          if (existing !== content) {
            throw new Error(`snapshot content mismatch for sha256=${sha}`)
          }
        } else {
          throw err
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
