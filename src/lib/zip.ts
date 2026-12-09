import { createWriteStream } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import { ZipFile } from "yazl"
import { UsageError } from "./errors.js"

async function walk(root: string, current: string, files: string[]): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name)
    // 线上校验拒绝隐藏文件；.gitignore / .gitattributes / .DS_Store 等不进发布包。
    if (entry.name.startsWith(".")) continue
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      await walk(root, fullPath, files)
      continue
    }
    if (!entry.isFile()) continue
    files.push(path.relative(root, fullPath).split(path.sep).join("/"))
  }
}

export async function createZipFromDirectory(
  sourceDir: string,
  zipPath: string,
): Promise<{ fileCount: number; size: number }> {
  const info = await stat(sourceDir).catch(() => undefined)
  if (!info?.isDirectory()) {
    throw new UsageError(`Directory not found: ${sourceDir}`)
  }

  const files: string[] = []
  await walk(sourceDir, sourceDir, files)
  if (files.length === 0) {
    throw new UsageError("dist directory is empty.")
  }
  files.sort((a, b) => a.localeCompare(b))

  const zip = new ZipFile()
  const output = createWriteStream(zipPath)
  const done = new Promise<void>((resolve, reject) => {
    output.on("close", resolve)
    output.on("error", reject)
    zip.outputStream.on("error", reject)
  })
  zip.outputStream.pipe(output)
  for (const relative of files) {
    zip.addFile(path.join(sourceDir, relative), relative, { compress: true })
  }
  zip.end()
  await done

  const zipInfo = await stat(zipPath)
  return { fileCount: files.length, size: zipInfo.size }
}
