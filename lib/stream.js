/**
 * Responses SSE frames → DSH `StreamChunk`s.
 *
 * Ported from pi-ai's `processResponsesStream`
 * (`api/openai-responses-shared.js:334`), retargeted from pi-ai's
 * `AssistantMessageEventStream` vocabulary onto DSH's `StreamChunk` union so no
 * intermediate event stream is needed.
 *
 * DSH's block index is assigned here, in the order blocks open. The API's
 * `output_index` is only used to correlate deltas with the item that opened
 * them, because a reasoning item and the message that follows it are separate
 * output indices that both become content blocks.
 */

import { LlmError } from './dsh.js'

/** Map a Responses `status`/`incomplete_details.reason` onto a DSH finish reason. */
function finishReasonFor(status, incompleteReason, sawToolCall) {
  if (sawToolCall) return { kind: 'tool-calls' }
  if (status === 'incomplete' || incompleteReason !== undefined) {
    return incompleteReason === 'max_output_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' }
  }
  return { kind: 'stop' }
}

/** Map an in-band SSE error object onto a DSH failure code. */
function streamErrorCode(error) {
  const text = [error?.type, error?.code, error?.message].filter((v) => typeof v === 'string').join(' ')
  if (/context.{0,20}(length|window)/iu.test(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (/rate.?limit/iu.test(text)) return 'RATE_LIMIT'
  if (/quota|insufficient.?balance|payment/iu.test(text)) return 'QUOTA'
  if (/auth|unauthorized|forbidden|invalid.?api.?key/iu.test(text)) return 'AUTH'
  if (/invalid.?request|bad.?request/iu.test(text)) return 'INVALID_REQUEST'
  return 'SERVER'
}

/**
 * Account for one `response.completed` usage object.
 *
 * DSH requires DISJOINT counts: `inputTokens` is uncached input only, with
 * cache reads and writes reported separately. The Responses API folds both into
 * `input_tokens`, so they are subtracted out.
 */
function usageFor(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const details = usage.input_tokens_details ?? {}
  const cached = Number(details.cached_tokens ?? 0) || 0
  const cacheWrite = Number(details.cache_write_tokens ?? 0) || 0
  const total = Number(usage.input_tokens ?? 0) || 0
  const out = Number(usage.output_tokens ?? 0) || 0
  const reasoning = Number(usage.output_tokens_details?.reasoning_tokens ?? 0) || 0
  return {
    inputTokens: Math.max(0, total - cached - cacheWrite),
    outputTokens: out,
    totalTokens: Number(usage.total_tokens ?? 0) || total + out,
    ...cached > 0 ? { cacheReadTokens: cached } : {},
    ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
    ...reasoning > 0 ? { reasoningTokens: reasoning } : {},
  }
}

/**
 * Turn one parsed SSE event into chunks.
 *
 * @param event - the decoded event object.
 * @param state - the stream's mutable block bookkeeping.
 * @returns chunks to emit, plus an optional terminal signal.
 */
export function chunksForEvent(event, state) {
  const type = event?.type
  const out = []

  switch (type) {
    case 'response.output_item.added': {
      const item = event.item ?? {}
      if (item.type === 'reasoning') {
        const index = state.nextIndex++
        const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
        state.byOutput.set(event.output_index, { kind: 'reasoning', index, id, text: '' })
        out.push({ type: 'block-start', index, blockType: 'reasoning' })
      } else if (item.type === 'message') {
        const index = state.nextIndex++
        state.byOutput.set(event.output_index, { kind: 'text', index, text: '' })
        out.push({ type: 'block-start', index, blockType: 'text' })
      } else if (item.type === 'function_call') {
        const index = state.nextIndex++
        const slot = { kind: 'tool-call', index, id: String(item.call_id ?? item.id ?? ''), name: item.name }
        state.byOutput.set(event.output_index, slot)
        state.sawToolCall = true
        out.push({ type: 'block-start', index, blockType: 'tool-call' })
      }
      return out
    }

    case 'response.output_text.delta': {
      const slot = state.byOutput.get(event.output_index)
      if (slot?.kind !== 'text' || typeof event.delta !== 'string' || event.delta.length === 0) return out
      slot.text += event.delta
      out.push({ type: 'text-delta', index: slot.index, text: event.delta })
      return out
    }

    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta': {
      const slot = state.byOutput.get(event.output_index)
      if (slot?.kind !== 'reasoning' || typeof event.delta !== 'string' || event.delta.length === 0) return out
      slot.text += event.delta
      out.push({ type: 'reasoning-delta', index: slot.index, text: event.delta })
      return out
    }

    case 'response.function_call_arguments.delta': {
      const slot = state.byOutput.get(event.output_index)
      if (slot?.kind !== 'tool-call' || typeof event.delta !== 'string' || event.delta.length === 0) return out
      slot.arguments = (slot.arguments ?? '') + event.delta
      out.push({
        type: 'tool-call-delta',
        index: slot.index,
        id: slot.id,
        name: slot.name,
        argumentsDelta: event.delta,
      })
      return out
    }

    case 'response.output_item.done': {
      const item = event.item ?? {}
      const slot = state.byOutput.get(event.output_index)
      if (slot === undefined) return out
      if (slot.kind === 'reasoning') {
        const id = slot.id ?? (typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined)
        out.push({
          type: 'block-end',
          index: slot.index,
          block: {
            type: 'reasoning',
            ...id === undefined ? {} : { id },
            text: slot.text
              || item.summary?.map((part) => part.text ?? '').join('')
              || item.text
              || '',
          },
        })
      } else if (slot.kind === 'text') {
        out.push({
          type: 'block-end',
          index: slot.index,
          block: {
            type: 'text',
            text: slot.text || item.content?.map((part) => part.text ?? '').join('') || '',
          },
        })
      } else {
        out.push({
          type: 'block-end',
          index: slot.index,
          block: {
            type: 'tool-call',
            id: slot.id,
            name: slot.name,
            arguments: slot.arguments || item.arguments || '{}',
          },
        })
      }
      state.byOutput.delete(event.output_index)
      return out
    }

    case 'response.completed':
    case 'response.incomplete': {
      const response = event.response ?? event
      const usage = usageFor(response.usage)
      if (usage !== undefined) out.push({ type: 'usage', usage })
      state.terminal = {
        reason: finishReasonFor(
          response.status ?? (type === 'response.incomplete' ? 'incomplete' : 'completed'),
          response.incomplete_details?.reason,
          state.sawToolCall,
        ),
      }
      return out
    }

    case 'response.failed':
    case 'error': {
      const error = event.response?.error ?? event.error ?? event
      const message = typeof error?.message === 'string' && error.message.length > 0
        ? error.message
        : 'Mistral Responses stream failed'
      state.failure = new LlmError(message, streamErrorCode(error))
      return out
    }

    default:
      return out
  }
}

/** Fresh per-stream bookkeeping. */
export function newStreamState() {
  return {
    nextIndex: 0,
    byOutput: new Map(),
    sawToolCall: false,
    terminal: undefined,
    failure: undefined,
  }
}
