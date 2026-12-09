import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createZipFromDirectory } from "../src/lib/zip.js"

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "neotap-zip-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("createZipFromDirectory", () => {
  it("skips hidden files and hidden directories", async () => {
    const root = await makeTempDir()
    const dist = path.join(root, "dist")
    await mkdir(path.join(dist, "assets"), { recursive: true })
    await mkdir(path.join(dist, ".cache"), { recursive: true })
    await writeFile(path.join(dist, "index.html"), "<html></html>")
    await writeFile(path.join(dist, "assets", "app.js"), "console.log(1)")
    await writeFile(path.join(dist, "assets", ".DS_Store"), "junk")
    await writeFile(path.join(dist, ".gitignore"), "node_modules")
    await writeFile(path.join(dist, ".gitattributes"), "* text=auto")
    await writeFile(path.join(dist, ".cache", "entry.bin"), "cache")

    const result = await createZipFromDirectory(dist, path.join(root, "publish.zip"))

    expect(result.fileCount).toBe(2)
  })
})
