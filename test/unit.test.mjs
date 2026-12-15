/**
 * Offline unit & regression test suite for `dsh-mistral-response`.
 *
 * Runs with zero network calls and zero API keys:
 *   npm test
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'

import { MistralResponseAdapter, buildRequestHeaders, failureCode, mergeExtraBody } from '../lib/adapter.js'
import { IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, requestImageDimensions } from '../lib/dsh.js'
import { attributesToVibe, buildVibeMetadata, callTypeFor } from '../lib/metadata.js'
import { chunksForEvent, newStreamState } from '../lib/stream.js'
import {
  DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_MAX_REQUEST_IMAGES,
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
  resolveImageBudget,
  toResponsesInput,
  toResponsesSampling,
  toResponsesTools,
} from '../lib/wire.js'

const MODEL_HINTS = {
  'deepseek-v4-1-flash-1017': { name: 'DeepSeek v4.1 Flash', input: ['text', 'image'], maxTokens: 256000 },
  'mistral-large-4': { name: 'Mistral Large 4', input: ['text'], maxTokens: 128000 },
}

function makeImageRef(index, { width = 1024, height = 768, bytes = 10_000, mediaType = 'image/png', name } = {}) {
  return {
    attachmentId: `sha256:${String(index).padStart(64, '0')}`,
    mediaType,
    bytes,
    width,
    height,
    ...name ? { name } : {},
  }
}

function makeMockAttachments({ returnedBytes = 12_000 } = {}) {
  const calls = []
  return {
    calls,
    imageHostPath(ref) {
      return `/host/attachments/${ref.attachmentId}.png`
    },
    async readImageRequest(ref, target, signal) {
      calls.push({ ref, target, aborted: Boolean(signal?.aborted) })
      return {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        width: target.width,
        height: target.height,
        bytes: returnedBytes,
        data: Buffer.alloc(Math.min(returnedBytes, 32), 0xab),
      }
    },
  }
}

function sseResponse(chunks, { status = 200, headers = { 'content-type': 'text/event-stream' } } = {}) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const piece of chunks) controller.enqueue(encoder.encode(piece))
      controller.close()
    },
  })
  return new Response(stream, { status, headers })
}

async function withMockFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

// ------------------------------------------------------------ error taxonomy

test('failureCode classifies context window errors before generic 400/413/422', () => {
  assert.equal(failureCode(400, 'maximum context length exceeded'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(failureCode(413, 'prompt exceeds context window'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(failureCode(422, 'Context length limit reached'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(failureCode(400, 'invalid parameter: temperature'), 'INVALID_REQUEST')
  assert.equal(failureCode(401, 'unauthorized'), 'AUTH')
  assert.equal(failureCode(403, 'forbidden'), 'AUTH')
  assert.equal(failureCode(402, 'insufficient balance'), 'QUOTA')
  assert.equal(failureCode(429, 'too many requests'), 'RATE_LIMIT')
  assert.equal(failureCode(503, 'upstream unavailable'), 'SERVER')
})

// --------------------------------------------------------- metadata & hints

test('Vibe metadata always carries load-bearing attribution keys and call_type mapping', () => {
  const meta = buildVibeMetadata({ sessionId: 'sess-1', purpose: 'title', iteration: 0 })
  assert.equal(attributesToVibe(meta), true)
  assert.equal(meta.call_type, 'title_generation')
  assert.equal(meta.call_source, 'vibe_code')
  assert.equal(callTypeFor('classify', 0), 'smart_approve')
  assert.equal(callTypeFor(undefined, 2), 'secondary_call')
  assert.equal(callTypeFor('compaction', 0), 'secondary_call')
  assert.equal(callTypeFor(undefined, 0), 'main_call')
  assert.equal(attributesToVibe({ foo: 'bar' }), false)
})

test('resolveModel falls back to modelHints when models config is empty', async () => {
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
  })
  const resolved = await adapter.resolveModel('mistral-response', 'deepseek-v4-1-flash-1017')
  assert.equal(resolved.name, 'DeepSeek v4.1 Flash')
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.defaultMaxTokens, 256000)
})

// --------------------------------------------------- reasoning rs_ replay

test('stream captures reasoning item id (rs_...) and wire replays it when replayReasoning=true', () => {
  const state = newStreamState()
  const c1 = chunksForEvent({
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'reasoning', id: 'rs_abc123' },
  }, state)
  assert.equal(c1[0].type, 'block-start')
  chunksForEvent({
    type: 'response.reasoning_summary_text.delta',
    output_index: 0,
    delta: 'step one',
  }, state)
  const done = chunksForEvent({
    type: 'response.output_item.done',
    output_index: 0,
    item: { type: 'reasoning', id: 'rs_abc123' },
  }, state)
  assert.equal(done[0].block.type, 'reasoning')
  assert.equal(done[0].block.id, 'rs_abc123')
  assert.equal(done[0].block.text, 'step one')

  const { input } = toResponsesInput([
    {
      role: 'assistant',
      content: [
        done[0].block,
        { type: 'text', text: 'final answer' },
      ],
    },
  ], { replayReasoning: true })

  assert.equal(input.length, 2)
  assert.deepEqual(input[0], {
    type: 'reasoning',
    id: 'rs_abc123',
    summary: [{ type: 'summary_text', text: 'step one' }],
  })
  assert.equal(input[1].role, 'assistant')
})

test('stream falls back to item.arguments when tool-call had no argument deltas and returns LlmError on failure', () => {
  const state = newStreamState()
  chunksForEvent({
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'function_call', call_id: 'call_1', name: 'lookup' },
  }, state)
  const done = chunksForEvent({
    type: 'response.output_item.done',
    output_index: 0,
    item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"hi"}' },
  }, state)
  assert.equal(done[0].block.arguments, '{"q":"hi"}')

  const errState = newStreamState()
  chunksForEvent({
    type: 'response.failed',
    response: { error: { code: 'context_length_exceeded', message: 'context window full' } },
  }, errState)
  assert.ok(errState.failure instanceof LlmError)
  assert.equal(errState.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
})

// -------------------------------------------------- SSE CRLF, tail, & abort

test('stream handles CRLF frames, chunk-split delimiters, and trailing frame without blank line', async () => {
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({ baseURL: 'https://mock.mistral.local/v1', maxRetries: 0 }),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
  })

  const payload = [
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}\r\n\r',
    '\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"hello "}\r\n\r\n',
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"world"}\r\n\r\n',
    'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}\r\n\r\n',
    // Trailing frame with NO ending blank line:
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15,"input_tokens_details":{"cached_tokens":4}}}}',
  ]

  const chunks = await withMockFetch(
    async () => sseResponse(payload),
    async () => {
      const out = []
      for await (const chunk of adapter.stream({
        model: 'deepseek-v4-1-flash-1017',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        out.push(chunk)
      }
      return out
    },
  )

  const blockEnd = chunks.find((c) => c.type === 'block-end')
  const usage = chunks.find((c) => c.type === 'usage')
  const finish = chunks.find((c) => c.type === 'finish')
  assert.equal(blockEnd.block.text, 'hello world')
  assert.equal(usage.usage.inputTokens, 6)
  assert.equal(usage.usage.cacheReadTokens, 4)
  assert.equal(finish.reason.kind, 'stop')
})

test('aborting options.signal mid-SSE-stream immediately aborts reader and throws ABORTED', async () => {
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({ baseURL: 'https://mock.mistral.local/v1', maxRetries: 0 }),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
  })

  const callerAbort = new AbortController()
  let receivedSignal

  await withMockFetch(
    async (_url, init) => {
      receivedSignal = init.signal
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(
            'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}\n\n'
            + 'data: {"type":"response.output_text.delta","output_index":0,"delta":"partial"}\n\n',
          ))
          init.signal.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    async () => {
      const seen = []
      await assert.rejects(
        async () => {
          for await (const chunk of adapter.stream({
            model: 'deepseek-v4-1-flash-1017',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
            signal: callerAbort.signal,
          })) {
            seen.push(chunk)
            if (chunk.type === 'text-delta') callerAbort.abort()
          }
        },
        (error) => error instanceof LlmError && error.code === 'ABORTED',
      )
      assert.equal(receivedSignal.aborted, true)
      assert.equal(seen.some((c) => c.type === 'text-delta' && c.text === 'partial'), true)
    },
  )
})

test('aborting during 429 retry-after backoff exits immediately without waiting', async () => {
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({ baseURL: 'https://mock.mistral.local/v1', maxRetries: 2 }),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
  })

  const callerAbort = new AbortController()
  const started = Date.now()
  let cancelledBody = false

  await withMockFetch(
    async () => {
      const body = new ReadableStream({
        cancel() { cancelledBody = true },
      })
      setTimeout(() => callerAbort.abort(), 30)
      return new Response(body, { status: 429, headers: { 'retry-after': '30' } })
    },
    async () => {
      await assert.rejects(
        async () => {
          for await (const _chunk of adapter.stream({
            model: 'deepseek-v4-1-flash-1017',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            signal: callerAbort.signal,
          })) { /* drain */ }
        },
        (error) => error instanceof LlmError && error.code === 'ABORTED',
      )
    },
  )

  assert.equal(cancelledBody, true)
  assert.ok(Date.now() - started < 2000, 'should abort promptly instead of waiting 30s')
})

// ----------------------------------------- image compression & offload (>18 -> 10)

test('default image budget is maxRequestImages=18 and imageOffloadCountQuantum=10', () => {
  const budget = resolveImageBudget({})
  assert.equal(budget.maxRequestImages, 18)
  assert.equal(budget.imageOffloadCountQuantum, 10)
  assert.equal(budget.maxRequestImageBytes, DEFAULT_MAX_REQUEST_IMAGE_BYTES)
  assert.equal(budget.requestImagePixelBudget, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET)
  assert.equal(budget.requestImageMaxBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES)
  assert.equal(DEFAULT_MAX_REQUEST_IMAGES, 18)
  assert.equal(DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, 10)
  // Quantum clamps to maxRequestImages when misconfigured larger.
  assert.equal(resolveImageBudget({ maxRequestImages: 5, imageOffloadCountQuantum: 10 }).imageOffloadCountQuantum, 5)
})

test('image pipeline: 18 retained images pass with single-image pixel/byte compression', async () => {
  const attachments = makeMockAttachments({ returnedBytes: 50_000 })
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
    resolveAttachments: () => attachments,
    resolveImageAccess: (_store, ref) => ({ readonlyPath: `/sandbox/img/${ref.attachmentId}.png` }),
  })

  const messages = Array.from({ length: 18 }, (_, i) => ({
    role: 'user',
    content: [
      { type: 'text', text: `img ${i}` },
      { type: 'image', attachment: makeImageRef(i, { width: 4096, height: 2048, name: `shot-${i}.png` }) },
    ],
  }))

  const prepared = await adapter.prepareImages(
    { provider: 'mistral-response', model: 'deepseek-v4-1-flash-1017', messages },
    {},
    undefined,
  )

  assert.equal(attachments.calls.length, 18)
  // 4096x2048 (8M px) must be downscaled into 2048*2048 (4M px) budget while preserving aspect ratio.
  const firstTarget = attachments.calls[0].target
  assert.ok(firstTarget.width * firstTarget.height <= DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET)
  // DSH 0.3.0 split the old `maxBytes` into a hard cap and a preferred target,
  // and `validateTarget()` rejects the whole object when either is missing.
  assert.equal(firstTarget.maxImageBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES)
  assert.equal(firstTarget.imageTargetBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES)

  const body = adapter.buildBody(
    { model: 'deepseek-v4-1-flash-1017', messages },
    { stampMetadata: true },
    prepared,
  )
  assert.equal(body.input.length, 18)
  const firstUserParts = body.input[0].content
  assert.equal(firstUserParts.some((p) => p.type === 'input_image' && p.image_url.startsWith('data:image/png;base64,')), true)
  assert.equal(firstUserParts.some((p) => p.type === 'input_text' && p.text.includes('/sandbox/img/')), true)
})

test('image offload: 19th image (>18) throws IMAGE_OFFLOAD_REQUIRED with offloadImages=10; 29 images -> 20', async () => {
  const attachments = makeMockAttachments({ returnedBytes: 50_000 })
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
    resolveAttachments: () => attachments,
  })

  const makeMessages = (count) => Array.from({ length: count }, (_, i) => ({
    role: 'user',
    content: [{ type: 'image', attachment: makeImageRef(i) }],
  }))

  // 19 images -> excessCount=1 -> ceil(1/10)*10 = 10
  await assert.rejects(
    () => adapter.prepareImages(
      { provider: 'mistral-response', model: 'deepseek-v4-1-flash-1017', messages: makeMessages(19) },
      {},
      undefined,
    ),
    (error) => error instanceof LlmError
      && error.code === IMAGE_OFFLOAD_REQUIRED_CODE
      && error.failure.offloadImages === 10,
  )

  // 29 images -> excessCount=11 -> ceil(11/10)*10 = 20
  await assert.rejects(
    () => adapter.prepareImages(
      { provider: 'mistral-response', model: 'deepseek-v4-1-flash-1017', messages: makeMessages(29) },
      {},
      undefined,
    ),
    (error) => error instanceof LlmError
      && error.code === IMAGE_OFFLOAD_REQUIRED_CODE
      && error.failure.offloadImages === 20,
  )
})

test('offloaded images become placeholders and do not count toward the 18-image cap', async () => {
  const attachments = makeMockAttachments({ returnedBytes: 50_000 })
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
    resolveAttachments: () => attachments,
    resolveImageAccess: (_store, ref) => ({ readonlyPath: `/readonly/${ref.attachmentId}.png` }),
  })

  // 10 already offloaded + 9 retained = 19 total blocks, only 9 retained -> must pass!
  const messages = Array.from({ length: 19 }, (_, i) => ({
    role: 'user',
    content: [{
      type: 'image',
      attachment: makeImageRef(i, { name: `img-${i}.png` }),
      ...i < 10 ? { offloaded: true } : {},
    }],
  }))

  const prepared = await adapter.prepareImages(
    { provider: 'mistral-response', model: 'deepseek-v4-1-flash-1017', messages },
    {},
    undefined,
  )
  assert.equal(attachments.calls.length, 9)

  const body = adapter.buildBody(
    { model: 'deepseek-v4-1-flash-1017', messages },
    { stampMetadata: false },
    prepared,
  )
  assert.equal(body.input[0].content[0].type, 'input_text')
  assert.match(body.input[0].content[0].text, /image omitted to fit request image limits/)
  assert.equal(body.input[10].content.some((p) => p.type === 'input_image'), true)
})

test('tool-result images serialize as input_image array in function_call_output, and raw local paths are never sent', async () => {
  const attachments = makeMockAttachments({ returnedBytes: 1000 })
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [],
    modelHints: MODEL_HINTS,
    resolveAttachments: () => attachments,
  })

  const messages = [
    {
      role: 'tool',
      toolCallId: 'call_shot',
      content: [
        { type: 'text', text: 'captured screen' },
        { type: 'image', attachment: makeImageRef(1) },
      ],
    },
  ]
  const prepared = await adapter.prepareImages(
    { provider: 'mistral-response', model: 'deepseek-v4-1-flash-1017', messages },
    {},
    undefined,
  )
  const body = adapter.buildBody(
    { model: 'deepseek-v4-1-flash-1017', messages },
    { stampMetadata: false },
    prepared,
  )
  assert.equal(body.input[0].type, 'function_call_output')
  assert.equal(Array.isArray(body.input[0].output), true)
  assert.equal(body.input[0].output.some((p) => p.type === 'input_image'), true)

  // Raw local filesystem paths must not be sent as image_url.
  const { input } = toResponsesInput([
    { role: 'user', content: [{ type: 'image', attachment: { path: '/etc/passwd' } }] },
  ])
  assert.equal(input.length, 0)
})

test('requestImageDimensions keeps small images unchanged and scales large images within pixel budget', () => {
  assert.deepEqual(requestImageDimensions(800, 600, 2048 * 2048), { width: 800, height: 600 })
  const scaled = requestImageDimensions(4000, 3000, 2048 * 2048)
  assert.ok(scaled.width * scaled.height <= 2048 * 2048)
  assert.ok(scaled.width > scaled.height)
})

test('toResponsesTools and toResponsesSampling clamp max_output_tokens >= 16', () => {
  assert.equal(toResponsesTools([]), undefined)
  const tools = toResponsesTools([{ name: 'ping', description: 'check', parameters: { type: 'object', properties: {} } }])
  assert.equal(tools[0].type, 'function')
  assert.equal(toResponsesSampling({ maxTokens: 4, temperature: 0.2, stop: ['END'] }, { supportsMaxOutputTokens: true }).max_output_tokens, 16)
})

// ------------------------------------------- custom headers & extraBody

test('extraBody merges global and per-model overrides, protects protocol keys, and shallow-merges metadata & reasoning', () => {
  const adapter = new MistralResponseAdapter({
    readConfig: () => ({}),
    resolveApiKey: async () => 'test-key',
    models: () => [
      {
        id: 'deepseek-v4-1-flash-1017',
        extraBody: {
          top_p: 0.85,
          stream: false,
          model: 'hijacked',
          metadata: { custom_tag: 'model-tag' },
          reasoning: { summary: 'detailed' },
        },
      },
    ],
    modelHints: MODEL_HINTS,
  })

  const body = adapter.buildBody(
    {
      model: 'deepseek-v4-1-flash-1017',
      reasoningEffort: 'high',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
      tools: [{ name: 't1', parameters: { type: 'object', properties: {} } }],
    },
    {
      stampMetadata: true,
      extraBody: {
        top_p: 0.95,
        store: false,
        input: 'hijacked',
        instructions: 'hijacked',
        tools: [],
        metadata: { env: 'staging', custom_tag: 'global-tag' },
      },
    },
  )

  // Per-model beats global; global applies when per-model does not set it.
  assert.equal(body.top_p, 0.85)
  assert.equal(body.store, false)
  // Protected protocol fields stay intact.
  assert.equal(body.stream, true)
  assert.equal(body.model, 'deepseek-v4-1-flash-1017')
  assert.equal(Array.isArray(body.input), true)
  assert.equal(body.instructions, 'sys')
  assert.equal(body.tools.length, 1)
  // Metadata shallow-merges without dropping Vibe attribution keys.
  assert.equal(attributesToVibe(body.metadata), true)
  assert.equal(body.metadata.env, 'staging')
  assert.equal(body.metadata.custom_tag, 'model-tag')
  // Reasoning shallow-merges without dropping effort.
  assert.deepEqual(body.reasoning, { effort: 'high', summary: 'detailed' })

  // Direct helper check on prototype-pollution keys.
  const target = { stream: true }
  mergeExtraBody(target, { constructor: 'bad', service_tier: 'priority' })
  assert.equal(target.service_tier, 'priority')
  assert.equal(target.constructor, Object)
})

test('buildRequestHeaders includes custom headers, protects core headers, and rejects invalid header bytes', () => {
  const headers = buildRequestHeaders('sk-secret', {
    'cf-aig-authorization': 'Bearer gw-token',
    'x-tenant-id': 'team-a',
    Authorization: 'Bearer attacker',
    'Content-Type': 'text/plain',
    Accept: 'application/json',
    'User-Agent': 'spoofed',
  })

  assert.equal(headers['cf-aig-authorization'], 'Bearer gw-token')
  assert.equal(headers['x-tenant-id'], 'team-a')
  assert.equal(headers.authorization, 'Bearer sk-secret')
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers.accept, 'text/event-stream')
  assert.notEqual(headers['user-agent'], 'spoofed')

  assert.throws(
    () => buildRequestHeaders('sk-secret', { 'x-bad': 'line1\nline2' }),
    (error) => error instanceof LlmError && error.code === 'INVALID_REQUEST',
  )
})
