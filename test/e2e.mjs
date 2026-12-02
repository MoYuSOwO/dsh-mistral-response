/**
 * End-to-end verification for the plugin's wire layer, run outside DSH.
 *
 * Exercises exactly the code the adapter runs — metadata stamp, body build,
 * request, SSE parse — against the real endpoint, then asserts the billing
 * ledger moved on the Vibe side and not the API side.
 *
 *   MISTRAL_RESPONSE_API_KEY=... node test/e2e.mjs
 */

import { randomUUID } from 'node:crypto'
import { buildVibeMetadata } from '../lib/metadata.js'
import { toResponsesInput, toResponsesSampling } from '../lib/wire.js'
import { chunksForEvent, newStreamState } from '../lib/stream.js'
import { resolveLiveApiKey } from './_env.mjs'

const KEY = resolveLiveApiKey()
const BASE = (process.env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')

async function budget() {
  const response = await fetch(`${BASE}/billing/budget`, { headers: { authorization: `Bearer ${KEY}` } })
  const data = await response.json()
  const vibe = data.vibe_budget
  const api = data.api_budget
  return {
    vibe: (vibe.usage_percentage / 100) * vibe.initial_budget,
    vibeMax: vibe.initial_budget,
    api: (api.usage_percentage / 100) * api.initial_budget,
    apiMax: api.initial_budget,
  }
}

async function settle(before) {
  let last = before
  let stable = 0
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const now = await budget()
    if (Math.abs(now.vibe - last.vibe) < 1e-9 && Math.abs(now.api - last.api) < 1e-9) {
      stable += 1
      if (stable >= 2) return now
    } else stable = 0
    last = now
  }
  return last
}

function buildBody({ model, stampMetadata = true, reasoning = 'low' }) {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'Reply with the single word ok.' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ]
  const { instructions, input } = toResponsesInput(messages)
  const body = {
    model,
    input,
    stream: true,
    ...instructions === undefined ? {} : { instructions },
    ...toResponsesSampling({ maxTokens: 64, temperature: 0 }, { supportsMaxOutputTokens: true }),
  }
  if (reasoning !== 'off') body.reasoning = { effort: reasoning }
  if (stampMetadata) {
    body.metadata = buildVibeMetadata({
      sessionId: randomUUID(),
      purpose: undefined,
      iteration: 0,
      userPlan: 'edu',
    })
  }
  return body
}

async function runOnce({ label, model, stampMetadata, reasoning }) {
  const before = await budget()
  const body = buildBody({ model, stampMetadata, reasoning })
  const started = Date.now()
  const response = await fetch(`${BASE}/responses`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
  })
  const state = newStreamState()
  const text = await response.text()
  let events = 0
  for (const frame of text.split(/\r?\n\r?\n/u)) {
    const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
    if (data.length === 0 || data === '[DONE]') continue
    let event
    try { event = JSON.parse(data) } catch { continue }
    events += 1
    chunksForEvent(event, state)
  }
  const after = await settle(before)
  const deltaVibe = Number((after.vibe - before.vibe).toFixed(7))
  const deltaApi = Number((after.api - before.api).toFixed(7))
  const verdict = deltaVibe > 0 && deltaApi <= 0 ? 'VIBE'
    : deltaApi > 0 && deltaVibe <= 0 ? 'API'
    : deltaApi <= 0 && deltaVibe <= 0 ? 'NONE' : 'BOTH'
  console.log(
    `${label.padEnd(28)} http=${response.status} events=${String(events).padStart(3)} `
    + `${String(Date.now() - started).padStart(5)}ms vibe=+${deltaVibe.toFixed(7)} api=+${deltaApi.toFixed(7)} -> ${verdict}`,
  )
  return { verdict, state }
}

const scenarios = [
  { label: 'metadata ON  / reasoning low', model: 'deepseek-v4-1-flash-1017', stampMetadata: true, reasoning: 'low' },
  { label: 'metadata OFF / control', model: 'deepseek-v4-1-flash-1017', stampMetadata: false, reasoning: 'low' },
  { label: 'metadata ON  / mistral-large-4', model: 'mistral-large-4', stampMetadata: true, reasoning: 'off' },
  { label: 'metadata ON  / reasoning high', model: 'deepseek-v4-1-flash-1017', stampMetadata: true, reasoning: 'high' },
]

let failures = 0
for (const scenario of scenarios) {
  const { verdict, state } = await runOnce(scenario)
  const expected = scenario.stampMetadata ? 'VIBE' : 'API'
  if (verdict !== expected) {
    failures += 1
    console.log(`  !! expected ${expected}, got ${verdict}`)
  }
  if (state.failure !== undefined) {
    failures += 1
    console.log(`  !! stream failure: ${state.failure.message}`)
  }
}

const final = await budget()
console.log(`\nledger: vibe=${final.vibe.toFixed(4)}/${final.vibeMax}  api=${final.api.toFixed(4)}/${final.apiMax}`)
console.log(failures === 0 ? 'ALL SCENARIOS PASSED' : `${failures} SCENARIO(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
