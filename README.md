# dsh-mistral-response

English | [中文](README_zh.md)

A native [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) LLM route plugin that speaks Mistral's `POST /v1/responses` directly and stamps Vibe attribution `metadata` on every request.

**No proxy. No local port. No background daemon.** Nothing to keep alive, nothing to restart, and safe across DSH upgrades.

---

## Why this plugin exists

Mistral bills inference requests against either the **Vibe allowance** or the **API allowance** solely based on the request body's `metadata` object:

| `body.metadata` | Bills against |
|---|---|
| contains a `call_type` or `call_source` key (case-insensitive) | **Vibe allowance** |
| omitted or lacks both keys | **API allowance** |

Headers and endpoint path do not affect attribution. DSH's built-in `llm-pi-ai` adapter can inject HTTP headers, but does not expose a request-body hook (`onPayload` / `fetch`). This plugin fills that layer cleanly by registering a native `dsh-llm` adapter (`mistral-response`) that owns the request body directly.

---

## Features

- **Vibe attribution metadata**: Stamps the 15-field metadata shape sent by the official Vibe CLI (`call_type` derived from request purpose/iteration, `call_source: "vibe_code"`, probed OS/product version/terminal emulator, session & message IDs).
- **Native DSH Settings UI (`lib/client.js`)**: Adds a dedicated **Mistral (Responses)** section in DSH Settings to manage the API key & credential name (`apiKeyEnv`), Base URL, model list (with live `/v1/models` picker), per-model reasoning effort ladders, image budgets, and collapsible advanced/custom parameters (`headers` and global/per-model `extraBody`).
- **Image attachments, single-image compression & batch offload**:
  - Resolves DSH durable image attachments via `ctx.attachments.readImageRequest()`, downscaling and compressing each image within `requestImagePixelBudget` (default `2048×2048`) and `requestImageMaxBytes` (default `1 MiB`).
  - Integrates with DSH's built-in `@deepseek-ai/dsh-compaction-image-offload`: once retained images exceed `maxRequestImages` (**default `18`**) or `maxRequestImageBytes` (**default `20 MiB`**), raises `IMAGE_OFFLOAD_REQUIRED` to offload the oldest `imageOffloadCountQuantum` (**default `10`**) images into read-only path placeholders and retries seamlessly without consuming retry budget.
- **Per-model reasoning efforts**: Sends `reasoning.effort` tuned per model (or customized per model in Settings).
- **Full tool calling & reasoning replay**: Supports `tools`, `parallel_tool_calls`, `function_call` / `function_call_output` (including images in tool results), and `rs_...` reasoning item replay when requested.
- **Disjoint usage & accurate error taxonomy**: Reports uncached input, cache reads/writes, and reasoning tokens; classifies `CONTEXT_WINDOW_EXCEEDED`, `AUTH`, `QUOTA`, `RATE_LIMIT`, `INVALID_REQUEST`, `SERVER`, and `ABORTED` properly (so DSH auto-compaction and mid-stream stop work as expected).
- **Bounded retries**: Exponential backoff honoring `retry-after` on `429` / `5xx`, abortable immediately if the user cancels.

---

## Requirements

- Node.js `>= 20`
- DeepSeek Harness `>= 0.2.2-rc.5 < 0.3.0`

---

## Installation

1. Clone this repository directly into your DSH profile's `node_modules` directory:

```bash
git clone https://github.com/MoYuSOwO/dsh-mistral-response.git ~/.dsh/profiles/desktop/node_modules/dsh-mistral-response
```

*(Or clone anywhere and symlink it into `~/.dsh/profiles/desktop/node_modules/dsh-mistral-response` so `git pull` updates it in place. If you also use the `sdk` or `web` profile, symlink it into that profile's `node_modules/` as well.)*

2. Register the plugin in `~/.dsh/profiles/desktop/cordis.patch.yml`:

```yaml
- insert:
    - id: mistral-response
      name: 'dsh-mistral-response'
```

3. Restart DeepSeek Harness. You will see:
   - **Settings → Mistral（Responses）** for configuring credentials, models, image budgets, and options.
   - **Mistral (Responses)** in the model picker.

---

## Configuration

### 1. API Key

This route owns its own credential and **never borrows another provider's key** (`MISTRAL_API_KEY`), and never stores plaintext keys in YAML. Resolution order:

1. DSH credential store entry named by `apiKeyEnv` (default: `MISTRAL_RESPONSE_API_KEY`) — recommended via the **Settings → Mistral（Responses）** UI or CLI:
   ```bash
   dsh credentials set MISTRAL_RESPONSE_API_KEY
   ```
2. Environment variable named by `apiKeyEnv` (`MISTRAL_RESPONSE_API_KEY`).

### 2. Settings Reference

All fields are `.volatile()`, so edits apply in place without remounting the plugin:

| Field | Default | Description |
|---|---|---|
| `apiKeyEnv` | `MISTRAL_RESPONSE_API_KEY` | Credential store key & fallback environment variable name |
| `baseURL` | `https://api.mistral.ai/v1` | Mistral API base URL |
| `models` | `[]` | Pinned model descriptors (`[]` discovers live models via `GET /v1/models`); each row also supports optional per-model `extraBody` |
| `maxRequestImages` | `18` | Max retained images per request; offload triggers once **exceeded** (19th image) |
| `imageOffloadCountQuantum` | `10` | Oldest images offloaded per count overflow (must be `<= maxRequestImages`) |
| `maxRequestImageBytes` | `20971520` (`20 MiB`) | Max base64-encoded image payload per request |
| `requestImagePixelBudget` | `4194304` (`2048×2048`) | Max pixel count for each compressed request image |
| `requestImageMaxBytes` | `1048576` (`1 MiB`) | Target encoded byte size for each compressed request image |
| `stampMetadata` | `true` | Master toggle for Vibe attribution metadata |
| `callTypePolicy` | `auto` | `auto` (derive from purpose/iteration), `main_call`, or `secondary_call` |
| `userPlan` | `edu` | `metadata.user_plan` value |
| `agentVersion` | `3.1.5` | `metadata.agent_version` and `metadata.version` |
| `terminalEmulator` | `auto` | `auto` probes the environment; any other string pins `metadata.terminal_emulator` |
| `timeoutMs` | `600000` | Per-attempt HTTP timeout in milliseconds (`1000`–`3600000`) |
| `maxRetries` | `2` | Retries on `429` / `5xx` / transport errors (`0`–`10`) |
| `headers` | `{}` | Custom HTTP request headers (useful for gateways/proxies); core headers (`authorization`, `content-type`, `accept`, `user-agent`) are protected |
| `extraBody` | `{}` | Extra top-level JSON fields merged into every request body (`models[].extraBody` overrides global `extraBody`). Core keys (`model`, `input`, `stream`, `instructions`, `tools`) are protected; `metadata` and `reasoning` shallow-merge so Vibe keys and `reasoning.effort` stay intact |

### Image Budget Behavior (Example)

With the default `maxRequestImages: 18` and `imageOffloadCountQuantum: 10`:

- Up to **18** retained images in conversation history are sent normally (each resized/compressed within `requestImagePixelBudget` and `requestImageMaxBytes`).
- When a **19th** image enters the request, the adapter throws `IMAGE_OFFLOAD_REQUIRED` (`offloadImages: 10`).
- DSH's `dsh-compaction-image-offload` permanently marks the **10 oldest** images as offloaded (replacing them with text placeholders pointing to their read-only paths) and immediately retries with the **9** newest images.

---

## Testing

### Offline unit & contract tests (no API key required)

```bash
npm test
```

Runs:
- `test/unit.test.mjs` — error classification, SSE framing (LF/CRLF/tail), mid-stream abort & retry-backoff abort, reasoning `rs_...` replay, image compression & `>18 → offload 10` offload logic, metadata helpers.
- `test/verify-contract.mjs` — validates `providerInfo`, `listModels`, and `resolveModel` against DSH's `normalizeModelInfo()` contract.

### Live endpoint verification (requires a Mistral API key)

```bash
export MISTRAL_RESPONSE_API_KEY="your-key"

node test/e2e.mjs                # A/B billing check (Vibe vs API ledger)
node test/verify-assembling.mjs  # live text, reasoning, and usage assembly
node test/verify-tools.mjs       # live function calling
node test/verify-efforts.mjs     # verifies every advertised reasoning effort is accepted
```

---

## Project Layout

```text
.
├── lib/
│   ├── index.js      # Cordis plugin entry, route & discovery registration
│   ├── adapter.js    # LlmAdapter: image prep, body build, HTTP retries, SSE stream
│   ├── wire.js       # DSH messages/tools/images → Responses API payload
│   ├── stream.js     # Responses SSE events → DSH StreamChunk
│   ├── metadata.js   # 15-field Vibe attribution metadata & platform probing
│   ├── config.js     # Real @deepseek-ai/schemastery Config schema
│   ├── dsh.js        # Host bindings (@deepseek-ai/dsh-llm & dsh-attachment) with test fallbacks
│   └── client.js     # DSH Settings UI section (credentials, models, image budgets, options)
├── locale/           # zh / en field labels
└── test/             # Offline unit/contract tests + live verification scripts
```

---

## License

[MIT](LICENSE)
