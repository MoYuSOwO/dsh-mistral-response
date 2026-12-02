/**
 * Vibe attribution metadata for Mistral inference requests.
 *
 * ## Why this file exists
 *
 * Mistral bills an inference request against one of two allowances. The only
 * thing that decides which is the request BODY's `metadata` object: if it
 * carries a `call_type` or a `call_source` key (case-insensitive), the request
 * bills against the Vibe allowance; otherwise it bills against the monthly API
 * allowance. The VALUE is not validated — 69 measured variants, see the
 * workspace reports. Headers, endpoint and stream shape are irrelevant.
 *
 * DSH's pi-ai adapter cannot reach the request body: its provider profile has
 * `headers` but no body field, and `profileOptions()` passes pi-ai neither the
 * `onPayload` nor the `fetch` hook that would allow one. This adapter owns the
 * body, so it stamps the metadata itself.
 *
 * The shape below mirrors what the official CLI sends. Only `call_type` and
 * `call_source` are load-bearing; the rest is shape fidelity, and every one of
 * them was measured to be inert on its own.
 */

import os from 'node:os'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

/** `sys.platform` values the CLI maps to canonical ids (vibe/utils/platform.py). */
const PLATFORM_IDS = {
  win32: 'windows',
  darwin: 'darwin',
  linux: 'linux',
  freebsd: 'freebsd',
  openbsd: 'openbsd',
  netbsd: 'netbsd',
}

/** Canonical lowercase platform id, matching `get_platform_id()`. */
export function platformId() {
  return PLATFORM_IDS[process.platform] ?? process.platform
}

/** Machine architecture, matching `platform.machine().lower()`. */
export function platformArch() {
  return process.arch === 'x64' ? 'x86_64' : process.arch === 'ia32' ? 'i386' : process.arch
}

/**
 * OS version, matching `get_platform_version()` — Python's `mac_ver()[0]` on
 * darwin, which is the macOS PRODUCT version.
 *
 * `os.release()` is the Darwin kernel version (25.x on macOS 26), which is not
 * what the CLI reports. The product version lives in SystemVersion.plist; fall
 * back to `uname -v`'s product string and then to the kernel release.
 */
export function platformVersion() {
  if (platformId() === 'darwin') {
    try {
      const plist = readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8')
      const match = /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)
      if (match) return match[1].trim()
    } catch (_missingPlist) {
      // A container without the plist falls through to the generic path.
    }
  }
  if (platformId() === 'linux') {
    try {
      const osRelease = readFileSync('/etc/os-release', 'utf8')
      const match = /^VERSION_ID="?([^"\n]+)"?$/mu.exec(osRelease)
      if (match) return match[1].trim()
    } catch (_missingOsRelease) {
      // Fall through to the kernel release, which the CLI also uses as a floor.
    }
  }
  return os.release() || undefined
}

/**
 * Terminal emulator id, matching the Rust CLI's probe order.
 *
 * The binary reads, in order: TERM_PROGRAM (vscode / vscode_insiders /
 * iTerm → iterm2 / Apple_Terminal / hyper), then the multiplexer and
 * per-emulator variables (TMUX, STY, ZELLIJ, WEZTERM_PANE,
 * GHOSTTY_RESOURCES_DIR, KITTY_WINDOW_ID, ALACRITTY_LOG, WT_SESSION), then
 * TERMINAL_EMULATOR, then falls back to `unknown`.
 */
export function terminalEmulator(env = process.env) {
  const term = (env.TERM_PROGRAM ?? '').toLowerCase()
  if (term === 'vscode') return env.TERM_PROGRAM_VERSION?.includes('insider') ? 'vscode_insiders' : 'vscode'
  if (term.includes('iterm')) return 'iterm2'
  if (term === 'apple_terminal') return 'apple_terminal'
  if (term === 'hyper') return 'hyper'
  if (term === 'wezterm') return 'wezterm'
  if (term === 'ghostty') return 'ghostty'
  if (term === 'cursor') return 'cursor'
  if (term === 'jetbrains') return 'jetbrains'
  if (env.TMUX) return 'unknown'          // a multiplexer hides the real emulator
  if (env.STY || env.ZELLIJ) return 'unknown'
  if (env.WEZTERM_PANE) return 'wezterm'
  if (env.GHOSTTY_RESOURCES_DIR) return 'ghostty'
  if (env.KITTY_WINDOW_ID) return 'kitty'
  if (env.ALACRITTY_LOG) return 'alacritty'
  if (env.WT_SESSION) return 'windows_terminal'
  if (env.TERMINAL_EMULATOR === 'Apple_Terminal') return 'apple_terminal'
  return 'unknown'
}

/**
 * The CLI's `call_type` taxonomy. DSH's `purpose` maps onto the same four ids:
 * an ordinary agent turn's first request is `main_call`, tool-driven follow-ups
 * and compaction are `secondary_call`, and the two utility purposes name
 * themselves.
 *
 * @param purpose - DSH's provider-neutral call classification.
 * @param iteration - 0 for the turn's first model call; absent when unknown.
 */
export function callTypeFor(purpose, iteration) {
  if (purpose === 'classify' || purpose === 'smart_approve') return 'smart_approve'
  if (purpose === 'title' || purpose === 'title_generation') return 'title_generation'
  if (iteration !== undefined && iteration > 0) return 'secondary_call'
  if (purpose === 'compaction' || purpose === 'secondary') return 'secondary_call'
  return 'main_call'
}

/**
 * Build the metadata object the CLI would have sent.
 *
 * Keys whose value is undefined are omitted, matching the CLI's
 * `model_dump(exclude_none=True)`. Every key this returns is a string, which
 * the API requires — a non-string value is a 422.
 *
 * @param options - the live request facts.
 * @returns the metadata object, ready to assign to the request body.
 */
export function buildVibeMetadata(options) {
  const {
    sessionId,
    purpose,
    iteration,
    userPlan = 'edu',
    agentVersion = '3.1.5',
    agentEntrypoint = 'cli',
    clientName = 'vibe',
    version,
    env = process.env,
    messageId,
    terminalEmulatorOverride,
  } = options

  const meta = {
    // launch context: identity the CLI learns from its client handshake
    agent_entrypoint: agentEntrypoint,
    agent_version: agentVersion,
    client_name: clientName,
    client_version: version ?? agentVersion,

    // machine facts
    os: platformId(),
    arch: platformArch(),
    os_version: platformVersion(),
    version: version ?? agentVersion,
    terminal_emulator: terminalEmulatorOverride ?? terminalEmulator(env),

    // session identity
    session_id: sessionId === undefined ? undefined : String(sessionId),

    // account
    user_plan: userPlan,

    // the two load-bearing keys
    call_type: callTypeFor(purpose, iteration),
    call_source: 'vibe_code',
    host_kind: 'local',

    // per-turn identity
    message_id: messageId ?? randomUUID(),
  }

  // `parent_session_id` is deliberately absent: the CLI sends it only for a
  // forked session, and `exclude_none` drops it for a root session.
  return Object.fromEntries(
    Object.entries(meta).filter(([, value]) => value !== undefined && value !== null && value !== ''),
  )
}

/**
 * Whether a metadata object would bill against the Vibe allowance. Exposed so
 * a caller (and the plugin's own diagnostics) can assert the stamp landed.
 */
export function attributesToVibe(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  return Object.keys(metadata).some((key) => {
    const normal = key.toLowerCase()
    return normal === 'call_type' || normal === 'call_source'
  })
}

export const PLATFORM_SNAPSHOT = Object.freeze({
  os: platformId(),
  arch: platformArch(),
  os_version: platformVersion(),
  terminal_emulator: terminalEmulator(),
})
