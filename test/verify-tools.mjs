/**
 * Live function-calling verification against Mistral `/v1/responses`.
 *   MISTRAL_RESPONSE_API_KEY=... node test/verify-tools.mjs
 */

import { toResponsesInput, toResponsesTools } from '../lib/wire.js'
import { chunksForEvent, newStreamState } from '../lib/stream.js'
import { buildVibeMetadata } from '../lib/metadata.js'
import { resolveLiveApiKey } from './_env.mjs'

const KEY = resolveLiveApiKey()
const BASE = (process.env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')

const tools = toResponsesTools([
  { name: 'get_weather', description: 'Get the weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
])
const { instructions, input } = toResponsesInput([
  { role: 'system', content: [{ type: 'text', text: 'Use tools when asked.' }] },
  { role: 'user', content: [{ type: 'text', text: 'What is the weather in Paris? Use the tool.' }] },
])
const body = {
  model: 'deepseek-v4-1-flash-1017',
  input,
  instructions,
  stream: true,
  max_output_tokens: 300,
  tools,
  parallel_tool_calls: true,
  metadata: buildVibeMetadata({ iteration: 0 }),
}

const res = await fetch(`${BASE}/responses`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'text/event-stream' },
  body: JSON.stringify(body),
})
console.log('http:', res.status)
const text = await res.text()
const state = newStreamState()
const chunks = []
for (const frame of text.split(/\r?\n\r?\n/u)) {
  const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
  if (!data || data === '[DONE]') continue
  let ev; try { ev = JSON.parse(data) } catch { continue }
  chunks.push(...chunksForEvent(ev, state))
}
const blocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block)
console.log('blocks:', JSON.stringify(blocks, null, 1))
console.log('terminal:', JSON.stringify(state.terminal))
console.log('usage:', JSON.stringify(chunks.find((c) => c.type === 'usage')?.usage))
const toolCalls = blocks.filter((b) => b.type === 'tool-call')
console.log(toolCalls.length > 0 ? 'TOOL CALL OK' : 'NO TOOL CALL')
if (toolCalls.length > 0) {
  console.log('args valid JSON:', (() => { try { JSON.parse(toolCalls[0].arguments); return true } catch { return false } })())
  console.log('finish kind is tool-calls:', state.terminal?.reason?.kind === 'tool-calls')
}
