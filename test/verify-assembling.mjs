/**
 * Live content-assembly verification: checks text, reasoning, and usage chunks.
 *   MISTRAL_RESPONSE_API_KEY=... node test/verify-assembling.mjs
 */

import { randomUUID } from 'node:crypto'
import { toResponsesInput } from '../lib/wire.js'
import { chunksForEvent, newStreamState } from '../lib/stream.js'
import { buildVibeMetadata } from '../lib/metadata.js'
import { resolveLiveApiKey } from './_env.mjs'

const KEY = resolveLiveApiKey()
const BASE = (process.env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')

const { instructions, input } = toResponsesInput([
  { role: 'system', content: [{ type: 'text', text: 'You are terse. Reply with JSON only.' }] },
  { role: 'user', content: [{ type: 'text', text: 'Give me {"ok":true}.' }] },
])
const body = {
  model: 'deepseek-v4-1-flash-1017',
  input,
  instructions,
  stream: true,
  max_output_tokens: 200,
  reasoning: { effort: 'low' },
  metadata: buildVibeMetadata({ sessionId: randomUUID(), iteration: 0 }),
}

const res = await fetch(`${BASE}/responses`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'text/event-stream' },
  body: JSON.stringify(body),
})
const text = await res.text()
const state = newStreamState()
const chunks = []
for (const frame of text.split(/\r?\n\r?\n/u)) {
  const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
  if (!data || data === '[DONE]') continue
  let ev; try { ev = JSON.parse(data) } catch { continue }
  chunks.push(...chunksForEvent(ev, state))
}
console.log('chunk types:', [...new Set(chunks.map((c) => c.type))].join(', '))
const blocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block)
console.log('blocks:', JSON.stringify(blocks, null, 1))
console.log('usage:', JSON.stringify(chunks.find((c) => c.type === 'usage')?.usage))
console.log('finish state:', JSON.stringify(state.terminal), 'failure:', state.failure?.message ?? 'none')
const textOut = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('')
console.log('assembled text:', JSON.stringify(textOut))
console.log(textOut.includes('ok') ? 'CONTENT OK' : 'CONTENT MISSING')
