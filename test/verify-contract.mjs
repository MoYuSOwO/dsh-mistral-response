/**
 * Mirrors `LlmRuntime.normalizeModelInfo()` and `prepareRoutes()` exactly.
 *
 * A shape mistake here does not degrade the route — it removes the whole
 * provider from every picker with "加载失败", which is what the first build did
 * (`context.window` instead of `context.contextWindow`). This test exists so
 * that class of mistake fails locally instead of in the Models page.
 *
 * Source of truth: @deepseek-ai/dsh-llm `src/index.ts` L792-900, L453-470.
 */

import { MistralResponseAdapter } from '../lib/adapter.js'

const PROVIDER = 'mistral-response'
const MODALITIES = new Set(['text', 'image'])
const SYSTEM_PROMPT_UPDATES = new Set(['in-history'])
const TOOL_UPDATES = new Set(['in-history', 'addition-only'])

let failures = 0
function check(label, condition, detail = '') {
  if (condition) { console.log(`  ok   ${label}`); return true }
  failures += 1
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  return false
}

/** Reimplements prepareRoutes()'s providerInfo check. */
function validateProviderInfo(adapter, provider) {
  const info = adapter.providerInfo(provider)
  check('providerInfo.id equals the route', typeof info.id === 'string' && info.id === provider, JSON.stringify(info))
  check('providerInfo.name is a non-empty string', typeof info.name === 'string' && info.name.length > 0, JSON.stringify(info))
}

/** Reimplements normalizeModelInfo() field by field. */
function validateResolved(resolved, provider, model) {
  check('resolved.provider equals the route', typeof resolved.provider === 'string' && resolved.provider === provider, String(resolved.provider))
  check('resolved.id equals the requested model', typeof resolved.id === 'string' && resolved.id === model, String(resolved.id))
  check('resolved.name is a non-empty string', typeof resolved.name === 'string' && resolved.name.length > 0, JSON.stringify(resolved.name))
  check('resolved.description absent or a string', resolved.description === undefined || typeof resolved.description === 'string')

  const context = resolved.context
  if (check('resolved.context absent or present', true) && context !== undefined) {
    check('context.contextWindow is a positive integer',
      Number.isInteger(context.contextWindow) && context.contextWindow > 0, JSON.stringify(context))
  }

  if (resolved.inputModalities !== undefined) {
    check('inputModalities is an array', Array.isArray(resolved.inputModalities))
    check('every modality is a known value',
      resolved.inputModalities.every((m) => MODALITIES.has(m)), JSON.stringify(resolved.inputModalities))
  }

  if (resolved.systemPromptUpdate !== undefined) {
    check('systemPromptUpdate is a known mode', SYSTEM_PROMPT_UPDATES.has(resolved.systemPromptUpdate), String(resolved.systemPromptUpdate))
  }
  if (resolved.toolUpdate !== undefined) {
    check('toolUpdate is a known mode', TOOL_UPDATES.has(resolved.toolUpdate), String(resolved.toolUpdate))
  }
  if (resolved.defaultMaxTokens !== undefined) {
    check('defaultMaxTokens is a safe integer > 0',
      Number.isSafeInteger(resolved.defaultMaxTokens) && resolved.defaultMaxTokens > 0, String(resolved.defaultMaxTokens))
  }

  const reasoning = resolved.reasoning
  if (reasoning !== undefined) {
    check('reasoning.efforts is a non-empty array', Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0)
    const seen = new Set()
    for (const effort of reasoning.efforts) {
      check(`effort "${effort?.id}": id is a non-empty string`, typeof effort?.id === 'string' && effort.id.length > 0)
      check(`effort "${effort?.id}": name is a non-empty string`, typeof effort?.name === 'string' && effort.name.length > 0)
      check(`effort "${effort?.id}": description absent or a string`, effort?.description === undefined || typeof effort.description === 'string')
      check(`effort "${effort?.id}": id is unique`, !seen.has(effort?.id), String(effort?.id))
      seen.add(effort?.id)
    }
    if (reasoning.defaultEffort !== undefined) {
      check('reasoning.defaultEffort names a declared effort', seen.has(reasoning.defaultEffort), String(reasoning.defaultEffort))
    }
  }
}

const adapter = new MistralResponseAdapter({
  readConfig: () => ({}),
  resolveApiKey: async () => 'unused',
  models: () => [
    { id: 'deepseek-v4-1-flash-1017', name: 'DeepSeek v4.1 Flash', input: ['text', 'image'], maxTokens: 256000 },
    { id: 'mistral-large-4', name: 'Mistral Large 4', input: ['text'], maxTokens: 128000 },
    { id: 'user-typed-id', name: 'user-typed-id', input: ['text'], maxTokens: 128000 },
  ],
  log: () => {},
})

console.log('providerInfo()')
validateProviderInfo(adapter, PROVIDER)

console.log('\nlistModels()')
const list = await adapter.listModels(PROVIDER)
check('list is a non-empty array', Array.isArray(list) && list.length > 0, String(list?.length))
const ids = new Set()
for (const entry of list) {
  check(`${entry.id}: provider matches`, entry.provider === PROVIDER)
  check(`${entry.id}: id is a non-empty string`, typeof entry.id === 'string' && entry.id.length > 0)
  check(`${entry.id}: name is a non-empty string`, typeof entry.name === 'string' && entry.name.length > 0)
  check(`${entry.id}: id is unique`, !ids.has(entry.id))
  ids.add(entry.id)
}

console.log('\nresolveModel()')
for (const model of ['deepseek-v4-1-flash-1017', 'mistral-large-4', 'user-typed-id']) {
  console.log(` --- ${model}`)
  validateResolved(await adapter.resolveModel(PROVIDER, model), PROVIDER, model)
}

console.log(failures === 0 ? '\nCONTRACT OK — every normalizeModelInfo rule satisfied' : `\n${failures} CONTRACT VIOLATION(S)`)
process.exit(failures === 0 ? 0 : 1)
