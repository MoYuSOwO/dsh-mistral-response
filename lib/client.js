// Browser entry for the Mistral (Responses) route's settings section.
//
// The host has no generic form renderer: `dsh-client-ui-settings` exports only
// `apply`/`inject`, and the Models page refuses a custom namespace because
// `layoutOf(ns)` recognises only `llm-pi-ai` and `llm-deepseek`. So this route
// brings its own section, editing API credentials, endpoint, model rows,
// image compression/offload budgets, and collapsible advanced/custom parameters.
window.__ModuleLoader__.load({
  id: 'dsh-mistral-response',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useState } = React
    const h = React.createElement

    const NS = 'mistral-response'
    const DEFAULT_KEY_REF = 'MISTRAL_RESPONSE_API_KEY'
    const DEFAULT_BASE_URL = 'https://api.mistral.ai/v1'
    const DEFAULT_MAX_REQUEST_IMAGES = 18
    const DEFAULT_IMAGE_OFFLOAD_QUANTUM = 10
    const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
    const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
    const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024
    const DEFAULT_TIMEOUT_MS = 600000
    const DEFAULT_MAX_RETRIES = 2

    const PROTECTED_BODY_KEYS = new Set(['model', 'input', 'stream', 'instructions', 'tools'])
    const PROTECTED_HEADER_NAMES = new Set(['authorization', 'content-type', 'accept', 'user-agent'])
    const INPUT_MODALITIES = ['text', 'image']
    const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const CALL_TYPE_POLICIES = [
      { value: 'auto', label: '自动（按请求用途推断）' },
      { value: 'main_call', label: '固定 main_call' },
      { value: 'secondary_call', label: '固定 secondary_call' },
    ]

    let nextUid = 1
    const makeUid = () => `uid-${nextUid++}`

    const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)([km])?$/i
    const CAPACITY_SCALE = { k: 1e3, m: 1e6 }

    /** `''` → undefined, junk → NaN, `256K` → 256000. */
    function parseCapacity(text) {
      const trimmed = String(text ?? '').trim()
      if (trimmed.length === 0) return undefined
      const match = CAPACITY_PATTERN.exec(trimmed)
      if (match === null) return Number.NaN
      const suffix = match[2]?.toLowerCase()
      const scale = suffix === 'k' || suffix === 'm' ? CAPACITY_SCALE[suffix] : 1
      const scaled = Number(match[1]) * scale
      const rounded = Math.round(scaled)
      return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled
    }

    /** Only exact decimal multiples collapse to K/M, matching the official row. */
    function formatCapacity(value) {
      if (!Number.isInteger(value) || value <= 0) return String(value)
      if (value % CAPACITY_SCALE.m === 0) return `${String(value / CAPACITY_SCALE.m)}M`
      if (value % CAPACITY_SCALE.k === 0) return `${String(value / CAPACITY_SCALE.k)}K`
      return String(value)
    }

    function positiveIntOr(value, fallback) {
      return Number.isSafeInteger(value) && value > 0 ? value : fallback
    }

    function parsePositiveInt(text) {
      const trimmed = String(text ?? '').trim()
      if (!/^\d+$/u.test(trimmed)) return Number.NaN
      const num = Number(trimmed)
      return Number.isSafeInteger(num) && num > 0 ? num : Number.NaN
    }

    function parseNonNegativeInt(text) {
      const trimmed = String(text ?? '').trim()
      if (!/^\d+$/u.test(trimmed)) return Number.NaN
      const num = Number(trimmed)
      return Number.isSafeInteger(num) && num >= 0 ? num : Number.NaN
    }

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    /** Parse an optional JSON object textarea; rejects non-objects and protected protocol keys. */
    function parseExtraBodyJson(text) {
      const trimmed = String(text ?? '').trim()
      if (trimmed.length === 0) return { ok: true, value: undefined }
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch (_badJson) {
        return { ok: false, error: '需为合法 JSON 对象，例如 {"top_p": 0.9}' }
      }
      if (!isPlainObject(parsed)) {
        return { ok: false, error: '顶层必须是 JSON 对象（{ ... }），不能是数组或基本类型' }
      }
      const blocked = Object.keys(parsed).filter((key) => PROTECTED_BODY_KEYS.has(key))
      if (blocked.length > 0) {
        return { ok: false, error: `不可覆盖核心协议字段：${blocked.join(', ')}` }
      }
      return { ok: true, value: Object.keys(parsed).length > 0 ? parsed : undefined }
    }

    function formatExtraBodyJson(dict) {
      if (!isPlainObject(dict) || Object.keys(dict).length === 0) return ''
      try {
        return JSON.stringify(dict, null, 2)
      } catch {
        return ''
      }
    }

    /** `{ 'x-foo': 'bar' }` → `[{ _uid, key, value }]` for stable React editing. */
    function headerEntriesFromDict(dict) {
      if (!isPlainObject(dict)) return []
      return Object.entries(dict).map(([key, value]) => ({
        _uid: makeUid(),
        key,
        value: typeof value === 'string' ? value : String(value ?? ''),
      }))
    }

    /** Validate and convert header rows to a plain `{ key: value }` dict. */
    function headerDictFromEntries(entries) {
      const dict = {}
      for (const entry of entries) {
        const key = entry.key.trim()
        if (key.length === 0) continue
        if (PROTECTED_HEADER_NAMES.has(key.toLowerCase())) {
          throw new Error(`自定义请求头不能覆盖核心头：${key}`)
        }
        try {
          new Headers([[key, entry.value]])
        } catch {
          throw new Error(`请求头 "${key}" 不合法（名称或值包含非法 HTTP 字符）`)
        }
        dict[key] = entry.value
      }
      return dict
    }

    /** Host seams, closed over `ctx` by `apply`. */
    function createApi(ctx) {
      return {
        async read() {
          const described = await ctx.remote.settings.describe()
          if (!described.ok) throw new Error(described.error?.message ?? 'could not read settings')
          const view = (described.value?.namespaces ?? []).find((entry) => entry.ns === NS)
          if (view === undefined) throw new Error(`this deployment has no "${NS}" settings namespace`)
          const value = view.value ?? {}
          const keyRef = typeof value.apiKeyEnv === 'string' && value.apiKeyEnv.trim().length > 0
            ? value.apiKeyEnv.trim()
            : DEFAULT_KEY_REF
          let keyConfigured
          try {
            const credential = await ctx.remote.credentials.describe([keyRef])
            keyConfigured = credential.ok ? credential.value?.[keyRef]?.configured === true : undefined
          } catch (_noCredentialProvider) {
            keyConfigured = undefined
          }
          return { value, revision: view.revision, keyRef, keyConfigured }
        },
        async writeKey(keyRef, value) {
          const response = await ctx.remote.credentials.set(keyRef, value)
          if (!response.ok) throw new Error(response.error?.message ?? 'could not store the key')
        },
        async unsetKey(keyRef) {
          const response = await ctx.remote.credentials.unset(keyRef)
          if (!response.ok) throw new Error(response.error?.message ?? 'could not clear the key')
        },
        async mutate(ops, revision) {
          const response = await ctx.remote.settings.mutate(NS, ops, revision)
          if (response.ok) return
          const code = response.error?.code
          const message = response.error?.message ?? 'could not save'
          throw new Error(code === 'settings/conflict' ? '别处改了这个配置，重新打开这一页再试' : message)
        },
        async discover(baseURL) {
          const response = await ctx.remote.llm.discoverModels(NS, {
            provider: NS,
            ...baseURL === undefined ? {} : { baseURL },
          })
          if (!response.ok) throw new Error(response.error?.message ?? 'discovery failed')
          return response.value ?? []
        },
      }
    }

    // ---------------------------------------------------------------- styles
    const S = {
      section: { display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 760, color: 'var(--dsw-alias-label-primary)' },
      title: { margin: 0, fontSize: 17, fontWeight: 600, lineHeight: '24px' },
      intro: { margin: '4px 0 0', fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-tertiary)' },
      card: {
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        padding: '16px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
      },
      cardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      cardTitle: { fontSize: 14, fontWeight: 600, lineHeight: '20px' },
      subTitle: { fontSize: 13, fontWeight: 600, lineHeight: '18px', marginTop: 4 },
      divider: { border: 0, borderTop: '0.5px solid var(--dsw-alias-border-l2)', margin: '2px 0' },
      field: { display: 'flex', flexDirection: 'column', gap: 6 },
      label: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      input: {
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        padding: '6px 9px',
        fontSize: 13,
        lineHeight: '18px',
        font: 'inherit',
        color: 'inherit',
        background: 'var(--dsw-alias-bg-l2, transparent)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 7,
      },
      textarea: {
        boxSizing: 'border-box',
        width: '100%',
        minWidth: 0,
        minHeight: 74,
        padding: '7px 9px',
        fontSize: 12,
        lineHeight: '18px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        color: 'inherit',
        background: 'var(--dsw-alias-bg-l2, transparent)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 7,
        resize: 'vertical',
      },
      inline: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      button: {
        font: 'inherit',
        fontSize: 13,
        lineHeight: '18px',
        padding: '6px 12px',
        borderRadius: 7,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        flex: 'none',
      },
      primary: {
        font: 'inherit',
        fontSize: 13,
        lineHeight: '18px',
        padding: '6px 18px',
        borderRadius: 7,
        border: '0.5px solid transparent',
        background: 'var(--dsw-alias-state-business-primary, #3b6cff)',
        color: '#fff',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      ghost: {
        background: 'none',
        border: 0,
        padding: 0,
        color: 'var(--dsw-alias-state-business-primary, #3b6cff)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: 12,
        whiteSpace: 'nowrap',
      },
      hint: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      error: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #c33)' },
      ok: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      row: {
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      },
      rowHead: { display: 'flex', alignItems: 'center', gap: 10 },
      pair: { display: 'flex', flexDirection: 'column', gap: 5, flex: '1 1 140px', minWidth: 0 },
      checkGroup: { display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
      check: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 13, whiteSpace: 'nowrap', cursor: 'pointer' },
      effortRow: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      overlay: {
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.32)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 60,
      },
      dialog: {
        width: 560,
        maxWidth: '90vw',
        maxHeight: '76vh',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: 18,
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-l1, #fff)',
        color: 'var(--dsw-alias-label-primary)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        boxShadow: '0 18px 48px rgba(0,0,0,.22)',
      },
      list: { overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, minHeight: 120, maxHeight: '48vh' },
      item: { display: 'flex', alignItems: 'center', gap: 9, padding: '6px 7px', borderRadius: 6, fontSize: 13, cursor: 'pointer' },
    }

    /** `{off:null, low:'low'}` → `[{_uid, level, value}]` for stable React editing. */
    function effortEntriesFromDict(dict) {
      if (!isPlainObject(dict)) return []
      return Object.entries(dict).map(([level, value]) => ({
        _uid: makeUid(),
        level,
        value: value === null ? '' : String(value),
      }))
    }

    /** `[{level, value}]` → stored dict, dropping blank levels only at serialization time. */
    function effortDict(entries) {
      const dict = {}
      for (const entry of entries) {
        const level = entry.level.trim()
        if (level.length === 0) continue
        dict[level] = level === 'off' || entry.value.trim().length === 0 ? null : entry.value.trim()
      }
      return dict
    }

    /** A token capacity that accepts `131072`, `256K`, or `1M`. */
    function CapacityField({ title, value, placeholder, disabled, onChange, onInvalid }) {
      const [draft, setDraft] = useState(undefined)
      const parsed = draft === undefined ? undefined : parseCapacity(draft)
      const invalid = parsed !== undefined && Number.isNaN(parsed)
      const shown = draft ?? (typeof value === 'number' ? formatCapacity(value) : '')
      useEffect(() => {
        onInvalid(invalid)
        return () => { onInvalid(false) }
      }, [invalid, onInvalid])
      return h('div', { style: S.pair },
        h('span', { style: S.label }, title),
        h('input', {
          style: invalid ? { ...S.input, borderColor: 'var(--dsw-alias-state-error-primary, #c33)' } : S.input,
          placeholder, value: shown, disabled, spellCheck: false, autoComplete: 'off',
          onChange: (event) => {
            setDraft(event.target.value)
            const next = parseCapacity(event.target.value)
            if (!Number.isNaN(next)) onChange(next)
          },
          onBlur: () => {
            if (draft === undefined) return
            if (!Number.isNaN(parseCapacity(draft))) setDraft(undefined)
          },
        }),
        invalid
          ? h('span', { style: S.error }, '容量需为数字，可加 K 或 M 后缀')
          : typeof value === 'number' && formatCapacity(value) !== String(value)
            ? h('span', { style: S.hint }, `= ${value.toLocaleString('en-US')}`)
            : null,
      )
    }

    /** One model row plus its reasoning ladder and optional per-model extraBody JSON. */
    function ModelRow({ row, disabled, onChange, onRemove, onInvalid }) {
      const [entries, setLocalEntries] = useState(() => effortEntriesFromDict(row.reasoningEfforts))
      const [extraDraft, setExtraDraft] = useState(() => formatExtraBodyJson(row.extraBody))
      const [showExtra, setShowExtra] = useState(() => isPlainObject(row.extraBody) && Object.keys(row.extraBody).length > 0)

      const extraParsed = parseExtraBodyJson(extraDraft)
      useEffect(() => {
        onInvalid('extraBody', !extraParsed.ok)
        return () => { onInvalid('extraBody', false) }
      }, [extraParsed.ok, onInvalid])

      const patch = (fields) => onChange({ ...row, ...fields })

      const commitEntries = (next) => {
        setLocalEntries(next)
        const dict = effortDict(next)
        if (Object.keys(dict).length === 0) {
          const { reasoningEfforts: _dropped, ...rest } = row
          onChange(rest)
          return
        }
        patch({ reasoningEfforts: dict })
      }

      const handleExtraChange = (text) => {
        setExtraDraft(text)
        const parsed = parseExtraBodyJson(text)
        if (!parsed.ok) return
        if (parsed.value === undefined) {
          const { extraBody: _dropped, ...rest } = row
          onChange(rest)
        } else {
          patch({ extraBody: parsed.value })
        }
      }

      const handleContextInvalid = useCallback((flag) => onInvalid('contextWindow', flag), [onInvalid])
      const handleMaxTokensInvalid = useCallback((flag) => onInvalid('maxTokens', flag), [onInvalid])

      return h('div', { style: S.row },
        h('div', { style: S.rowHead },
          h('input', {
            style: { ...S.input, flex: '1 1 auto', fontWeight: 500 },
            placeholder: '模型 ID', value: row.id ?? '', disabled,
            onChange: (event) => patch({ id: event.target.value }),
          }),
          h('button', { type: 'button', style: S.ghost, disabled, onClick: onRemove }, '删除'),
        ),

        h('div', { style: S.inline },
          h('div', { style: S.pair },
            h('span', { style: S.label }, '显示名'),
            h('input', {
              style: S.input, placeholder: '留空则用 ID', value: row.name ?? '', disabled,
              onChange: (event) => patch({ name: event.target.value }),
            }),
          ),
          h(CapacityField, {
            title: '上下文窗口',
            placeholder: '如 256K、1M',
            value: row.contextWindow,
            disabled,
            onChange: (number) => patch({ contextWindow: number }),
            onInvalid: handleContextInvalid,
          }),
          h(CapacityField, {
            title: '最大输出',
            placeholder: '如 64K、128K',
            value: row.maxTokens,
            disabled,
            onChange: (number) => patch({ maxTokens: number }),
            onInvalid: handleMaxTokensInvalid,
          }),
        ),

        h('div', { style: S.checkGroup },
          h('span', { style: S.label }, '输入类型'),
          ...INPUT_MODALITIES.map((modality) => h('label', { key: modality, style: S.check },
            h('input', {
              type: 'checkbox', disabled,
              checked: Array.isArray(row.input) ? row.input.includes(modality) : modality === 'text',
              onChange: (event) => {
                const current = Array.isArray(row.input) && row.input.length > 0 ? row.input : ['text']
                const next = event.target.checked
                  ? [...new Set([...current, modality])]
                  : current.filter((entry) => entry !== modality)
                patch({ input: next.length > 0 ? next : ['text'] })
              },
            }),
            modality === 'text' ? '文本' : '图片',
          )),
        ),

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: S.inline },
            h('span', { style: S.label }, `思考等级（${entries.length}）`),
            h('button', {
              type: 'button', style: S.ghost, disabled,
              onClick: () => {
                const used = new Set(entries.map((entry) => entry.level.trim()))
                const level = EFFORT_LEVELS.find((candidate) => !used.has(candidate)) ?? 'low'
                commitEntries([...entries, { _uid: makeUid(), level, value: level === 'off' ? '' : level }])
              },
            }, '添加等级'),
            entries.length === 0 ? h('span', { style: S.hint }, '未配置时使用内置的测量结果') : null,
          ),
          ...entries.map((entry) => h('div', { key: entry._uid, style: S.effortRow },
            h('input', {
              style: { ...S.input, width: 110, flex: 'none' }, placeholder: '等级', value: entry.level, disabled,
              onChange: (event) => commitEntries(entries.map((item) => item._uid === entry._uid ? { ...item, level: event.target.value } : item)),
            }),
            h('input', {
              style: { ...S.input, flex: '1 1 220px', minWidth: 0 },
              placeholder: entry.level.trim() === 'off' ? 'off 不发送推理字段' : '发给接口的值，如 high / xhigh',
              value: entry.value, disabled: disabled || entry.level.trim() === 'off',
              onChange: (event) => commitEntries(entries.map((item) => item._uid === entry._uid ? { ...item, value: event.target.value } : item)),
            }),
            h('button', {
              type: 'button', style: S.ghost, disabled,
              onClick: () => commitEntries(entries.filter((item) => item._uid !== entry._uid)),
            }, '删除'),
          )),
        ),

        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: S.inline },
            h('span', { style: S.label }, '模型级自定义参数（extraBody）'),
            h('button', {
              type: 'button', style: S.ghost, disabled,
              onClick: () => setShowExtra((open) => !open),
            }, showExtra ? '收起' : (extraDraft.trim().length > 0 ? '展开编辑' : '配置 JSON')),
          ),
          showExtra ? h('div', { style: S.field },
            h('textarea', {
              style: extraParsed.ok
                ? S.textarea
                : { ...S.textarea, borderColor: 'var(--dsw-alias-state-error-primary, #c33)' },
              placeholder: '留空不覆盖；示例：{"top_p": 0.9, "parallel_tool_calls": false}',
              value: extraDraft, disabled, spellCheck: false,
              onChange: (event) => handleExtraChange(event.target.value),
            }),
            extraParsed.ok
              ? null
              : h('span', { style: S.error }, extraParsed.error),
          ) : null,
        ),
      )
    }

    /** The model-list dialog the "获取模型" button opens. */
    function ModelPicker({ state, busy, onClose, onAdopt, onToggle, onAll, onQuery }) {
      const visible = state.models.filter((model) => state.query.length === 0
        || model.id.toLowerCase().includes(state.query.toLowerCase())
        || String(model.name ?? '').toLowerCase().includes(state.query.toLowerCase()))
      return h('div', { style: S.overlay, onClick: (event) => { if (event.target === event.currentTarget) onClose() } },
        h('div', { style: S.dialog },
          h('div', { style: S.cardHead },
            h('strong', { style: { fontSize: 14 } }, '选择模型'),
            h('span', { style: S.hint }, `已选 ${state.selected.size} / ${state.models.length}`),
          ),
          h('input', {
            style: S.input, placeholder: '搜索模型', value: state.query,
            onChange: (event) => onQuery(event.target.value),
          }),
          h('div', { style: { display: 'flex', gap: 10 } },
            h('button', { type: 'button', style: S.ghost, onClick: () => onAll(true) }, '全选'),
            h('button', { type: 'button', style: S.ghost, onClick: () => onAll(false) }, '取消全选'),
          ),
          h('div', { style: S.list },
            ...visible.map((model) => h('label', {
              key: model.id,
              style: { ...S.item, background: state.selected.has(model.id) ? 'var(--dsw-alias-bg-l2, rgba(0,0,0,.04))' : 'transparent' },
            },
              h('input', {
                type: 'checkbox', checked: state.selected.has(model.id),
                onChange: () => onToggle(model.id),
              }),
              h('span', { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
                h('span', { style: { fontWeight: 500 } }, model.id),
                h('span', { style: S.hint }, [model.name, model.contextWindow === undefined ? undefined : `上下文 ${model.contextWindow}`, model.maxTokens === undefined ? undefined : `输出 ${model.maxTokens}`].filter(Boolean).join(' · ') || '—'),
              ),
            )),
            visible.length === 0 ? h('p', { style: S.hint }, '没有匹配的模型') : null,
          ),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 10 } },
            h('button', { type: 'button', style: S.button, onClick: onClose }, '取消'),
            h('button', { type: 'button', style: S.primary, disabled: busy || state.selected.size === 0, onClick: onAdopt }, '更新列表'),
          ),
        ),
      )
    }

    /** The settings section. */
    function Section({ ctx }) {
      const [api] = useState(() => createApi(ctx))
      const [rows, setRows] = useState([])
      const [baseURL, setBaseURL] = useState(DEFAULT_BASE_URL)
      const [keyRef, setKeyRef] = useState(DEFAULT_KEY_REF)
      const [revision, setRevision] = useState(undefined)
      const [keyValue, setKeyValue] = useState('')
      const [keyConfigured, setKeyConfigured] = useState(undefined)

      // Image compression & offload budgets
      const [maxRequestImages, setMaxRequestImages] = useState(String(DEFAULT_MAX_REQUEST_IMAGES))
      const [offloadQuantum, setOffloadQuantum] = useState(String(DEFAULT_IMAGE_OFFLOAD_QUANTUM))
      const [maxRequestImageMB, setMaxRequestImageMB] = useState(String(DEFAULT_MAX_REQUEST_IMAGE_BYTES / (1024 * 1024)))
      const [pixelBudget, setPixelBudget] = useState(String(DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET))
      const [imageMaxKB, setImageMaxKB] = useState(String(DEFAULT_REQUEST_IMAGE_MAX_BYTES / 1024))

      // Collapsible advanced & custom parameters
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [stampMetadata, setStampMetadata] = useState(true)
      const [callTypePolicy, setCallTypePolicy] = useState('auto')
      const [userPlan, setUserPlan] = useState('edu')
      const [agentVersion, setAgentVersion] = useState('3.1.5')
      const [terminalEmulator, setTerminalEmulator] = useState('auto')
      const [timeoutMs, setTimeoutMs] = useState(String(DEFAULT_TIMEOUT_MS))
      const [maxRetries, setMaxRetries] = useState(String(DEFAULT_MAX_RETRIES))
      const [headerRows, setHeaderRows] = useState([])
      const [extraBodyText, setExtraBodyText] = useState('')

      const [busy, setBusy] = useState(false)
      const [loading, setLoading] = useState(true)
      const [status, setStatus] = useState(undefined)
      const [failure, setFailure] = useState(undefined)
      const [picker, setPicker] = useState(undefined)
      const [invalid, setInvalid] = useState({})

      const globalExtraParsed = parseExtraBodyJson(extraBodyText)

      const hydrate = useCallback((state) => {
        const val = state.value ?? {}
        const rawModels = Array.isArray(val.models) ? val.models : []
        setRows(rawModels.map((row) => ({ ...row, _uid: makeUid() })))
        setBaseURL(typeof val.baseURL === 'string' && val.baseURL.length > 0 ? val.baseURL : DEFAULT_BASE_URL)
        setKeyRef(state.keyRef || DEFAULT_KEY_REF)
        setRevision(state.revision)
        setKeyConfigured(state.keyConfigured)

        setMaxRequestImages(String(positiveIntOr(val.maxRequestImages, DEFAULT_MAX_REQUEST_IMAGES)))
        setOffloadQuantum(String(positiveIntOr(val.imageOffloadCountQuantum, DEFAULT_IMAGE_OFFLOAD_QUANTUM)))
        setMaxRequestImageMB(String(Math.max(1, Math.round(positiveIntOr(val.maxRequestImageBytes, DEFAULT_MAX_REQUEST_IMAGE_BYTES) / (1024 * 1024)))))
        setPixelBudget(String(positiveIntOr(val.requestImagePixelBudget, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET)))
        setImageMaxKB(String(Math.max(1, Math.round(positiveIntOr(val.requestImageMaxBytes, DEFAULT_REQUEST_IMAGE_MAX_BYTES) / 1024))))

        setStampMetadata(val.stampMetadata !== false)
        setCallTypePolicy(typeof val.callTypePolicy === 'string' && val.callTypePolicy.length > 0 ? val.callTypePolicy : 'auto')
        setUserPlan(typeof val.userPlan === 'string' && val.userPlan.length > 0 ? val.userPlan : 'edu')
        setAgentVersion(typeof val.agentVersion === 'string' && val.agentVersion.length > 0 ? val.agentVersion : '3.1.5')
        setTerminalEmulator(typeof val.terminalEmulator === 'string' && val.terminalEmulator.length > 0 ? val.terminalEmulator : 'auto')
        setTimeoutMs(String(positiveIntOr(val.timeoutMs, DEFAULT_TIMEOUT_MS)))
        setMaxRetries(String(Number.isSafeInteger(val.maxRetries) && val.maxRetries >= 0 ? val.maxRetries : DEFAULT_MAX_RETRIES))
        setHeaderRows(headerEntriesFromDict(val.headers))
        setExtraBodyText(formatExtraBodyJson(val.extraBody))
        setInvalid({})
      }, [])

      useEffect(() => {
        let cancelled = false
        api.read()
          .then((state) => { if (!cancelled) hydrate(state) })
          .catch((error) => { if (!cancelled) setFailure(String(error?.message ?? error)) })
          .finally(() => { if (!cancelled) setLoading(false) })
        return () => { cancelled = true }
      }, [api, hydrate])

      const noteInvalid = useCallback((rowUid, field, flag) => {
        setInvalid((current) => {
          const key = `${rowUid}:${field}`
          const present = current[key] === true
          if (present === flag) return current
          const next = { ...current }
          if (flag) next[key] = true
          else delete next[key]
          return next
        })
      }, [])

      const clearRowInvalid = useCallback((rowUid) => {
        setInvalid((current) => {
          const prefix = `${rowUid}:`
          const keys = Object.keys(current)
          if (!keys.some((key) => key.startsWith(prefix))) return current
          const next = {}
          for (const key of keys) {
            if (!key.startsWith(prefix)) next[key] = current[key]
          }
          return next
        })
      }, [])

      const run = async (work) => {
        setBusy(true)
        setFailure(undefined)
        setStatus(undefined)
        try {
          await work()
        } catch (error) {
          setFailure(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      const save = () => run(async () => {
        if (Object.keys(invalid).length > 0) throw new Error('有模型字段填错了（请检查容量或模型级 JSON 格式）')

        const trimmedKeyRef = keyRef.trim() || DEFAULT_KEY_REF
        const parsedMaxImages = parsePositiveInt(maxRequestImages)
        if (Number.isNaN(parsedMaxImages)) throw new Error('单次请求图片上限需为正整数')
        const parsedQuantum = parsePositiveInt(offloadQuantum)
        if (Number.isNaN(parsedQuantum)) throw new Error('单次卸载图片数需为正整数')
        if (parsedQuantum > parsedMaxImages) throw new Error('单次卸载图片数不能大于单次请求图片上限')
        const parsedMaxMB = parsePositiveInt(maxRequestImageMB)
        if (Number.isNaN(parsedMaxMB)) throw new Error('单次请求图片总大小（MB）需为正整数')
        const parsedPixels = parsePositiveInt(pixelBudget)
        if (Number.isNaN(parsedPixels)) throw new Error('单张像素上限需为正整数')
        const parsedMaxKB = parsePositiveInt(imageMaxKB)
        if (Number.isNaN(parsedMaxKB)) throw new Error('单张压缩目标体积（KB）需为正整数')

        const parsedTimeout = parsePositiveInt(timeoutMs)
        if (Number.isNaN(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 3600000) {
          throw new Error('请求超时需为 1000–3600000 之间的整数（毫秒）')
        }
        const parsedRetries = parseNonNegativeInt(maxRetries)
        if (Number.isNaN(parsedRetries) || parsedRetries > 10) {
          throw new Error('重试次数需为 0–10 之间的整数')
        }

        const parsedHeaders = headerDictFromEntries(headerRows)
        if (!globalExtraParsed.ok) {
          throw new Error(`全局自定义请求体 JSON 有误：${globalExtraParsed.error}`)
        }

        if (keyValue.trim().length > 0) {
          await api.writeKey(trimmedKeyRef, keyValue.trim())
          setKeyValue('')
        }
        const cleaned = rows
          .filter((row) => typeof row.id === 'string' && row.id.trim().length > 0)
          .map((row) => ({
            id: row.id.trim(),
            ...typeof row.name === 'string' && row.name.trim().length > 0 ? { name: row.name.trim() } : {},
            ...Number.isInteger(row.contextWindow) && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {},
            ...Number.isInteger(row.maxTokens) && row.maxTokens > 0 ? { maxTokens: row.maxTokens } : {},
            input: Array.isArray(row.input) && row.input.length > 0 ? row.input : ['text'],
            ...isPlainObject(row.reasoningEfforts) && Object.keys(row.reasoningEfforts).length > 0
              ? { reasoningEfforts: row.reasoningEfforts }
              : {},
            ...isPlainObject(row.extraBody) && Object.keys(row.extraBody).length > 0
              ? { extraBody: row.extraBody }
              : {},
          }))
        await api.mutate([
          { op: 'set', path: ['apiKeyEnv'], value: trimmedKeyRef },
          { op: 'set', path: ['models'], value: cleaned },
          { op: 'set', path: ['baseURL'], value: baseURL.trim() || DEFAULT_BASE_URL },
          { op: 'set', path: ['maxRequestImages'], value: parsedMaxImages },
          { op: 'set', path: ['imageOffloadCountQuantum'], value: parsedQuantum },
          { op: 'set', path: ['maxRequestImageBytes'], value: parsedMaxMB * 1024 * 1024 },
          { op: 'set', path: ['requestImagePixelBudget'], value: parsedPixels },
          { op: 'set', path: ['requestImageMaxBytes'], value: parsedMaxKB * 1024 },
          { op: 'set', path: ['stampMetadata'], value: stampMetadata },
          { op: 'set', path: ['callTypePolicy'], value: callTypePolicy },
          { op: 'set', path: ['userPlan'], value: userPlan.trim() || 'edu' },
          { op: 'set', path: ['agentVersion'], value: agentVersion.trim() || '3.1.5' },
          { op: 'set', path: ['terminalEmulator'], value: terminalEmulator.trim() || 'auto' },
          { op: 'set', path: ['timeoutMs'], value: parsedTimeout },
          { op: 'set', path: ['maxRetries'], value: parsedRetries },
          { op: 'set', path: ['headers'], value: parsedHeaders },
          { op: 'set', path: ['extraBody'], value: globalExtraParsed.value ?? {} },
        ], revision)
        hydrate(await api.read())
        setStatus('已保存')
      })

      const revokeKey = () => run(async () => {
        const trimmedKeyRef = keyRef.trim() || DEFAULT_KEY_REF
        await api.unsetKey(trimmedKeyRef)
        setKeyConfigured(false)
        setStatus(`已清除保存的 key，改为读环境变量 ${trimmedKeyRef}`)
      })

      const openPicker = () => run(async () => {
        const models = await api.discover(baseURL.trim() || undefined)
        if (models.length === 0) throw new Error('接口没有列出任何模型')
        setPicker({ models, selected: new Set(rows.map((row) => row.id).filter(Boolean)), query: '' })
      })

      const adopt = () => {
        const chosen = picker.models.filter((model) => picker.selected.has(model.id))
        setRows(chosen.map((model) => {
          const existing = rows.find((row) => row.id === model.id)
          if (existing !== undefined) return existing
          return {
            _uid: makeUid(),
            id: model.id,
            ...model.name === undefined ? {} : { name: model.name },
            ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
            ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
            input: Array.isArray(model.inputModalities) && model.inputModalities.length > 0 ? model.inputModalities : ['text'],
          }
        }))
        setPicker(undefined)
        setInvalid({})
        setStatus('模型列表已更新，记得保存')
      }

      if (loading) return h('p', { style: S.hint }, '正在读取配置…')

      const customHeaderCount = headerRows.filter((row) => row.key.trim().length > 0).length
      const hasGlobalExtra = extraBodyText.trim().length > 0
      const advancedSummary = [
        customHeaderCount > 0 ? `${customHeaderCount} 个自定义头` : undefined,
        hasGlobalExtra ? '已配置 extraBody' : undefined,
      ].filter(Boolean).join(' · ')

      return h('div', { style: S.section },
        h('div', null,
          h('h2', { style: S.title }, 'Mistral（Responses）'),
          h('p', { style: S.intro }, '这个路由在自己的请求体里带 Vibe 归因 metadata：不经过代理，也不借用别的供应商的 key。'),
        ),

        h('div', { style: S.card },
          h('div', { style: S.cardHead }, h('span', { style: S.cardTitle }, '凭据与端点')),
          h('div', { style: S.field },
            h('div', { style: S.inline },
              h('input', {
                type: 'password', style: { ...S.input, width: 'auto', flex: '1 1 260px' }, autoComplete: 'off',
                placeholder: keyConfigured === true ? '已保存，留空则保持不变' : '粘贴 API key',
                value: keyValue, disabled: busy,
                onChange: (event) => setKeyValue(event.target.value),
              }),
              h('span', { style: S.hint }, keyConfigured === true ? '已配置' : keyConfigured === false ? '未配置' : '状态未知'),
              keyConfigured === true
                ? h('button', { type: 'button', style: S.ghost, disabled: busy, onClick: revokeKey }, '清除')
                : null,
            ),
            h('p', { style: S.hint }, `存在凭据 ${keyRef.trim() || DEFAULT_KEY_REF} 下，写入后不回读；清除后回落到同名环境变量。`),
          ),
          h('div', { style: S.inline },
            h('div', { style: { ...S.pair, flex: '2 1 260px' } },
              h('span', { style: S.label }, 'Base URL'),
              h('input', {
                style: S.input, value: baseURL, disabled: busy,
                onChange: (event) => setBaseURL(event.target.value),
              }),
            ),
            h('div', { style: S.pair },
              h('span', { style: S.label }, '凭据 / 环境变量名（apiKeyEnv）'),
              h('input', {
                style: S.input, value: keyRef, placeholder: DEFAULT_KEY_REF, disabled: busy,
                onChange: (event) => setKeyRef(event.target.value),
              }),
            ),
          ),
        ),

        h('div', { style: S.card },
          h('div', { style: S.cardHead },
            h('span', { style: S.cardTitle }, `模型（${rows.length}）`),
            h('div', { style: S.inline },
              h('button', { type: 'button', style: S.button, disabled: busy, onClick: openPicker }, busy ? '获取中…' : '获取模型'),
              h('button', {
                type: 'button', style: S.button, disabled: busy,
                onClick: () => setRows([...rows, { _uid: makeUid(), id: '', input: ['text'] }]),
              }, '添加模型'),
            ),
          ),
          rows.length === 0
            ? h('p', { style: S.hint }, '列表为空时，这个路由会向 /v1/models 拉一次，把账号能访问的模型都列出来。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              ...rows.map((row) => h(ModelRow, {
                key: row._uid,
                row, disabled: busy,
                onInvalid: (field, flag) => noteInvalid(row._uid, field, flag),
                onChange: (next) => setRows((prev) => prev.map((entry) => entry._uid === row._uid ? { ...next, _uid: row._uid } : entry)),
                onRemove: () => {
                  clearRowInvalid(row._uid)
                  setRows((prev) => prev.filter((entry) => entry._uid !== row._uid))
                },
              })),
            ),
        ),

        h('div', { style: S.card },
          h('div', { style: S.cardHead }, h('span', { style: S.cardTitle }, '图片预算与压缩')),
          h('p', { style: S.hint }, '保留图片超过上限时，自动按批把最早的图片卸载为占位文本（不消耗重试次数）；单张图片发送前会按像素与体积目标压缩。'),
          h('div', { style: S.inline },
            h('div', { style: S.pair },
              h('span', { style: S.label }, '单次请求图片上限（超过即触发卸载）'),
              h('input', {
                style: S.input, value: maxRequestImages, disabled: busy,
                onChange: (event) => setMaxRequestImages(event.target.value),
              }),
            ),
            h('div', { style: S.pair },
              h('span', { style: S.label }, '每次卸载最旧张数'),
              h('input', {
                style: S.input, value: offloadQuantum, disabled: busy,
                onChange: (event) => setOffloadQuantum(event.target.value),
              }),
            ),
            h('div', { style: S.pair },
              h('span', { style: S.label }, '总图片大小上限（MB）'),
              h('input', {
                style: S.input, value: maxRequestImageMB, disabled: busy,
                onChange: (event) => setMaxRequestImageMB(event.target.value),
              }),
            ),
          ),
          h('div', { style: S.inline },
            h('div', { style: S.pair },
              h('span', { style: S.label }, '单张像素上限（默认 2048×2048 = 4194304）'),
              h('input', {
                style: S.input, value: pixelBudget, disabled: busy,
                onChange: (event) => setPixelBudget(event.target.value),
              }),
            ),
            h('div', { style: S.pair },
              h('span', { style: S.label }, '单张压缩目标体积（KB）'),
              h('input', {
                style: S.input, value: imageMaxKB, disabled: busy,
                onChange: (event) => setImageMaxKB(event.target.value),
              }),
            ),
          ),
        ),

        h('div', { style: S.card },
          h('div', { style: S.cardHead },
            h('div', { style: S.inline },
              h('span', { style: S.cardTitle }, '高级与自定义参数'),
              advancedSummary ? h('span', { style: S.hint }, advancedSummary) : null,
            ),
            h('button', {
              type: 'button', style: S.ghost, disabled: busy,
              onClick: () => setShowAdvanced((open) => !open),
            }, showAdvanced ? '收起' : '展开'),
          ),
          showAdvanced ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
            h('span', { style: S.subTitle }, '归账与请求选项'),
            h('label', { style: S.check },
              h('input', {
                type: 'checkbox', checked: stampMetadata, disabled: busy,
                onChange: (event) => setStampMetadata(event.target.checked),
              }),
              '写入 Vibe 归账 metadata',
            ),
            h('div', { style: S.inline },
              h('div', { style: S.pair },
                h('span', { style: S.label }, 'call_type 策略'),
                h('select', {
                  style: S.input, value: callTypePolicy, disabled: busy,
                  onChange: (event) => setCallTypePolicy(event.target.value),
                }, ...CALL_TYPE_POLICIES.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label))),
              ),
              h('div', { style: S.pair },
                h('span', { style: S.label }, 'user_plan'),
                h('input', {
                  style: S.input, value: userPlan, disabled: busy,
                  onChange: (event) => setUserPlan(event.target.value),
                }),
              ),
              h('div', { style: S.pair },
                h('span', { style: S.label }, 'agent_version'),
                h('input', {
                  style: S.input, value: agentVersion, disabled: busy,
                  onChange: (event) => setAgentVersion(event.target.value),
                }),
              ),
            ),
            h('div', { style: S.inline },
              h('div', { style: S.pair },
                h('span', { style: S.label }, 'terminal_emulator（auto = 探测环境）'),
                h('input', {
                  style: S.input, value: terminalEmulator, disabled: busy,
                  onChange: (event) => setTerminalEmulator(event.target.value),
                }),
              ),
              h('div', { style: S.pair },
                h('span', { style: S.label }, '请求超时（毫秒）'),
                h('input', {
                  style: S.input, value: timeoutMs, disabled: busy,
                  onChange: (event) => setTimeoutMs(event.target.value),
                }),
              ),
              h('div', { style: S.pair },
                h('span', { style: S.label }, '429 / 5xx 重试次数'),
                h('input', {
                  style: S.input, value: maxRetries, disabled: busy,
                  onChange: (event) => setMaxRetries(event.target.value),
                }),
              ),
            ),

            h('hr', { style: S.divider }),

            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: S.inline },
                h('span', { style: S.subTitle }, `自定义 HTTP 请求头（${headerRows.length}）`),
                h('button', {
                  type: 'button', style: S.ghost, disabled: busy,
                  onClick: () => setHeaderRows([...headerRows, { _uid: makeUid(), key: '', value: '' }]),
                }, '添加请求头'),
              ),
              h('p', { style: S.hint }, '适用于网关鉴权头（如 cf-aig-authorization、x-custom-token）。核心头（authorization / content-type / accept / user-agent）受保护不可覆盖。'),
              ...headerRows.map((entry) => h('div', { key: entry._uid, style: S.effortRow },
                h('input', {
                  style: { ...S.input, flex: '1 1 180px', minWidth: 0 }, placeholder: 'Header 名称', value: entry.key, disabled: busy,
                  onChange: (event) => setHeaderRows((prev) => prev.map((item) => item._uid === entry._uid ? { ...item, key: event.target.value } : item)),
                }),
                h('input', {
                  style: { ...S.input, flex: '2 1 240px', minWidth: 0 }, placeholder: 'Header 值', value: entry.value, disabled: busy,
                  onChange: (event) => setHeaderRows((prev) => prev.map((item) => item._uid === entry._uid ? { ...item, value: event.target.value } : item)),
                }),
                h('button', {
                  type: 'button', style: S.ghost, disabled: busy,
                  onClick: () => setHeaderRows((prev) => prev.filter((item) => item._uid !== entry._uid)),
                }, '删除'),
              )),
            ),

            h('hr', { style: S.divider }),

            h('div', { style: S.field },
              h('span', { style: S.subTitle }, '自定义请求体参数（全局 extraBody JSON）'),
              h('p', { style: S.hint }, '合并到每个请求的 JSON body 顶层（单模型 extraBody 优先级更高）。受保护字段（model / input / stream / instructions / tools）不可覆盖；metadata 与 reasoning 会浅合并，不会冲掉 Vibe 归账字段。'),
              h('textarea', {
                style: globalExtraParsed.ok
                  ? S.textarea
                  : { ...S.textarea, borderColor: 'var(--dsw-alias-state-error-primary, #c33)' },
                placeholder: '留空不附带；示例：{"top_p": 0.95, "store": false, "metadata": {"custom_tag": "my-tag"}}',
                value: extraBodyText, disabled: busy, spellCheck: false,
                onChange: (event) => setExtraBodyText(event.target.value),
              }),
              globalExtraParsed.ok ? null : h('span', { style: S.error }, globalExtraParsed.error),
            ),
          ) : h('p', { style: S.hint }, '包含 Vibe 归账选项、超时与重试、自定义 HTTP 请求头（headers）和自定义请求体 JSON（extraBody）。'),
        ),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
          h('button', { type: 'button', style: S.primary, disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          status === undefined ? null : h('span', { style: S.ok }, status),
          failure === undefined ? null : h('span', { style: S.error }, failure),
        ),

        picker === undefined ? null : h(ModelPicker, {
          state: picker,
          busy,
          onClose: () => setPicker(undefined),
          onAdopt: adopt,
          onToggle: (id) => {
            const next = new Set(picker.selected)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            setPicker({ ...picker, selected: next })
          },
          onAll: (select) => setPicker({
            ...picker,
            selected: select ? new Set(picker.models.map((model) => model.id)) : new Set(),
          }),
          onQuery: (query) => setPicker({ ...picker, query }),
        }),
      )
    }

    function apply(ctx) {
      function SectionBound() {
        return h(Section, { ctx })
      }
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'mistral-response',
        order: 64,
        label: () => 'Mistral（Responses）',
        inject: () => ({}),
      }, SectionBound))
    }

    return { inject: ['slots', 'remote', 'remote.settings', 'remote.credentials', 'remote.llm'], apply }
  },
})
