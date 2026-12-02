/**
 * DSH request vocabulary → Mistral `/v1/responses` wire format.
 *
 * The conversion follows the OpenAI Responses shape, which Mistral serves at
 * `POST /v1/responses`. It is the same conversion pi-ai performs in
 * `api/openai-responses-shared.js` (`convertResponsesMessages`,
 * `convertResponsesTools`), narrowed to the blocks DSH actually produces and
 * kept close to upstream so a future re-port stays mechanical.
 *
 * Two deliberate differences from upstream:
 *
 *  - `metadata` rides the body. That is the whole point of this adapter; see
 *    `metadata.js`.
 *  - Reasoning blocks are replayed as `reasoning` input items only when the
 *    caller asks for it and the block carries an `rs_...` id that Mistral
 *    issued.
 */

import { Buffer } from 'node:buffer'
import { offloadedImageText, requestImageHandleText } from './dsh.js'

/** Default image request & offload budgets (offload 10 oldest once >18 images). */
export const DEFAULT_MAX_REQUEST_IMAGES = 18
export const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
export const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024

/** Reasoning item ids Mistral issues; replaying one requires its exact id. */
const REPLAYABLE_REASONING_ID = /^rs_/u

/** URL schemes acceptable for direct `input_image.image_url` values. */
const ALLOWED_IMAGE_URL = /^(?:data:image\/|https?:\/\/)/iu

/** Resolve validated image request & offload budgets from plain config. */
export function resolveImageBudget(config = {}) {
  const positiveInt = (value, fallback) =>
    Number.isSafeInteger(value) && value > 0 ? value : fallback
  const maxRequestImages = positiveInt(config.maxRequestImages, DEFAULT_MAX_REQUEST_IMAGES)
  const rawQuantum = positiveInt(config.imageOffloadCountQuantum, DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM)
  return {
    maxRequestImages,
    imageOffloadCountQuantum: Math.min(rawQuantum, maxRequestImages),
    maxRequestImageBytes: positiveInt(config.maxRequestImageBytes, DEFAULT_MAX_REQUEST_IMAGE_BYTES),
    requestImagePixelBudget: positiveInt(config.requestImagePixelBudget, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET),
    requestImageMaxBytes: positiveInt(config.requestImageMaxBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES),
  }
}

/**
 * One content block → Responses input content parts.
 * @param block - a DSH content block.
 * @param partType - which text part type this role uses (`input_text` for the
 *   prompt side, `output_text` for a replayed assistant turn).
 * @param imageCtx - optional prepared DSH request images and access resolver.
 * @returns zero or more wire parts.
 */
function contentParts(block, partType, imageCtx) {
  switch (block?.type) {
    case 'text':
      return typeof block.text === 'string' && block.text.length > 0
        ? [{ type: partType, text: block.text }]
        : []
    case 'reasoning':
      // Reasoning is replayed as its own item, never inline in content.
      return []
    case 'image': {
      if (block.offloaded === true) {
        const text = block.attachment?.attachmentId !== undefined
          ? offloadedImageText(block.attachment, imageCtx?.resolveImageAccess?.(block.attachment))
          : '[image omitted: attachment offloaded]'
        return [{ type: partType, text }]
      }
      const attachmentId = block.attachment?.attachmentId
      const prepared = attachmentId !== undefined ? imageCtx?.requestImages?.get(attachmentId) : undefined
      if (prepared !== undefined) {
        const handle = requestImageHandleText(
          block.attachment,
          prepared,
          imageCtx?.resolveImageAccess?.(block.attachment),
        )
        const dataUrl = `data:${prepared.mediaType};base64,${Buffer.from(prepared.data).toString('base64')}`
        return [
          { type: partType, text: handle },
          { type: 'input_image', detail: 'auto', image_url: dataUrl },
        ]
      }
      const direct = directImageUrl(block.attachment)
      return direct === undefined ? [] : [{ type: 'input_image', detail: 'auto', image_url: direct }]
    }
    case 'file':
      return [{ type: partType, text: '[file attached]' }]
    default:
      return []
  }
}

/** Resolve a direct `data:image/...` or `http(s)://` URL; never forward raw local paths. */
function directImageUrl(attachment) {
  const url = attachment?.dataUrl ?? attachment?.url
  return typeof url === 'string' && ALLOWED_IMAGE_URL.test(url) ? url : undefined
}

/**
 * Convert the whole request history into Responses `input` items.
 *
 * Ordering rules that matter to the API:
 *  - a `function_call` item must precede its `function_call_output`;
 *  - a replayed reasoning item must precede the assistant message it explains;
 *  - system text goes in `instructions`, not into `input`.
 *
 * @param messages - DSH request messages in conversation order.
 * @param options - replay switches and optional prepared image context.
 * @returns `{ instructions, input }`.
 */
export function toResponsesInput(messages, options = {}) {
  const { replayReasoning = false, requestImages, resolveImageAccess } = options
  const imageCtx = { requestImages, resolveImageAccess }
  const instructions = []
  const input = []

  for (const message of messages ?? []) {
    const role = message?.role
    const blocks = message?.content ?? []

    if (role === 'system' || role === 'developer') {
      // Both are prompt-side instructions; the developer channel carries tool
      // catalogs and updates, which the tools array already declares.
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          instructions.push(block.text)
        }
      }
      continue
    }

    if (role === 'tool') {
      const callId = String(message.toolCallId ?? message.source?.callId ?? '')
      const parts = blocks.flatMap((block) => contentParts(block, 'input_text', imageCtx))
      const hasImage = parts.some((part) => part.type === 'input_image')
      if (!hasImage) {
        const text = parts.map((part) => part.text).join('\n')
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: message.isError === true ? `ERROR: ${text}` : text,
        })
      } else {
        const output = message.isError === true
          ? [{ type: 'input_text', text: 'ERROR:' }, ...parts]
          : parts
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output,
        })
      }
      continue
    }

    if (role === 'assistant') {
      if (replayReasoning) {
        for (const block of blocks) {
          if (block?.type !== 'reasoning') continue
          const id = block.id
          if (typeof id === 'string' && REPLAYABLE_REASONING_ID.test(id)) {
            input.push({ type: 'reasoning', id, summary: [{ type: 'summary_text', text: block.text }] })
          }
        }
      }
      const parts = blocks.flatMap((block) => contentParts(block, 'output_text', imageCtx))
      if (parts.length > 0) {
        input.push({ type: 'message', role: 'assistant', content: parts })
      }
      for (const block of blocks) {
        if (block?.type !== 'tool-call') continue
        input.push({
          type: 'function_call',
          call_id: String(block.id),
          name: block.name,
          arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
        })
      }
      continue
    }

    // user (and the one-shot RequestUserInput shape, which is user-role only)
    const parts = blocks.flatMap((block) => contentParts(block, 'input_text', imageCtx))
    if (parts.length > 0) input.push({ type: 'message', role: 'user', content: parts })
  }

  return {
    instructions: instructions.length === 0 ? undefined : instructions.join('\n\n'),
    input,
  }
}

/**
 * Convert DSH tool schemas into Responses `tools`.
 *
 * `strict` is left off: it makes the API reject any schema that is not a closed
 * object at every level, and DSH tool schemas are ordinary open JSON Schemas.
 *
 * @param tools - DSH tool schemas.
 * @returns the wire tools array, or undefined when there are none.
 */
export function toResponsesTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    ...tool.description === undefined ? {} : { description: tool.description },
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }))
}

/**
 * Sampling parameters the CLI also sends, minus the ones a route may reject.
 * @param options - the DSH call options.
 * @param caps - decided by the caller from model facts.
 */
export function toResponsesSampling(options, caps) {
  const body = {}
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.maxTokens !== undefined && caps.supportsMaxOutputTokens !== false) {
    // The Responses endpoint rejects values below 16 outright.
    body.max_output_tokens = Math.max(16, options.maxTokens)
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  return body
}
