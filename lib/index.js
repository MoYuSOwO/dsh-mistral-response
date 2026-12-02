/**
 * `dsh-mistral-response` — plugin entry.
 *
 * Registers one LLM route, `mistral-response`, that speaks Mistral's
 * `POST /v1/responses` and stamps Vibe attribution metadata on every request.
 * The route provides its own settings section (see `client.js`) and owns its
 * own API key and model list.
 *
 * ## Why a route and not a proxy
 *
 * DSH's pi-ai adapter cannot reach the request body, so the only ways to add
 * `metadata` are (a) an external proxy on a port, or (b) an adapter that owns
 * the body. This is (b): no process, no port, nothing to keep alive, and it
 * survives a DSH upgrade because it is a profile plugin rather than a patch to
 * a packaged file.
 *
 * @module dsh-mistral-response
 */

import { Config, name, readConfig } from './config.js'
import { MistralResponseAdapter } from './adapter.js'
import { resolveImageAttachmentAccess } from './dsh.js'
import { PLATFORM_SNAPSHOT } from './metadata.js'

export { Config, name }

/** Services this plugin needs before `apply` runs. */
export const inject = ['llm']

/** The route id, which is also the models-page row this plugin adds. */
const PROVIDER = 'mistral-response'

/** Console tag for diagnostics. */
const LOG_TAG = '[mistral-response]'

/** Credential reference this route derives when the profile names none. */
const DEFAULT_KEY_REF = 'MISTRAL_RESPONSE_API_KEY'

/** Display and capability hints for models this build knows about. */
export const MODEL_HINTS = {
  'deepseek-v4-1-flash-1017': { name: 'DeepSeek v4.1 Flash', input: ['text', 'image'], maxTokens: 256000 },
  'mistral-large-4': { name: 'Mistral Large 4', input: ['text'], maxTokens: 128000 },
  'mistral-medium-3.5': { name: 'Mistral Medium 3.5', input: ['text'], maxTokens: 128000 },
  'devstral-latest': { name: 'Devstral 2', input: ['text'], maxTokens: 262144 },
}

/**
 * Expand the configured id list into model descriptors.
 *
 * `[]` means "whatever this account can reach": the route queries `/v1/models`
 * instead of requiring manual entry.
 */
function describeModels(list) {
  if (!Array.isArray(list) || list.length === 0) return []
  return list
    .map((entry) => (typeof entry === 'string' ? { id: entry } : entry))
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0)
    .map((entry) => {
      const hint = MODEL_HINTS[entry.id] ?? {}
      return {
        id: entry.id,
        name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : (hint.name ?? entry.id),
        input: Array.isArray(entry.input) && entry.input.length > 0 ? entry.input : (hint.input ?? ['text']),
        ...Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
          ? { contextWindow: entry.contextWindow }
          : {},
        maxTokens: Number.isInteger(entry.maxTokens) && entry.maxTokens > 0
          ? entry.maxTokens
          : (hint.maxTokens ?? 128000),
        ...entry.reasoningEfforts !== null
          && typeof entry.reasoningEfforts === 'object'
          && !Array.isArray(entry.reasoningEfforts)
          && Object.keys(entry.reasoningEfforts).length > 0
          ? { reasoningEfforts: { ...entry.reasoningEfforts } }
          : {},
        ...entry.extraBody !== null
          && typeof entry.extraBody === 'object'
          && !Array.isArray(entry.extraBody)
          && Object.keys(entry.extraBody).length > 0
          ? { extraBody: { ...entry.extraBody } }
          : {},
      }
    })
}

/**
 * Call one host registry method if this DSH build has it.
 *
 * The LLM registry grew one method at a time (`registerAdapter`, then
 * `registerConfigurableProviders`, then `registerModelDiscovery`), and a plugin
 * that hard-calls the newest one fails to load on an older build with a
 * `TypeError` from inside `apply()`. Probing keeps the route itself working —
 * `registerAdapter` is the only call the route cannot live without — and lets
 * the extras that a build lacks simply not happen.
 */
function tryRegister(ctx, method, args, log) {
  try {
    const registry = ctx.llm
    if (registry === undefined || typeof registry[method] !== 'function') {
      log('info', `this DSH build has no llm.${method}(); skipping that part`)
      return undefined
    }
    return registry[method](...args)
  } catch (error) {
    log('warn', `llm.${method}() refused: ${String(error?.message ?? error)}`)
    return undefined
  }
}

/**
 * Mount the route.
 *
 * @param ctx - the Cordis context.
 * @param config - the live plugin Config (a tree of volatile references).
 */
export function apply(ctx, config) {
  const current = () => readConfig(config)

  /**
   * Resolve the route's API key:
   *
   *   1. the DSH credential store entry under `apiKeyEnv` (default `MISTRAL_RESPONSE_API_KEY`);
   *   2. the environment variable `apiKeyEnv` names.
   *
   * This route owns its credential and never borrows another provider's key.
   */
  const resolveApiKey = async () => {
    const settings = current()
    const credentials = ctx.get('credentials')
    const ref = String(settings.apiKeyEnv || DEFAULT_KEY_REF)
    if (credentials !== undefined) {
      const resolved = await credentials.resolve(ref)
      const value = resolved?.value
      if (typeof value === 'string' && value.length > 0) return value
    }
    const fromEnv = process.env[ref]
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv

    throw new Error(
      `${LOG_TAG}: no API key. Paste one into this route's settings `
      + `(or store the credential ${ref}, or export ${ref}). This route owns its key; `
      + `it never borrows another provider's.`,
    )
  }

  /** The route's model list, straight from Config so the settings page owns it. */
  const models = () => describeModels(current().models ?? [])

  /**
   * Live model discovery, cached because `listModels` is called while the model
   * picker renders. A failure keeps the previous answer instead of emptying the
   * list, and never propagates: a route that cannot reach `/v1/models` is still
   * usable with the ids the user pinned.
   */
  const DISCOVERY_TTL_MS = 10 * 60 * 1000
  let discovery = { at: 0, list: [] }
  const discoverModels = async () => {
    if (discovery.list.length > 0 && Date.now() - discovery.at < DISCOVERY_TTL_MS) return discovery.list
    const base = String(current().baseURL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')
    const key = await resolveApiKey()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4000)
    try {
      const response = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) return discovery.list
      const payload = await response.json()
      const list = (Array.isArray(payload?.data) ? payload.data : [])
        .filter((entry) => typeof entry?.id === 'string' && entry.id.length > 0)
        .filter((entry) => !/embed|moderation|ocr/iu.test(entry.id))
        .map((entry) => {
          const hint = MODEL_HINTS[entry.id]
          return {
            id: entry.id,
            name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : (hint?.name ?? entry.id),
            input: hint?.input ?? ['text'],
            ...Number.isInteger(entry.max_context_length) && entry.max_context_length > 0
              ? { contextWindow: entry.max_context_length }
              : {},
            ...hint?.maxTokens === undefined ? {} : { maxTokens: hint.maxTokens },
          }
        })
      if (list.length > 0) discovery = { at: Date.now(), list }
      return list.length > 0 ? list : discovery.list
    } catch (_unreachable) {
      return discovery.list
    } finally {
      clearTimeout(timer)
    }
  }

  const adapter = new MistralResponseAdapter({
    readConfig: current,
    resolveApiKey,
    discoverModels,
    models,
    modelHints: MODEL_HINTS,
    resolveAttachments: () => ctx.get?.('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      (hostPath) => ctx.get?.('fs')?.processPathFromHostPath?.(hostPath),
      ref,
    ),
    log: (level, message) => {
      const logger = ctx.get?.('logger')
      if (logger !== undefined && typeof logger[level] === 'function') logger[level](message)
      else if (level === 'warn') console.warn(message)
    },
  })

  const settingsNs = ctx.fiber?.entry?.options?.id ?? name

  const log = (level, message) => {
    const logger = ctx.get?.('logger')
    if (logger !== undefined && typeof logger[level] === 'function') logger[level](`${LOG_TAG}: ${message}`)
    else if (level === 'warn') console.warn(`${LOG_TAG}: ${message}`)
  }

  // 1. The route itself.
  tryRegister(ctx, 'registerAdapter', [[PROVIDER], adapter], log)

  // 2. The models-page directory entry.
  tryRegister(ctx, 'registerConfigurableProviders', [[
    {
      provider: PROVIDER,
      displayName: 'Mistral (Responses)',
      settingsNs,
      settingsPath: [],
      declared: true,
      defaultBaseURL: 'https://api.mistral.ai/v1',
      nativeAuth: { env: [DEFAULT_KEY_REF], oauth: false },
    },
  ]], log)

  // 3. Model discovery, so the settings page can pull the live list.
  try {
    tryRegister(ctx, 'registerModelDiscovery', [settingsNs, async (request) => {
      const base = String(request?.baseURL ?? current().baseURL ?? 'https://api.mistral.ai/v1').replace(/\/+$/u, '')
      const key = await resolveApiKey()
      const response = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      })
      if (!response.ok) {
        throw new Error(`${LOG_TAG}: model discovery failed with HTTP ${response.status}`)
      }
      const payload = await response.json()
      const entries = Array.isArray(payload?.data) ? payload.data : []
      const discovered = entries
        .filter((entry) => typeof entry?.id === 'string')
        .map((entry) => {
          const hint = MODEL_HINTS[entry.id]
          return {
            id: entry.id,
            ...typeof entry.name === 'string' && entry.name.length > 0
              ? { name: entry.name }
              : (hint?.name ? { name: hint.name } : {}),
            ...Number.isFinite(entry.max_context_length) ? { contextWindow: entry.max_context_length } : {},
            ...hint?.maxTokens === undefined ? {} : { maxTokens: hint.maxTokens },
            ...hint?.input === undefined ? {} : { inputModalities: hint.input },
          }
        })
      // Configured presets first.
      const configured = describeModels(current().models ?? [])
      const seen = new Set(configured.map((entry) => entry.id))
      return [
        ...configured.map((entry) => ({
          id: entry.id,
          name: entry.name,
          inputModalities: entry.input,
          ...entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow },
          maxTokens: entry.maxTokens,
        })),
        ...discovered.filter((entry) => !seen.has(entry.id)),
      ]
    }], log)
  } catch (error) {
    // Discovery is a convenience; the route works without it.
    console.warn(`${LOG_TAG}: model discovery unavailable — ${String(error?.message ?? error)}`)
  }

  const snapshot = current()
  console.log(
    `${LOG_TAG}: route "${PROVIDER}" ready — metadata stamping ${snapshot.stampMetadata === false ? 'OFF' : 'ON'}, `
    + `call_type policy "${snapshot.callTypePolicy}", platform ${JSON.stringify(PLATFORM_SNAPSHOT)}`,
  )
}
