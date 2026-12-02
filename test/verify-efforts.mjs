/**
 * Every effort the route advertises must be accepted by the endpoint.
 *   MISTRAL_RESPONSE_API_KEY=... node test/verify-efforts.mjs
 */

import { MistralResponseAdapter } from '../lib/adapter.js'
import { resolveLiveApiKey } from './_env.mjs'

const KEY = resolveLiveApiKey()
const BASE = (process.env.MISTRAL_BASE_URL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')

const adapter = new MistralResponseAdapter({
  readConfig: () => ({ apiKey: KEY, baseURL: BASE }),
  resolveApiKey: async () => KEY,
  models: () => [],
  log: () => {},
})

let bad = 0
for (const model of ['deepseek-v4-1-flash-1017', 'mistral-large-4']) {
  const info = await adapter.resolveModel('mistral-response', model)
  for (const effort of info.reasoning.efforts) {
    const res = await fetch(`${BASE}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: 'hi', max_output_tokens: 16, reasoning: { effort: effort.id } }),
    })
    if (res.status !== 200) {
      bad += 1
      const t = await res.text()
      console.log(`  FAIL ${model}/${effort.id} -> ${res.status} ${t.slice(0, 120)}`)
    } else {
      console.log(`  ok   ${model}/${effort.id}`)
    }
  }
}
console.log(bad === 0 ? '\nEVERY ADVERTISED EFFORT ACCEPTED' : `\n${bad} REJECTED`)
process.exit(bad === 0 ? 0 : 1)
