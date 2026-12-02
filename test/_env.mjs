/**
 * Helper for live integration tests: resolve the API key from the environment
 * (`MISTRAL_RESPONSE_API_KEY` or `MISTRAL_API_KEY`), or optionally from a
 * dotenv file named by `VIBE_ENV`.
 */

import { readFileSync } from 'node:fs'

export function resolveLiveApiKey() {
  const direct = (process.env.MISTRAL_RESPONSE_API_KEY ?? process.env.MISTRAL_API_KEY ?? '').trim()
  if (direct.length > 0) return direct

  const envFile = process.env.VIBE_ENV
  if (typeof envFile === 'string' && envFile.length > 0) {
    const line = readFileSync(envFile, 'utf8')
      .split('\n')
      .find((entry) => entry.startsWith('MISTRAL_RESPONSE_API_KEY=') || entry.startsWith('MISTRAL_API_KEY='))
    if (line !== undefined) {
      const value = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/gu, '')
      if (value.length > 0) return value
    }
  }

  throw new Error(
    'Missing API key for live test. Export MISTRAL_RESPONSE_API_KEY (or MISTRAL_API_KEY), '
    + 'or point VIBE_ENV at a .env file containing one.',
  )
}
