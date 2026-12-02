# dsh-mistral-response

[English](README.md) | 中文

面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的原生 LLM 路由插件：直连 Mistral `POST /v1/responses`，并在每次请求体中自动写入 Vibe 归账 `metadata`。

**无需代理、不占本地端口、无后台常驻进程**，且随 DSH 升级完全安全。

---

## 为什么要做这个插件

Mistral 扣减 **Vibe 额度** 还是 **API 额度**，唯一判定条件是请求体里的 `metadata` 字段：

| `body.metadata` | 扣减额度 |
|---|---|
| 包含 `call_type` 或 `call_source` 键（大小写不敏感） | **Vibe 额度** |
| 未携带这两个键 | **API 额度** |

HTTP 请求头与端点路径均不影响归账。DSH 内置的 `llm-pi-ai` 适配器只能配置请求头，没有暴露修改请求体的钩子（`onPayload` / `fetch`）。本插件直接注册一个原生 `dsh-llm` 适配器（`mistral-response`），自己组装请求体，从而在无代理的前提下完整打标。

---

## 核心特性

- **完整 Vibe 归账元数据**：按官方 Vibe CLI 的 15 字段形态写入 `metadata`（自动根据请求用途/轮次推断 `call_type`、`call_source: "vibe_code"`，并探测真实系统版本、架构与终端类型）。
- **独立 DSH 设置页（`lib/client.js`）**：在 DSH 设置里提供专属 **Mistral（Responses）** 页面，支持管理 API Key 与凭据名（`apiKeyEnv`）、Base URL、拉取/编辑模型列表与每个模型的思考等级映射、调整图片压缩/卸载预算，并在折叠的「高级与自定义参数」中配置自定义 HTTP 请求头（`headers`）和全局/单模型级 `extraBody` JSON。
- **原生图片附件、单图压缩与批量卸载**：
  - 接入 DSH 持久附件服务 `ctx.attachments.readImageRequest()`，发送前自动按 `requestImagePixelBudget`（默认 `2048×2048`）与 `requestImageMaxBytes`（默认 `1 MiB`）缩放压缩单张图片。
  - 对接 DSH 内置 `@deepseek-ai/dsh-compaction-image-offload`：当历史保留图片**超过 `maxRequestImages`（默认 `18` 张）**或 base64 总体积超过 `maxRequestImageBytes`（默认 `20 MiB`）时，自动抛出 `IMAGE_OFFLOAD_REQUIRED`，由 DSH 持久化卸载最旧的 `imageOffloadCountQuantum`（默认 **`10` 张**）为带只读路径的占位文本并无缝重试（不消耗重试次数）。
- **按模型区分思考强度（Reasoning Effort）**：按模型实测支持的 `reasoning.effort` 阶梯下发，也支持在设置页逐模型自定义映射。
- **完整工具调用与思考重放**：支持 `tools`、`parallel_tool_calls`、`function_call` / `function_call_output`（含工具返回图片），以及 `rs_...` 推理块重放。
- **精确用量统计与错误分类**：按 DSH 要求拆分未命中缓存输入、缓存读/写、推理 token；准确分类 `CONTEXT_WINDOW_EXCEEDED`（保证自动触发上下文压缩）、`AUTH`、`QUOTA`、`RATE_LIMIT`、`INVALID_REQUEST`、`SERVER` 和流式 `ABORTED`。
- **可中断指数退避重试**：对 `429` / `5xx` 遵循 `retry-after` 退避重试，且流式输出期间或重试等待期间均可立即响应中断。

---

## 环境要求

- Node.js `>= 20`
- DeepSeek Harness `>= 0.2.2-rc.5 < 0.3.0`

---

## 安装与启用

1. 直接克隆本仓库到 DSH profile 的 `node_modules` 目录：

```bash
git clone https://github.com/MoYuSOwO/dsh-mistral-response.git ~/.dsh/profiles/desktop/node_modules/dsh-mistral-response
```

（也可以克隆到任意目录后软链接过去，方便后续直接 `git pull` 更新；如果同时使用 `sdk` 或 `web` profile，同样软链接到对应 profile 的 `node_modules/` 即可。）

2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中注册插件：

```yaml
- insert:
    - id: mistral-response
      name: 'dsh-mistral-response'
```

3. 重启 DeepSeek Harness：
   - 设置侧边栏会出现 **Mistral（Responses）** 专属配置页；
   - 模型选择器中会出现 **Mistral (Responses)** 路由。

---

## 配置说明

### 1. API Key

本路由独立管理自己的凭据，**不会借用其他供应商的 `MISTRAL_API_KEY`**，也不会在 YAML 中明文存放 Key。解析优先级：

1. DSH 凭据库中由 `apiKeyEnv` 指定的条目（默认 `MISTRAL_RESPONSE_API_KEY`），推荐在设置页填写或执行：
   ```bash
   dsh credentials set MISTRAL_RESPONSE_API_KEY
   ```
2. 同名环境变量 `MISTRAL_RESPONSE_API_KEY`（或自定义的 `apiKeyEnv`）。

### 2. 配置项一览

所有字段均标记 `.volatile()`，保存后即时生效，无需重载插件：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `apiKeyEnv` | `MISTRAL_RESPONSE_API_KEY` | 凭据库名称与回落环境变量名 |
| `baseURL` | `https://api.mistral.ai/v1` | Mistral API 端点 |
| `models` | `[]` | 固定模型列表；留空时自动从 `GET /v1/models` 发现账号可用模型，每个模型支持可选单模型 `extraBody` |
| `maxRequestImages` | `18` | 单次请求最多保留图片张数；**超过该值（第 19 张）触发卸载** |
| `imageOffloadCountQuantum` | `10` | 超限时一次批量卸载最旧图片的张数（须 `<= maxRequestImages`） |
| `maxRequestImageBytes` | `20971520`（`20 MiB`） | 单次请求图片 base64 总字节上限 |
| `requestImagePixelBudget` | `4194304`（`2048×2048`） | 单张图片发送前的最大总像素上限 |
| `requestImageMaxBytes` | `1048576`（`1 MiB`） | 单张图片发送前的编码压缩目标字节数 |
| `stampMetadata` | `true` | 是否写入 Vibe 归账 metadata |
| `callTypePolicy` | `auto` | `auto`（按用途自动推断）/ `main_call` / `secondary_call` |
| `userPlan` | `edu` | `metadata.user_plan` 取值 |
| `agentVersion` | `3.1.5` | `metadata.agent_version` 与 `metadata.version` |
| `terminalEmulator` | `auto` | `auto` 自动探测环境；其他值固定写入 |
| `timeoutMs` | `600000` | 单次请求超时毫秒数（`1000`–`3600000`） |
| `maxRetries` | `2` | `429` / `5xx` / 网络错误重试次数（`0`–`10`） |
| `headers` | `{}` | 自定义 HTTP 请求头（适用于中转网关/代理）；核心头（`authorization` / `content-type` / `accept` / `user-agent`）受保护不可覆盖 |
| `extraBody` | `{}` | 合并到请求体顶层的自定义 JSON 参数（单模型 `models[].extraBody` 优先级高于全局）。核心协议字段（`model` / `input` / `stream` / `instructions` / `tools`）受保护不可覆盖；`metadata` 与 `reasoning` 浅合并，不会冲掉 Vibe 归账键和 `reasoning.effort` |

### 图片卸载规则示例

在默认配置 `maxRequestImages: 18`、`imageOffloadCountQuantum: 10` 下：

- 会话历史中保留 **1–18 张**图片时正常压缩并随请求发送；
- 当第 **19 张**图片进入请求时，适配器抛出 `IMAGE_OFFLOAD_REQUIRED`（`offloadImages: 10`）；
- DSH 自动把**最早的 10 张**图片永久替换为带只读路径的占位文本，并立即用剩余 **9 张**最新图片重发请求。

---

## 测试

### 离线单元测试与契约检查（无需 API Key）

```bash
npm test
```

包含：
- `test/unit.test.mjs`：错误分类、SSE（LF/CRLF/残帧）解析、流式中断与重试退避中断、`rs_...` 思考重放、图片压缩与「超 18 张卸 10 张」预算校验；
- `test/verify-contract.mjs`：对照 DSH `normalizeModelInfo()` 规则校验路由元信息契约。

### 真实接口实测（需提供 Mistral API Key）

```bash
export MISTRAL_RESPONSE_API_KEY="your-key"

node test/e2e.mjs                # 归账 A/B 对照实测（Vibe vs API 账本）
node test/verify-assembling.mjs  # 文本、推理与用量拼装实测
node test/verify-tools.mjs       # 函数调用实测
node test/verify-efforts.mjs     # 校验所有对外声明的思考强度均可被接口接受
```

---

## 目录结构

```text
.
├── lib/
│   ├── index.js      # Cordis 插件入口、路由与模型发现注册
│   ├── adapter.js    # LlmAdapter：图片预处理、组包、重试与 SSE 流解析
│   ├── wire.js       # DSH 消息/工具/图片 → Responses API 协议转换
│   ├── stream.js     # Responses SSE 事件 → DSH StreamChunk
│   ├── metadata.js   # 15 字段 Vibe 归账元数据与平台探测
│   ├── config.js     # 真实 @deepseek-ai/schemastery 配置定义
│   ├── dsh.js        # @deepseek-ai/dsh-llm 与 dsh-attachment 宿主绑定（含离线测试替身）
│   └── client.js     # DSH 前端设置页（凭据、模型、图片预算与归账选项）
├── locale/           # 中英文配置字段文案
└── test/             # 离线单元测试、契约测试与真实接口验证脚本
```

---

## 开源协议

[MIT](LICENSE)
