/**
 * Bindings to `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-attachment`.
 *
 * The wire modules must stay importable outside the DSH host — that is how the
 * protocol layer is tested without booting the app. This module is the single
 * place that reaches for the host packages, and it degrades to shaped
 * stand-ins when those packages are absent.
 *
 * Inside DSH the real classes win: `LlmError` carries the `failure` payload
 * that `normalizeLlmFailure()` and `dsh-compaction-image-offload` read, and
 * `attributionHeaders()` supplies the user-agent DSH requires on every
 * provider request. Resolution tries, in order:
 *
 *  1. a plain specifier import, which DSH's loader resolves through the
 *     profile's declared peer dependencies;
 *  2. candidate `node_modules` directories (ancestors, `DSH_HOME`,
 *     `DSH_PROFILE_DIR`, and `~/.dsh/profiles/*`).
 */

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const LLM_PACKAGE = '@deepseek-ai/dsh-llm'
const ATTACHMENT_PACKAGE = '@deepseek-ai/dsh-attachment'

/** Directories that may contain host `@deepseek-ai/*` packages. */
function candidateDirs() {
  const dirs = []
  const seeds = [dirname(fileURLToPath(import.meta.url))]
  if (typeof process.argv[1] === 'string' && process.argv[1].length > 0) {
    seeds.push(dirname(process.argv[1]))
  }
  if (typeof process.execPath === 'string' && process.execPath.length > 0) {
    seeds.push(dirname(process.execPath))
  }
  for (const seed of seeds) {
    let current = seed
    for (let depth = 0; depth < 12; depth += 1) {
      for (const candidate of [join(current, 'node_modules'), join(current, 'app', 'dsh', 'node_modules')]) {
        if (existsSync(candidate)) dirs.push(candidate)
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  const home = process.env.DSH_HOME
  const homeDir = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  try {
    const profiles = join(homeDir, 'profiles')
    for (const profile of readdirSync(profiles)) dirs.push(join(profiles, profile, 'node_modules'))
  } catch (_noProfiles) {
    // Not the standard layout.
  }

  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.length > 0) {
    dirs.push(join(process.env.DSH_PROFILE_DIR, 'node_modules'))
  }

  // Packaged DeepSeek Harness desktop/CLI runtime locations.
  const packaged = process.platform === 'darwin'
    ? [
        '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules',
        join(homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'app', 'dsh', 'node_modules'),
      ]
    : process.platform === 'win32'
      ? [
          join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules'),
        ]
      : [
          '/opt/DeepSeek Harness/resources/app/dsh/node_modules',
          '/usr/lib/deepseek-harness/resources/app/dsh/node_modules',
        ]
  for (const candidate of packaged) {
    if (existsSync(candidate)) dirs.push(candidate)
  }

  return [...new Set(dirs)]
}

/** Load one host package, or undefined when this process runs outside DSH. */
async function loadPackage(specifier) {
  try {
    return await import(specifier)
  } catch (_unresolvedSpecifier) {
    // Fall through to explicit paths.
  }
  for (const dir of candidateDirs()) {
    const entry = join(dir, specifier, 'lib', 'index.js')
    if (!existsSync(entry)) continue
    try {
      return await import(pathToFileURL(entry).href)
    } catch (_unloadable) {
      // Try the next candidate.
    }
  }
  return undefined
}

const host = await loadPackage(LLM_PACKAGE)
const attachmentHost = await loadPackage(ATTACHMENT_PACKAGE)

/** Base class the registry duck-types against; a plain class is enough outside DSH. */
export const LlmAdapter = host?.LlmAdapter ?? class {
  providerInfo(provider) { return { id: provider, name: provider } }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }
  async listModels() { return [] }
  async resolveModel(provider, model) { return { id: model, name: model, provider } }
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }
}

/** Error carrying the `code` and serializable `failure` payload the runtime reads. */
export const LlmError = host?.LlmError ?? class extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'LlmError'
    this.code = code
    if (options?.status !== undefined) this.status = options.status
    if (options?.cause !== undefined) this.cause = options.cause
    this.failure = Object.freeze({
      message,
      code,
      ...options?.status === undefined ? {} : { status: options.status },
      ...options?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: options.providerRetryAfterMs },
      ...options?.requestId === undefined ? {} : { requestId: options.requestId },
      ...options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages },
    })
  }
}

/** Provider-request attribution headers. Outside DSH, a plain agent string. */
export const attributionHeaders = host?.attributionHeaders
  ?? (() => ({ 'user-agent': `dsh-mistral-response/0.2.0 node/${process.versions.node}` }))

/** Stable failure code handled by `@deepseek-ai/dsh-compaction-image-offload`. */
export const IMAGE_OFFLOAD_REQUIRED_CODE = host?.IMAGE_OFFLOAD_REQUIRED_CODE ?? 'IMAGE_OFFLOAD_REQUIRED'

/** True when typed model content contains an image block. */
export const contentHasImage = host?.contentHasImage
  ?? ((content) => Array.isArray(content) && content.some((block) => block?.type === 'image'))

function fallbackImageIdentity(ref) {
  if (!ref) return 'unknown-image'
  return ref.name === undefined
    ? String(ref.attachmentId ?? 'unknown-image')
    : `${JSON.stringify(ref.name)} (${ref.attachmentId})`
}

function fallbackExtension(mediaType) {
  if (mediaType === 'image/png') return '.png'
  if (mediaType === 'image/jpeg') return '.jpg'
  if (mediaType === 'image/webp') return '.webp'
  if (mediaType === 'image/gif') return '.gif'
  return '.img'
}

function fallbackNormalizedAccessText(ref, access) {
  return ` Normalized copy (read-only; may be resized or re-encoded): ${JSON.stringify(access.readonlyPath)} (${ref.width}x${ref.height}px, ${ref.mediaType}).`
    + ' Source dimensions, format, and byte size may differ.'
    + ` Copy to a writable path ending in ${fallbackExtension(ref.mediaType)} before editing.`
}

/** Stable model-facing handle for one exact request image. */
export const requestImageHandleText = host?.requestImageHandleText
  ?? ((ref, version, access) => {
    const preview = `Image ${fallbackImageIdentity(ref)}; request preview ${version.width}x${version.height}px.`
    return access === undefined
      ? `${preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ.`
      : preview + fallbackNormalizedAccessText(ref, access)
  })

/** Stable per-image placeholder for a request-limit omission. */
export const offloadedImageText = host?.offloadedImageText
  ?? ((ref, access) => {
    const identity = `image omitted to fit request image limits; ${fallbackImageIdentity(ref)}.`
    if (access === undefined) {
      return `[${identity} No local normalized image path is available; ask the user to attach it again if needed.]`
    }
    return `[${identity}${fallbackNormalizedAccessText(ref, access)}]`
  })

/** Project offloaded image blocks in messages into deterministic placeholder text. */
export const projectOffloadedImages = host?.projectOffloadedImages
  ?? ((messages, placeholder) => (messages ?? []).map((message) => {
    const blocks = message?.content ?? []
    let next
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]
      if (block?.type === 'image' && block.offloaded === true) {
        next ??= blocks.slice(0, index)
        next.push({ type: 'text', text: placeholder(block.attachment) })
        continue
      }
      next?.push(block)
    }
    return next === undefined ? message : { ...message, content: next }
  }))

/** Number of oldest retained image occurrences to offload so a request fits its budget. */
export const requiredImageOffload = host?.requiredImageOffload
  ?? ((messages, budget, versionBytes) => {
    const lengths = []
    for (const message of messages ?? []) {
      for (const block of message?.content ?? []) {
        if (block?.type !== 'image' || block.offloaded === true) continue
        const bytes = versionBytes(block)
        lengths.push(budget.representation === 'base64' ? Math.ceil(bytes / 3) * 4 : bytes)
      }
    }
    const total = lengths.reduce((sum, bytes) => sum + bytes, 0)
    const excessCount = budget.maxImages === undefined ? 0 : Math.max(0, lengths.length - budget.maxImages)
    const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes)
    if (excessCount === 0 && excessBytes === 0) return 0
    const countQuantum = budget.countQuantum ?? 1
    const byteQuantum = budget.byteQuantum ?? 1
    const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum
    const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum
    let count = 0
    let removedBytes = 0
    for (const imageBytes of lengths) {
      const byteTargetMet = removeBytes === 0
        || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes)
      if (count >= removeCount && byteTargetMet) break
      removedBytes += imageBytes
      count += 1
    }
    return count
  })

/** Bridge one attachment provider's host path into the tool execution world. */
export const resolveImageAttachmentAccess = host?.resolveImageAttachmentAccess
  ?? ((attachments, mapHostPath, ref) => {
    const hostPath = attachments?.imageHostPath?.(ref)
    if (hostPath === undefined) return undefined
    const readonlyPath = mapHostPath?.(hostPath)
    return readonlyPath === undefined ? undefined : { readonlyPath }
  })

/** Aspect-preserving integer dimensions within a hard total-pixel budget. */
export const requestImageDimensions = attachmentHost?.requestImageDimensions
  ?? ((width, height, maxPixels) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { width: 1, height: 1 }
    }
    const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
    if (scale === 1) return { width, height }
    if (width >= height) {
      let projectedWidth = Math.max(1, Math.floor(width * scale))
      let projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
      while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
        projectedWidth -= 1
        projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
      }
      return { width: projectedWidth, height: projectedHeight }
    }
    let projectedHeight = Math.max(1, Math.floor(height * scale))
    let projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
    while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
      projectedHeight -= 1
      projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
    }
    return { width: projectedWidth, height: projectedHeight }
  })

/** Whether the host bindings were found (false means the stand-ins are live). */
export const hasHostBindings = host !== undefined

/** Re-exported for tests that want the host's own vocabulary. */
export const hostExports = host
