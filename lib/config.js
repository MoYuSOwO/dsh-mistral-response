/**
 * `dsh-mistral-response` — Config schema and value normalization.
 *
 * ## Why the schema is resolved this way
 *
 * A DSH plugin's Config must be a REAL schemastery schema. At startup DSH calls
 * `settings.describe()`, which runs `volatileForm()` → `plainSchema()` →
 * `new z(schema.toJSON())` for every plugin. The schema is deeply introspected;
 * a home-made stand-in makes the whole application fail to boot.
 *
 * This plugin installs as a linked directory, so a top-level
 * `import '@deepseek-ai/schemastery'` cannot resolve it. Resolution therefore
 * walks candidate `node_modules` directories and THROWS when none works —
 * failing the plugin is strictly better than breaking DSH.
 *
 * @module dsh-mistral-response/config
 */

import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_MAX_REQUEST_IMAGES,
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
  resolveImageBudget,
} from './wire.js'

/** The plugin's Loader id, which doubles as its settings namespace. */
export const name = 'mistral-response'

export {
  DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_MAX_REQUEST_IMAGES,
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
  resolveImageBudget,
}

const SCHEMASTERY = '@deepseek-ai/schemastery'

/** Candidate `node_modules` directories, most likely first. */
function candidateModuleDirs() {
  const dirs = []
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 12; depth += 1) {
    const candidate = join(current, 'node_modules')
    if (existsSync(candidate)) dirs.push(candidate)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  try {
    const require = createRequire(import.meta.url)
    for (const entry of require.resolve.paths(SCHEMASTERY) ?? []) dirs.push(entry)
  } catch (_unresolvable) {
    // Later fallbacks still apply.
  }
  // `homedir()` — not HOME — because Windows has no HOME, and a plugin that
  // cannot find schemastery refuses to load on purpose.
  const home = process.env.DSH_HOME
  const homeDir = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  try {
    for (const profile of readdirSync(join(homeDir, 'profiles'))) dirs.push(join(homeDir, 'profiles', profile, 'node_modules'))
  } catch (_noHomeProfiles) {
    // Ignore.
  }
  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.length > 0) {
    dirs.push(join(process.env.DSH_PROFILE_DIR, 'node_modules'))
  }
  let cwd = process.cwd()
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(cwd, 'node_modules')
    if (existsSync(candidate)) dirs.push(candidate)
    const parent = dirname(cwd)
    if (parent === cwd) break
    cwd = parent
  }
  return [...new Set(dirs)]
}

/** Resolve the real schemastery, or throw. Never returns a stand-in. */
function loadSchemastery() {
  const tried = []
  const acceptable = (candidate) => typeof candidate === 'function' && typeof candidate.object === 'function'

  try {
    const require = createRequire(import.meta.url)
    const mod = require(SCHEMASTERY)
    const candidate = typeof mod === 'function' ? mod : (mod?.default ?? mod?.Schema)
    if (acceptable(candidate)) return candidate
    tried.push('createRequire (unexpected export shape)')
  } catch (error) {
    tried.push(`createRequire (${String(error?.code ?? error?.message ?? error)})`)
  }

  for (const dir of candidateModuleDirs()) {
    try {
      const require = createRequire(pathToFileURL(join(dir, 'noop.js')).href)
      const mod = require(SCHEMASTERY)
      const candidate = typeof mod === 'function' ? mod : (mod?.default ?? mod?.Schema)
      if (acceptable(candidate)) return candidate
      tried.push(`${dir} (unexpected export shape)`)
    } catch (error) {
      tried.push(`${dir} (${String(error?.code ?? error?.message ?? error)})`)
    }
  }

  throw new Error(
    `dsh-mistral-response cannot resolve ${SCHEMASTERY} and refuses to load: a Config schema must be a real `
    + `schemastery schema, because DSH introspects it at startup and a stand-in prevents the app from booting. `
    + `Tried: ${tried.join('; ')}`,
  )
}

const z = loadSchemastery()

/** Reasoning levels the Responses endpoint accepts, in escalation order. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Field declarations: name, kind, default, bounds. */
const FIELDS = [
  // `apiKey` is the direct entry: `role('secret')` makes DSH redact it from
  // every form read and from the settings descriptor, so the value travels
  // only on write. `apiKeyEnv` is the credential reference / env-var name.
  { key: 'apiKey', kind: 'string', default: '', secret: true },
  { key: 'apiKeyEnv', kind: 'string', default: 'MISTRAL_RESPONSE_API_KEY' },
  // Same shape the official `llm-pi-ai` provider uses for one model, so a model
  // row configured here means exactly what it means there. Empty means "ask
  // /v1/models"; a non-empty list is the route's own catalogue.
  { key: 'models', kind: 'models', default: [] },
  { key: 'callTypePolicy', kind: 'string', default: 'auto', choices: ['auto', 'main_call', 'secondary_call'] },
  { key: 'userPlan', kind: 'string', default: 'edu' },
  { key: 'agentVersion', kind: 'string', default: '3.1.5' },
  { key: 'terminalEmulator', kind: 'string', default: 'auto' },
  { key: 'baseURL', kind: 'string', default: 'https://api.mistral.ai/v1' },
  { key: 'stampMetadata', kind: 'boolean', default: true },
  { key: 'timeoutMs', kind: 'number', default: 600000, min: 1000, max: 3600000, step: 1 },
  { key: 'maxRetries', kind: 'number', default: 2, min: 0, max: 10, step: 1 },
  // Image budgets matching `dsh-llm-pi-ai`'s vocabulary:
  // - single-image compression (`requestImagePixelBudget`, `requestImageMaxBytes`)
  // - multi-image offload via `dsh-compaction-image-offload` (`maxRequestImages`,
  //   `imageOffloadCountQuantum`, `maxRequestImageBytes`)
  { key: 'maxRequestImages', kind: 'number', default: DEFAULT_MAX_REQUEST_IMAGES, min: 1, step: 1 },
  { key: 'imageOffloadCountQuantum', kind: 'number', default: DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, min: 1, step: 1 },
  { key: 'maxRequestImageBytes', kind: 'number', default: DEFAULT_MAX_REQUEST_IMAGE_BYTES, min: 1, step: 1 },
  { key: 'requestImagePixelBudget', kind: 'number', default: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET, min: 1, step: 1 },
  { key: 'requestImageMaxBytes', kind: 'number', default: DEFAULT_REQUEST_IMAGE_MAX_BYTES, min: 1, step: 1 },
]

/** Build the schema from a given schemastery. */
export function buildSchema(schemastery) {
  const dict = {}
  for (const field of FIELDS) {
    let node
    if (field.kind === 'models') {
      node = schemastery.array(schemastery.object({
        id: schemastery.string().required(),
        name: schemastery.string(),
        contextWindow: schemastery.number().step(1).min(1),
        maxTokens: schemastery.number().step(1).min(1),
        input: schemastery.array(schemastery.string()),
        // Level → the value the endpoint receives, exactly the official
        // profile's shape: `{ off: null, low: low, high: high }`.
        reasoningEfforts: schemastery.dict(schemastery.union([schemastery.string(), schemastery.const(null)])),
      })).default([])
    } else if (field.kind === 'array') {
      node = schemastery.array(schemastery.string()).default([...field.default])
    } else if (field.kind === 'boolean') {
      node = schemastery.boolean().default(field.default)
    } else if (field.kind === 'number') {
      node = schemastery.number()
      if (field.step !== undefined) node = node.step(field.step)
      if (field.min !== undefined) node = node.min(field.min)
      if (field.max !== undefined) node = node.max(field.max)
      node = node.default(field.default)
    } else if (Array.isArray(field.choices) && field.choices.length > 0) {
      node = schemastery.union(field.choices.map((choice) => schemastery.const(choice))).default(field.default)
    } else {
      node = schemastery.string().default(field.default)
    }
    if (field.secret === true) node = node.role('secret')
    // Every leaf is volatile on its own, so the settings form can edit it in
    // place without remounting the plugin.
    dict[field.key] = node.volatile()
  }
  return schemastery.object(dict)
}

/** This plugin's Config schema. */
export const Config = buildSchema(z)

/** Whether a value is a volatile reference (`{ get() }`). */
function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && typeof value.get === 'function'
}

/** Flatten a Config (a tree of volatile references) into plain values. */
export function plain(value) {
  if (isVolatileRef(value)) return plain(value.get())
  if (Array.isArray(value)) return value.map(plain)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plain(child)]))
  }
  return value
}

/** Read the current Config as plain values. */
export function readConfig(config) {
  return plain(config)
}
