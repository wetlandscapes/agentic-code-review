import { tool } from "@opencode-ai/plugin"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"

function normalizePosix(p: string) {
  return p.replace(/\\/g, "/")
}

function requireUnder(rootRel: string, p: string) {
  const root = normalizePosix(rootRel).replace(/\/+$/, "") + "/"
  const target = normalizePosix(p)
  if (!target.startsWith(root)) {
    throw new Error(`path must be under ${rootRel}: ${p}`)
  }
}

export default tool({
  description: "Create a content-addressed snapshot of a docs/opencode artifact",
  args: {
    artifactPath: tool.schema.string().describe("Path to artifact (must be under docs/opencode/)"),
    snapshotDir: tool.schema
      .string()
      .optional()
      .describe("Snapshot directory (default: docs/opencode/.snapshots)"),
  },
  async execute(args, ctx) {
    const artifactPath = normalizePosix(args.artifactPath)
    const snapshotDir = normalizePosix(args.snapshotDir ?? "docs/opencode/.snapshots")

    if (path.isAbsolute(artifactPath) || path.isAbsolute(snapshotDir)) {
      throw new Error("absolute paths are not allowed")
    }
    if (artifactPath.includes("..") || snapshotDir.includes("..")) {
      throw new Error("path traversal is not allowed")
    }

    requireUnder("docs/opencode/", artifactPath)
    requireUnder("docs/opencode/", snapshotDir + "/")

    const fullArtifact = path.join(ctx.directory, artifactPath)
    const fullSnapshotDir = path.join(ctx.directory, snapshotDir)

    const content = await fs.readFile(fullArtifact, "utf-8")
    const sha = createHash("sha256").update(content, "utf-8").digest("hex")
    const snapshotPath = normalizePosix(path.join(snapshotDir, `${sha}.md`))
    const fullSnapshot = path.join(ctx.directory, snapshotPath)

    await fs.mkdir(fullSnapshotDir, { recursive: true })
    await fs.writeFile(fullSnapshot, content, { encoding: "utf-8", flag: "wx" }).catch((err: any) => {
      if (err && err.code === "EEXIST") return
      throw err
    })

    return {
      sha256: sha,
      snapshotPath,
    }
  },
})
