/**
 * The `mistral-response` LLM adapter.
 *
 * ## What it is
 *
 * A direct-fetch adapter for Mistral's `POST /v1/responses`, in DSH's own
 * `StreamChunk` vocabulary — no pi-ai client, no proxy process, no port. It
 * exists because DSH's pi-ai adapter cannot reach the request body: its
 * provider profile has `headers` but no body field, and it passes pi-ai
 * neither `onPayload` nor `fetch`.
 *
 * ## What it does beyond the protocol
 *
 * - Stamps Vibe attribution metadata on every request (see `metadata.js`).
 * - Sends the complete request shape the official CLI sends: `instructions`,
 *   `input`, `tools` with `parallel_tool_calls`, sampling parameters, and a
 *   reasoning effort — the Responses endpoint accepts all of them.
 * - Resolves DSH durable image attachments through `ctx.attachments` with
 *   per-image pixel/byte compression and durable multi-image offload
 *   (`IMAGE_OFFLOAD_REQUIRED` → `dsh-compaction-image-offload`).
 * - Reports disjoint token counts, including cache reads, cache writes and
 *   reasoning tokens, so DSH's meter matches the invoice.
 * - Discovers models from `GET /v1/models` and keeps the preset.
 * - Retries rate limits and server errors with the provider's `retry-after`.
 */

import {
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  attributionHeaders,
  contentHasImage,
  offloadedImageText,
  projectOffloadedImages,
  requestImageDimensions,
  requiredImageOffload,
} from './dsh.js'
import { buildVibeMetadata, PLATFORM_SNAPSHOT, terminalEmulator } from './metadata.js'
import { resolveImageBudget, toResponsesInput, toResponsesSampling, toResponsesTools } from './wire.js'
import { chunksForEvent, newStreamState } from './stream.js'

/** Display labels for the effort ids the endpoint accepts. */
const EFFORT_LABELS = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/**
 * Effort ids each model accepts, measured against this endpoint.
 *
 * An unlisted model gets the conservative `low`/`high` pair, which both the
 * deepseek and the mistral families accept.
 */
const REASONING_BY_MODEL = {
  'deepseek-v4-1-flash-1017': ['none', 'low', 'high', 'xhigh', 'max'],
  'mistral-large-4': ['low', 'medium', 'high'],
  'mistral-medium-3.5': ['low', 'medium', 'high'],
  'devstral-latest': ['low', 'high'],
}

/** Model facts the Responses route assumes when configuration is silent. */
const DEFAULT_CONTEXT = 1_000_000
const DEFAULT_MAX_TOKENS = 128_000

/** Top-level body keys owned by the adapter protocol; `extraBody` cannot clobber them. */
export const PROTECTED_BODY_KEYS = Object.freeze(new Set([
  'model',
  'input',
  'stream',
  'instructions',
  'tools',
  '__proto__',
  'constructor',
  'prototype',
]))

/** Header names owned by the adapter / DSH attribution; custom `headers` cannot clobber them. */
const PROTECTED_HEADER_NAMES = new Set([
  'authorization',
  'content-type',
  'accept',
  'user-agent',
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Merge custom global & per-model `extraBody` dicts onto a Responses request body.
 *
 * - Precedence: `modelExtra` > `globalExtra` > adapter defaults.
 * - Protected protocol keys (`model`, `input`, `stream`, `instructions`, `tools`) are never overwritten.
 * - `metadata` and `reasoning` shallow-merge so Vibe attribution keys and `reasoning.effort` stay intact.
 */
export function mergeExtraBody(body, globalExtra, modelExtra) {
  for (const layer of [globalExtra, modelExtra]) {
    if (!isPlainObject(layer)) continue
    for (const [key, value] of Object.entries(layer)) {
      if (PROTECTED_BODY_KEYS.has(key) || value === undefined) continue
      if (key === 'metadata' && isPlainObject(value)) {
        body.metadata = { ...(isPlainObject(body.metadata) ? body.metadata : {}), ...value }
        continue
      }
      if (key === 'reasoning' && isPlainObject(value) && isPlainObject(body.reasoning)) {
        body.reasoning = { ...body.reasoning, ...value }
        continue
      }
      body[key] = value
    }
  }
  return body
}

/**
 * Assemble HTTP headers for one request: custom user headers first, then
 * protocol-owned headers and DSH attribution headers so core headers stay intact.
 */
export function buildRequestHeaders(apiKey, configuredHeaders) {
  const out = {}
  if (isPlainObject(configuredHeaders)) {
    for (const [rawKey, rawValue] of Object.entries(configuredHeaders)) {
      const key = String(rawKey).trim()
      if (key.length === 0 || PROTECTED_HEADER_NAMES.has(key.toLowerCase())) continue
      if (typeof rawValue !== 'string') continue
      try {
        new Headers([[key, rawValue]])
      } catch (error) {
        throw new LlmError(
          `mistral-response: invalid custom header "${key}" — must be a valid HTTP header name and ByteString value`,
          'INVALID_REQUEST',
          { cause: error },
        )
      }
      out[key] = rawValue
    }
  }
  return {
    ...out,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${apiKey}`,
    ...attributionHeaders(),
  }
}

/** Map an HTTP status and body onto a DSH failure code. */
export function failureCode(status, detail = '') {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402) return 'QUOTA'
  if (status === 429) return 'RATE_LIMIT'
  // Check context-window errors BEFORE generic 400/413/422 so DSH compaction triggers.
  if (/context.{0,20}(length|window)/iu.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 400 || status === 413 || status === 422) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/** Read a usable message out of a provider error body without trusting its shape. */
function detailOf(raw) {
  if (typeof raw !== 'object' || raw === null) return ''
  const error = raw.error ?? raw
  const message = typeof error?.message === 'string' ? error.message : ''
  const type = typeof error?.type === 'string' ? error.type : ''
  const code = typeof error?.code === 'string' ? error.code : ''
  const entries = Array.isArray(raw.detail) ? raw.detail.map((item) => item?.msg).filter(Boolean).join('; ') : ''
  return [type, code, message, entries].filter(Boolean).join(' ')
}

/** Parse `retry-after` into milliseconds. */
function retryAfterMs(headers) {
  const raw = headers?.get('retry-after')
  if (raw == null) return undefined
  if (/^\d+(?:\.\d+)?$/u.test(raw)) return Number(raw) * 1000
  const at = Date.parse(raw)
  const delta = Number.isNaN(at) ? NaN : at - Date.now()
  return Number.isFinite(delta) && delta > 0 ? delta : undefined
}

/** Abort-aware delay for retry backoff. */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new LlmError('mistral-response: request aborted by caller', 'ABORTED', { cause: signal.reason }))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new LlmError('mistral-response: request aborted by caller', 'ABORTED', { cause: signal.reason }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Extract the `data:` payload from one raw SSE frame (LF or CRLF). */
function extractSseData(frame) {
  return frame
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
}

/** Split complete SSE frames (delimited by `\n\n` or `\r\n\r\n`) from a buffer. */
function drainSseFrames(buffer) {
  const frames = []
  const re = /\r?\n\r?\n/gu
  let lastIndex = 0
  let match
  while ((match = re.exec(buffer)) !== null) {
    frames.push(buffer.slice(lastIndex, match.index))
    lastIndex = match.index + match[0].length
  }
  return { frames, rest: buffer.slice(lastIndex) }
}

/** Estimate raw byte length for a direct `data:image/...;base64,...` test attachment. */
function directAttachmentBytes(attachment) {
  const dataUrl = attachment?.dataUrl
  if (typeof dataUrl !== 'string') return 0
  const comma = dataUrl.indexOf(',')
  if (comma === -1) return 0
  const b64 = dataUrl.slice(comma + 1)
  return Math.floor((b64.length * 3) / 4)
}

/**
 * Build the model descriptor DSH's registry accepts.
 *
 * `normalizeModelInfo` rejects the whole provider when any field is off, so the
 * field names and numeric domains here are contract, not preference:
 * `context.contextWindow` must be a positive integer, and modalities live in
 * `inputModalities` rather than `input`.
 */
function modelInfo(provider, id, configured, hint) {
  const contextWindow = Number.isInteger(configured?.contextWindow) && configured.contextWindow > 0
    ? configured.contextWindow
    : (Number.isInteger(hint?.contextWindow) && hint.contextWindow > 0 ? hint.contextWindow : DEFAULT_CONTEXT)
  const maxTokens = Number.isInteger(configured?.maxTokens) && configured.maxTokens > 0
    ? configured.maxTokens
    : (Number.isInteger(hint?.maxTokens) && hint.maxTokens > 0 ? hint.maxTokens : DEFAULT_MAX_TOKENS)
  const inputModalities = Array.isArray(configured?.input) && configured.input.length > 0
    ? configured.input
    : (Array.isArray(hint?.input) && hint.input.length > 0 ? hint.input : ['text'])
  return {
    provider,
    id,
    name: (typeof configured?.name === 'string' && configured.name.length > 0 ? configured.name : undefined)
      ?? hint?.name
      ?? id,
    inputModalities,
    context: { contextWindow },
    defaultMaxTokens: maxTokens,
  }
}

/**
 * The adapter.
 *
 * Every method but `stream` inherits a sane default from `LlmAdapter`; the
 * overrides exist because the route knows facts the base class cannot.
 */
export class MistralResponseAdapter extends LlmAdapter {
  /**
   * @param options - lazy reads of live plugin state.
   * @param options.readConfig - returns the current plain Config.
   * @param options.resolveApiKey - returns the route's API key or throws.
   * @param options.models - returns the configured model list.
   * @param options.discoverModels - returns live descriptors when that list is
   *   empty; resolves to [] when the endpoint cannot be asked.
   * @param options.resolveAttachments - returns DSH's `AttachmentStore` when mounted.
   * @param options.resolveImageAccess - bridges one `ImageAttachmentRef` into tool-world read path.
   * @param options.modelHints - built-in model metadata fallback keyed by model id.
   * @param options.log - structured logger (optional).
   */
  constructor({ readConfig, resolveApiKey, models, discoverModels, resolveAttachments, resolveImageAccess, modelHints, log }) {
    super()
    this.readConfig = readConfig
    this.resolveApiKey = resolveApiKey
    this.readModels = models
    this.discoverModels = discoverModels ?? (async () => [])
    this.resolveAttachments = resolveAttachments
    this.resolveImageAccess = resolveImageAccess
    this.modelHints = modelHints ?? {}
    this.log = log
  }

  /** Route display metadata. */
  providerInfo(provider) {
    return { id: provider, name: 'Mistral (Responses)' }
  }

  /** Models this route offers: the configured list, then anything discovered. */
  async listModels(provider) {
    const configured = this.readModels()
    // An empty configured list means "whatever the account can reach": the
    // route asks the endpoint instead of making someone retype Mistral's
    // catalog into a text file. A configured list always wins, so pinning two
    // models stays possible.
    if (configured.length > 0) return configured.map((entry) => modelInfo(provider, entry.id, entry, this.modelHints[entry.id]))
    const discovered = await this.discoverModels().catch(() => [])
    return discovered.map((entry) => modelInfo(provider, entry.id, entry, this.modelHints[entry.id]))
  }

  /**
   * One model's resolved facts.
   *
   * An unknown id still resolves rather than throwing: the Models page asks
   * about ids the user just typed, and a refusal there would read as a broken
   * provider instead of an unverified model.
   */
  async resolveModel(provider, model) {
    const configured = this.readModels().find((entry) => entry.id === model)
    return {
      ...modelInfo(provider, model, configured, this.modelHints[model]),
      reasoning: this.reasoningInfo(model),
    }
  }

  /**
   * Selectable reasoning efforts for one model, least to greatest.
   *
   * The ladder is per model, not per route: the endpoint advertises a global
   * vocabulary of none/minimal/low/medium/high/xhigh/max and then rejects the
   * values a given model does not implement.
   */
  reasoningInfo(model) {
    const configured = this.configuredEfforts(model)
    const ids = configured === undefined ? (REASONING_BY_MODEL[model] ?? ['low', 'high']) : Object.keys(configured)
    if (ids.length === 0) ids.push('low', 'high')
    return {
      efforts: ids.map((id) => ({ id, name: EFFORT_LABELS[id] ?? id })),
      defaultEffort: ids.includes('medium') ? 'medium' : ids.includes('low') ? 'low' : ids[0],
    }
  }

  /**
   * The level → API-value dict configured for one model, or undefined.
   * @param model - exact model id.
   */
  configuredEfforts(model) {
    const row = this.readModels().find((entry) => entry.id === model)
    const dict = row?.reasoningEfforts
    if (dict === null || typeof dict !== 'object' || Array.isArray(dict)) return undefined
    const keys = Object.keys(dict)
    return keys.length === 0 ? undefined : dict
  }

  /**
   * Optional per-model `extraBody` dict configured for one model, or undefined.
   * @param model - exact model id.
   */
  configuredExtraBody(model) {
    const row = this.readModels().find((entry) => entry.id === model)
    const dict = row?.extraBody
    if (!isPlainObject(dict) || Object.keys(dict).length === 0) return undefined
    return dict
  }

  /**
   * Prepare durable DSH image attachments and enforce the route's image budget.
   *
   * Single images are resized/re-encoded via `attachments.readImageRequest()`
   * under `requestImagePixelBudget` and `requestImageMaxBytes`. When retained
   * images exceed `maxRequestImages` (default 18 → triggers on the 19th image,
   * offloading 10 oldest at a time) or `maxRequestImageBytes`, throws
   * `IMAGE_OFFLOAD_REQUIRED` so `@deepseek-ai/dsh-compaction-image-offload`
   * persists an `image/offload` event and retries transparently.
   */
  async prepareImages(options, config, signal) {
    const messages = options.messages ?? []
    const hasAnyImage = messages.some((message) => contentHasImage(message?.content ?? []))
    if (!hasAnyImage) return { messages, requestImages: undefined, resolveImageAccess: undefined }

    for (const message of messages) {
      if (message?.role !== 'user' && message?.role !== 'tool' && contentHasImage(message?.content ?? [])) {
        throw new LlmError(
          `mistral-response cannot represent an image in an in-history ${message?.role} message`,
          'UNSUPPORTED_CONTENT',
        )
      }
    }

    const attachments = this.resolveAttachments?.()
    const resolveImageAccess = (ref) => (attachments !== undefined ? this.resolveImageAccess?.(attachments, ref) : undefined)
    const projected = projectOffloadedImages(messages, (ref) => offloadedImageText(ref, resolveImageAccess(ref)))

    // Collect retained (non-offloaded) image blocks.
    const durableRefs = new Map()
    let hasRetainedImage = false
    for (const message of projected) {
      for (const block of message?.content ?? []) {
        if (block?.type !== 'image' || block.offloaded === true) continue
        hasRetainedImage = true
        if (block.attachment?.attachmentId !== undefined) {
          durableRefs.set(block.attachment.attachmentId, block.attachment)
        }
      }
    }

    if (!hasRetainedImage) {
      return { messages: projected, requestImages: undefined, resolveImageAccess }
    }

    const resolvedModel = await this.resolveModel(options.provider ?? 'mistral-response', options.model)
    if (!resolvedModel.inputModalities.includes('image')) {
      throw new LlmError(
        `mistral-response model "${options.model}" does not support image input`,
        'UNSUPPORTED_CONTENT',
      )
    }

    const budget = resolveImageBudget(config)
    const versions = new Map()
    if (durableRefs.size > 0) {
      if (attachments === undefined) {
        throw new LlmError(
          'mistral-response image input requires the durable attachment service',
          'UNSUPPORTED_CONTENT',
        )
      }
      const ordered = [...durableRefs.values()]
      const prepared = await Promise.all(ordered.map((ref) => {
        const dims = requestImageDimensions(ref.width, ref.height, budget.requestImagePixelBudget)
        return attachments.readImageRequest(ref, requestImageTarget(dims, budget.requestImageMaxBytes), signal)
      }))
      for (let index = 0; index < ordered.length; index += 1) {
        versions.set(ordered[index].attachmentId, prepared[index])
      }
    }

    const offloadImages = requiredImageOffload(
      messages,
      {
        representation: 'base64',
        maxBytes: budget.maxRequestImageBytes,
        maxImages: budget.maxRequestImages,
        countQuantum: budget.imageOffloadCountQuantum,
      },
      (block) => {
        const id = block.attachment?.attachmentId
        if (id !== undefined && versions.has(id)) return versions.get(id).bytes
        return directAttachmentBytes(block.attachment)
      },
    )

    if (offloadImages > 0) {
      throw new LlmError(
        `mistral-response request images exceed the route image budget; ${offloadImages} more oldest occurrence(s) must be offloaded.`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages },
      )
    }

    return { messages: projected, requestImages: versions, resolveImageAccess }
  }

  /**
   * Build the request body.
   *
   * Exposed separately from `stream` so it can be asserted without a network
   * call — the metadata stamp is the one thing that must never silently fail.
   */
  buildBody(options, config, prepared = {}) {
    const { instructions, input } = toResponsesInput(prepared.messages ?? options.messages, {
      replayReasoning: options.replayReasoning === true,
      requestImages: prepared.requestImages,
      resolveImageAccess: prepared.resolveImageAccess,
    })
    const tools = toResponsesTools(options.tools)
    const body = {
      model: options.model,
      input,
      // Without this the endpoint answers with one JSON document instead of an
      // event stream, and every delta parser below sees nothing.
      stream: true,
      ...instructions === undefined ? {} : { instructions },
      ...toResponsesSampling(options, { supportsMaxOutputTokens: true }),
      ...tools === undefined ? {} : { tools, parallel_tool_calls: true },
    }

    const effort = options.reasoningEffort
    if (effort !== undefined) {
      // `off` is DSH's spelling of "do not reason"; the wire value is `none`.
      // An explicit `none` is dropped entirely so a model without reasoning
      // support never sees the field.
      // The ladder maps a level onto the value the endpoint receives, so a
      // configured `{ high: xhigh }` sends `xhigh` when `high` is picked.
      const configured = this.configuredEfforts(options.model)
      const mapped = configured !== undefined && Object.hasOwn(configured, effort) ? configured[effort] : effort
      const wire = effort === 'off' ? 'none' : mapped
      if (wire !== 'none' && wire !== null && wire !== undefined) body.reasoning = { effort: String(wire) }
    }

    if (config.stampMetadata !== false) {
      const terminal = config.terminalEmulator === 'auto' || config.terminalEmulator === undefined
        ? terminalEmulator()
        : config.terminalEmulator
      body.metadata = buildVibeMetadata({
        sessionId: options.sessionId,
        purpose: options.purpose,
        iteration: options.iteration,
        userPlan: config.userPlan,
        agentVersion: config.agentVersion,
        terminalEmulatorOverride: terminal,
        env: process.env,
        version: config.agentVersion,
      })
      if (config.callTypePolicy === 'main_call' || config.callTypePolicy === 'secondary_call') {
        body.metadata.call_type = config.callTypePolicy
      }
    }

    mergeExtraBody(body, config.extraBody, this.configuredExtraBody(options.model))

    return body
  }

  /**
   * Stream one model call.
   *
   * @param options - the fully assembled DSH request.
   * @yields DSH `StreamChunk`s.
   */
  async *stream(options) {
    if (options.signal?.aborted) {
      throw new LlmError('mistral-response: request aborted by caller', 'ABORTED', { cause: options.signal.reason })
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const config = this.readConfig()
      const prepared = await this.prepareImages(options, config, controller.signal)
      const body = this.buildBody(options, config, prepared)
      const apiKey = await this.resolveApiKey()
      const url = `${String(config.baseURL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')}/responses`

      const headers = buildRequestHeaders(apiKey, config.headers)

      const response = await this.fetchWithRetry(url, body, headers, config, controller.signal)

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        let parsed
        try { parsed = JSON.parse(text) } catch (_notJson) { parsed = undefined }
        const detail = detailOf(parsed) || text.slice(0, 400)
        throw new LlmError(
          `mistral-response: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ''}`,
          failureCode(response.status, detail),
          {
            status: response.status,
            ...retryAfterMs(response.headers) === undefined ? {} : { providerRetryAfterMs: retryAfterMs(response.headers) },
          },
        )
      }

      const state = newStreamState()
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      const processFrame = (frame) => {
        const data = extractSseData(frame)
        if (data.length === 0 || data === '[DONE]') return []
        let event
        try {
          event = JSON.parse(data)
        } catch (_malformed) {
          throw new LlmError('mistral-response: SSE frame is not JSON', 'MALFORMED_RESPONSE')
        }
        return chunksForEvent(event, state)
      }

      try {
        while (true) {
          let step
          try {
            step = await reader.read()
          } catch (error) {
            if (controller.signal.aborted || options.signal?.aborted) {
              throw new LlmError('mistral-response: request aborted by caller', 'ABORTED', { cause: error })
            }
            throw error
          }
          const { done, value } = step
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const drained = drainSseFrames(buffer)
          buffer = drained.rest
          for (const frame of drained.frames) {
            for (const chunk of processFrame(frame)) yield chunk
            if (state.failure !== undefined) throw state.failure
            if (state.terminal !== undefined) {
              yield { type: 'finish', reason: state.terminal.reason }
              return
            }
          }
        }

        // Flush any remaining UTF-8 bytes and trailing frame without final blank line.
        buffer += decoder.decode()
        if (buffer.trim().length > 0) {
          for (const chunk of processFrame(buffer)) yield chunk
          if (state.failure !== undefined) throw state.failure
          if (state.terminal !== undefined) {
            yield { type: 'finish', reason: state.terminal.reason }
            return
          }
        }
      } finally {
        try { await reader.cancel() } catch (_cancelled) { /* stream already closed */ }
      }

      if (state.failure !== undefined) throw state.failure
      // A stream that ends without `response.completed` still has to terminate the
      // turn, or DSH waits on a chunk that never arrives.
      yield { type: 'finish', reason: { kind: state.sawToolCall ? 'tool-calls' : 'stop' } }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** One request, retried on 429/5xx and network faults. */
  async fetchWithRetry(url, body, headers, config, signal) {
    const maxRetries = Number(config.maxRetries ?? 2)
    const timeoutMs = Number(config.timeoutMs ?? 600000)
    let attempt = 0
    let lastError
    while (attempt <= maxRetries) {
      const timer = AbortSignal.timeout(timeoutMs)
      const merged = AbortSignal.any([signal, timer])
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: merged,
        })
        if (response.status === 429 || response.status >= 500) {
          if (attempt === maxRetries) return response
          const delay = retryAfterMs(response.headers) ?? Math.min(1000 * 2 ** attempt, 30_000)
          await response.body?.cancel().catch(() => {})
          this.log?.('warn', `mistral-response: ${response.status}, retrying in ${delay}ms`)
          await sleepWithSignal(delay, signal)
          attempt += 1
          continue
        }
        return response
      } catch (error) {
        lastError = error
        if (error instanceof LlmError && error.code === 'ABORTED') throw error
        if (signal.aborted) throw new LlmError('mistral-response: request aborted by caller', 'ABORTED', { cause: error })
        if (timestampTimeout(timer)) {
          throw new LlmError(`mistral-response: request timed out after ${timeoutMs}ms`, 'TIMEOUT', { cause: error })
        }
        if (attempt === maxRetries) break
        const delay = Math.min(1000 * 2 ** attempt, 30_000)
        this.log?.('warn', `mistral-response: transport error (${String(error?.message ?? error)}), retrying in ${delay}ms`)
        await sleepWithSignal(delay, signal)
        attempt += 1
      }
    }
    throw new LlmError(
      `mistral-response: request failed after ${maxRetries + 1} attempts — ${String(lastError?.message ?? lastError)}`,
      'SERVER',
      { cause: lastError },
    )
  }
}

/**
 * Build the target object `AttachmentStore.readImageRequest()` expects.
 *
 * DSH 0.3.0 split the old single `maxBytes` field into a hard cap
 * (`maxImageBytes`) and a preferred target (`imageTargetBytes`), and validates
 * all four fields as positive integers. Omitting the second one used to fail
 * with "Image request maxImageBytes must be a positive integer" because the
 * whole target never validated. Both values stay equal here: the route has one
 * byte budget, and the encoder should aim at the cap it will be measured
 * against.
 *
 * @param {{ width: number, height: number }} dims - resolved pixel dimensions.
 * @param {number} requestImageMaxBytes - per-image encoded-byte budget.
 * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }}
 */
function requestImageTarget(dims, requestImageMaxBytes) {
  const bytes = Math.max(1, Math.floor(requestImageMaxBytes))
  return {
    width: dims.width,
    height: dims.height,
    maxImageBytes: bytes,
    imageTargetBytes: bytes,
  }
}

/** Whether an AbortSignal fired because its own timeout elapsed. */
function timestampTimeout(signal) {
  return signal.aborted === true && signal.reason?.name === 'TimeoutError'
}

export { PLATFORM_SNAPSHOT }
