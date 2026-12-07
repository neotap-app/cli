import { randomUUID } from "node:crypto"
import { open, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Command } from "commander"
import { apiClient, createContext, type CliContext } from "../lib/context.js"
import type { CommonOptions } from "../lib/env.js"
import { CliError, UsageError } from "../lib/errors.js"
import type { ApiClient } from "../lib/http.js"
import { printJson } from "../lib/output.js"
import { createZipFromDirectory } from "../lib/zip.js"
import { addCommonOptions } from "./options.js"

const MAX_ZIP_SIZE = 32 * 1024 * 1024

type StudioAssetKind = "cover" | "icon"

type StudioAssetUpload = {
  fileId: string
  uploadUrl: string | null
  requiredHeaders: Record<string, string>
  expiresAt: string
  deduped?: boolean
}

type PreparePublishResult = {
  publishJobId: string
  projectId: string
  interactiveId: string
  interactiveVersionId: string
  versionName: string | null
  prefill: {
    name: string | null
    description: string | null
    tags: string[]
    coverFileId: number | null
    iconFileId: number | null
  }
  upload: StudioAssetUpload
}

type InteractiveVersionDetail = {
  id: string
  uploadStatus: string
  status?: { status?: number | null } | null
}

type PublishPostResult = {
  post: { id: string }
  contentVersion: { id: string }
}

function resolveDistDir(context: CliContext, optionDir?: string): string {
  if (optionDir) return optionDir
  return context.sandbox
    ? path.join(os.homedir(), "project", "dist")
    : path.join(process.cwd(), "dist")
}

function inferMimeType(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase()
  if (extension === ".png") return "image/png"
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg"
  if (extension === ".webp") return "image/webp"
  throw new UsageError("Supported image formats: png, jpg, jpeg, webp.")
}

async function readAssetInput(options: {
  file?: string
  url?: string
}): Promise<{ fileName: string; mimeType: string; body: Buffer }> {
  if (options.file) {
    const info = await stat(options.file)
    if (!info.isFile()) {
      throw new UsageError(`Not a file: ${options.file}`)
    }
    return {
      fileName: path.basename(options.file),
      mimeType: inferMimeType(options.file),
      body: await readFile(options.file),
    }
  }
  if (options.url) {
    const url = new URL(options.url)
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new UsageError("--url must be http(s).")
    }
    const response = await fetch(url)
    if (!response.ok) {
      throw new CliError(`Failed to download asset: HTTP ${response.status}`, {
        code: "AssetDownloadFailed",
      })
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim()
    const fileName = path.basename(url.pathname) || `asset-${randomUUID()}`
    let mimeType = contentType?.startsWith("image/") ? contentType : undefined
    if (!mimeType) {
      try {
        mimeType = inferMimeType(fileName)
      } catch {
        mimeType = "image/png"
      }
    }
    return {
      fileName,
      mimeType,
      body: Buffer.from(await response.arrayBuffer()),
    }
  }
  throw new UsageError("Provide --file <path> or --url <url>.")
}

async function uploadAsset(
  client: ApiClient,
  kind: StudioAssetKind,
  options: { file?: string; url?: string },
) {
  const asset = await readAssetInput(options)
  const created = await client.post<StudioAssetUpload>(
    `/openapi/studio/project/${kind}/create-upload`,
    {
      body: {
        fileName: asset.fileName,
        fileSize: asset.body.byteLength,
        mimeType: asset.mimeType,
      },
    },
  )
  if (!created.uploadUrl) {
    throw new CliError("Asset upload URL is missing.", { code: "AssetUploadUnavailable" })
  }
  const response = await fetch(created.uploadUrl, {
    method: "PUT",
    headers: created.requiredHeaders,
    body: asset.body,
  })
  if (!response.ok) {
    throw new CliError(
      `Asset upload failed: HTTP ${response.status} ${await response.text()}`,
      { code: "AssetUploadFailed", status: response.status },
    )
  }
  return await client.post<{ fileId: number; url: string | null }>(
    `/openapi/studio/project/${kind}/complete-upload`,
    { body: { fileId: Number(created.fileId) } },
  )
}

async function putZip(
  upload: StudioAssetUpload,
  zipPath: string,
) {
  if (!upload.uploadUrl) {
    throw new CliError("Zip upload URL is missing.", { code: "ZipUploadUnavailable" })
  }
  const handle = await open(zipPath, "r")
  try {
    const body = await handle.readFile()
    const response = await fetch(upload.uploadUrl, {
      method: "PUT",
      headers: upload.requiredHeaders,
      body,
    })
    if (!response.ok) {
      throw new CliError(
        `Zip upload failed: HTTP ${response.status} ${await response.text()}`,
        { code: "ZipUploadFailed", status: response.status },
      )
    }
  } finally {
    await handle.close()
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForInteractiveVersion(
  client: ApiClient,
  versionId: string,
  timeoutMs = 10 * 60 * 1000,
): Promise<InteractiveVersionDetail> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await client.post<{ version: InteractiveVersionDetail }>(
      "/api/interactive/version/get",
      { body: { versionId } },
    )
    const status = result.version.status?.status ?? null
    if (
      result.version.uploadStatus === "upload_failed" ||
      [1001, 1002, 2001, 2002, 2003, 3001, 4001].includes(status ?? 0)
    ) {
      return result.version
    }
    await sleep(3000)
  }
  throw new CliError("Timed out waiting for interactive deployment.", {
    code: "InteractiveDeployTimeout",
  })
}

function buildPostBody(params: {
  projectId: string
  interactiveVersionId: string
  prefill: PreparePublishResult["prefill"]
}) {
  const { prefill } = params
  return {
    type: "interactive",
    interactiveContentId: undefined as string | undefined,
    titleI18n: prefill.name ? { default: prefill.name } : null,
    descriptionI18n: prefill.description
      ? { default: prefill.description }
      : null,
    tags: prefill.tags,
    coverFileId: prefill.coverFileId,
    iconFileId: prefill.iconFileId,
    publishSource: "studio",
    studioProjectId: params.projectId,
    studioProjectVersionId: params.interactiveVersionId,
  }
}

async function failJob(
  client: ApiClient,
  jobId: string | undefined,
  error: unknown,
) {
  if (!jobId) return
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof CliError ? error.code : "Publish.Failed"
  await client
    .post("/openapi/studio/project/publish/fail", {
      body: { jobId, code, message, logTail: message.slice(0, 20000) },
    })
    .catch(() => undefined)
}

async function publishProject(
  client: ApiClient,
  options: { distDir: string; jobId?: string },
) {
  const distDir = path.resolve(options.distDir)
  const indexInfo = await stat(path.join(distDir, "index.html")).catch(() => null)
  if (!indexInfo?.isFile()) {
    throw new CliError("dist/index.html not found. Run npm run build first.", {
      code: "INDEX_HTML_MISSING",
    })
  }

  const zipPath = path.join(os.tmpdir(), `neotap-publish-${randomUUID()}.zip`)
  let jobId = options.jobId
  try {
    const zipped = await createZipFromDirectory(distDir, zipPath)
    if (zipped.size > MAX_ZIP_SIZE) {
      throw new CliError("Interactive zip must be <= 32MB.", {
        code: "ZIP_TOO_LARGE",
      })
    }

    const prepared = await client.post<PreparePublishResult>(
      "/openapi/studio/project/publish/prepare",
      {
        body: {
          ...(jobId ? { jobId } : {}),
          zip: {
            fileName: "publish.zip",
            fileSize: zipped.size,
            mimeType: "application/zip",
          },
        },
      },
    )
    jobId = prepared.publishJobId

    if (prepared.upload.uploadUrl) {
      await putZip(prepared.upload, zipPath)
    }

    await client.post("/api/interactive/version/upload/complete", {
      body: {
        versionId: prepared.interactiveVersionId,
        fileId: Number(prepared.upload.fileId),
      },
    })

    await client.post("/api/interactive/version/publish", {
      body: { versionId: prepared.interactiveVersionId },
    })

    const version = await waitForInteractiveVersion(
      client,
      prepared.interactiveVersionId,
    )
    if (
      version.uploadStatus === "upload_failed" ||
      version.status?.status === 1002
    ) {
      throw new CliError("Interactive deployment failed.", {
        code: "InteractiveDeployFailed",
      })
    }

    const postBody = buildPostBody({
      projectId: prepared.projectId,
      interactiveVersionId: prepared.interactiveVersionId,
      prefill: prepared.prefill,
    })
    postBody.interactiveContentId = prepared.interactiveId
    const published = await client.post<PublishPostResult>(
      "/api/content/post/publish",
      { body: postBody },
    )

    await client.post("/openapi/studio/project/publish/complete", {
      body: {
        jobId,
        postId: published.post.id,
        postContentVersionId: published.contentVersion.id,
        interactiveVersionId: prepared.interactiveVersionId,
      },
    })

    return {
      ok: true,
      postId: published.post.id,
      contentVersionId: published.contentVersion.id,
      interactiveVersionId: prepared.interactiveVersionId,
      versionName: prepared.versionName,
      status: "reviewing",
    }
  } catch (error) {
    await failJob(client, jobId, error)
    throw error
  } finally {
    await rm(zipPath, { force: true }).catch(() => undefined)
  }
}

export function registerStudioProjectCommand(program: Command): void {
  const studio =
    program.commands.find((command) => command.name() === "studio") ??
    program.command("studio").description("Manage Studio projects")
  const project =
    studio.commands.find((command) => command.name() === "project") ??
    studio.command("project").description("Studio project operations")

  addCommonOptions(
    project
      .command("metadata")
      .description("Project metadata operations")
      .command("update")
      .description("Update project prefill metadata (title / description / tags)")
      .option("--name <text>", "project title (max 30)")
      .option("--description <text>", "content description (max 500)")
      .option("--post-description <text>", "alias of --description")
      .option("--tags <tags>", "comma separated tags, max 6"),
  ).action(async (options: CommonOptions & {
    name?: string
    description?: string
    postDescription?: string
    tags?: string
  }, cmd: Command) => {
    const merged = cmd.optsWithGlobals() as typeof options
    const context = await createContext(merged)
    const client = apiClient(context)
    const description = merged.description ?? merged.postDescription
    const tags = merged.tags
      ? merged.tags.split(",").map((tag) => tag.trim()).filter(Boolean)
      : undefined
    if (merged.name === undefined && description === undefined && tags === undefined) {
      throw new UsageError("Provide at least one of --name / --description / --tags.")
    }
    const result = await client.post<{ prefill: unknown }>(
      "/openapi/studio/project/metadata/update",
      {
        body: {
          ...(merged.name !== undefined ? { name: merged.name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(tags !== undefined ? { tags } : {}),
        },
      },
    )
    if (merged.json) {
      printJson(result)
      return
    }
    console.log("Project metadata updated.")
  })

  for (const kind of ["cover", "icon"] as const) {
    addCommonOptions(
      project
        .command(kind)
        .description(`Upload project ${kind}`)
        .command("upload")
        .description(`Upload and set project ${kind}`)
        .option("--file <path>", "local image path")
        .option("--url <url>", "remote image URL"),
    ).action(async (options: CommonOptions & { file?: string; url?: string }, cmd: Command) => {
      const merged = cmd.optsWithGlobals() as typeof options
      const context = await createContext(merged)
      const result = await uploadAsset(apiClient(context), kind, {
        file: merged.file,
        url: merged.url,
      })
      if (merged.json) {
        printJson(result)
        return
      }
      console.log(`Project ${kind} uploaded: ${result.fileId}`)
    })
  }

  addCommonOptions(
    project
      .command("publish")
      .description("Pack dist and publish it through the interactive content pipeline")
      .option("--dist-dir <path>", "dist directory (default: ~/project/dist in sandbox)")
      .option("--job-id <id>", "Studio publish job id"),
  ).action(async (options: CommonOptions & { distDir?: string; jobId?: string }, cmd: Command) => {
    const merged = cmd.optsWithGlobals() as typeof options
    const context = await createContext(merged)
    const result = await publishProject(apiClient(context), {
      distDir: resolveDistDir(context, merged.distDir),
      jobId: merged.jobId ?? process.env.NEOTAP_PUBLISH_JOB_ID,
    })
    printJson(result)
  })
}
