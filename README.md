dot羊毛测试api，若api不可用，说明该项目不可用

# (注:为防止爬虫，apikey最后一位多了一个1，手动删掉）

https://sub4api.com

sk-ac365b6b5fcd74fb4924713e87256f77aae189876d70e0224176f704ddade9b01


# opencode-codex-aeon-auth

> Forked & extended from [`hacksynth/opencode-codex-aeon-auth`](https://github.com/hacksynth/opencode-codex-aeon-auth).  
> [![Community: LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-blue)](https://linux.do) — 本开源项目链接并认可 [LINUX DO 社区] https://linux.do/t/topic/3332678

### 本仓库新增与修复内容（What's New in This Fork）

在保留原版 OpenCode / Magpie 纯插件全部能力的基础上，本仓库新增了独立 HTTP 网关与可视化 Web 控制台，并修复了 Codex CLI / Desktop 接入过程中的关键协议与线程复用问题：

1. **新增独立 HTTP 网关（[`gateway.mjs`](./gateway.mjs)）**
   - 无需依赖 OpenCode 或 Magpie 宿主，直接通过 `node gateway.mjs` 启动独立服务端，暴露标准 `/v1/models`、`/v1/responses`、`/v1/chat/completions`、`/v1/messages`、`/v1/images/generations` 接口。
   - **多 Access Token 账号与独立密钥隔离**：支持导入多个 `auth.json` / Access Token，每个账号自动绑定独立的专属调用 Key（`ocae_key_...`），使用对应 Key 调用时严格路由到其绑定的账号（彼此隔离、互不串号，支持单独启用/停用、轮换 Key 及管理员权限隔离）。
2. **新增 Web 管理控制台 UI（[`ui/`](./ui/)）与调用统计**
   - 内置可视化后台页面（默认 `http://127.0.0.1:14327/`），基于 `HttpOnly` Cookie 会话与 CSRF Token 防护。
   - 支持网页端**拖拽/选择上传 `auth.json`、粘贴 JSON 原文或 Access Token** 添加多账号并一键复制专属调用 Key、查看账户额度卡片、切换运行选项（`fast_mode`、`ultra_effort`、`reasoning_summary`、`warm_thread_pool`）及在线选择指定账号进行协议测试。
   - **用量与请求统计**：实时统计总请求数、成功率、平均耗时、Input / Cached / Output / Reasoning Tokens、按模型用量分布、按账号用量以及最近 100 条调用流水（支持网页端实时查看与清空）。
   - **请求错误日志**：自动记录并脱敏最近 100 条失败请求（HTTP 状态码、错误码、账号、模型与详情），支持网页端查看与清空排查问题。
3. **修复 Codex CLI / Desktop 读取文件等本地工具报“未选择执行环境”的 Bug**
   - 兼容解析 `POST /v1/responses` 请求体 `input` 中的 `type: "additional_tools"`（展开 `namespace` 与 `type: "custom"` 工具，如 `exec`），并支持无 `name` 的 `local_shell` / `shell` / `apply_patch` 工具与 `local_shell_call` 历史记录。
   - 为命名空间下命中云端内置名的工具注入强制路由提示，并在流式与非流式 `custom_tool_call` 响应中完整保留 `namespace` 字段，避免工具调用落入云端无环境沙盒导致报 `"No execution environment is selected"` / “未选择执行环境”。
4. **修复缓存线程 `unknown thread` (HTTP 400) 问题**
   - 当复用 `convThreads`、`standby` 预热池或 `previousResponseId` 链调用 `ThreadService/Attach` 在 `!admitted` 阶段遇到 `HTTP 400: unknown thread` / `thread not found` 时，自动清理失效缓存并回退到全新 `Prewarm` 线程重试。

[![CI](https://github.com/hacksynth/opencode-codex-aeon-auth/actions/workflows/ci.yml/badge.svg)](https://github.com/hacksynth/opencode-codex-aeon-auth/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Pure OpenCode (1.x & 2.x) and [Magpie](https://github.com/yetone/magpie) provider plugin for **Codex Aeon** — zero runtime dependencies, pure ESM (`Node >= 22` / `Bun`).

Bridges Codex Cloud App Server Backend (`https://codex-cloud-backend.chatgpt.com/grpc`) `aeon_child` streaming threads (`ThreadService/Prewarm` → `ThreadService/Attach` `application/x-ndjson` → `ThreadService/AddUserMessage` / `RespondServerRequest`) into native provider hooks supporting:

| Provider ID | Display Name | Primary Protocol | Also Supported |
| --- | --- | --- | --- |
| `codex-aeon` | `Codex Aeon` | `@ai-sdk/openai` (OpenAI Responses) | `@ai-sdk/openai-compatible`, `@ai-sdk/anthropic` |

The package exports `CodexAeonPlugin` from `./opencode.mjs` (for OpenCode 1.x and Magpie's plugin host) and bridges it through `./opencode2.mjs` (`exports["."]`) for OpenCode 2.x.

> **Disclaimer**: Independent community open-source plugin, unaffiliated with or endorsed by OpenAI. Use only with your own authorized account credentials in accordance with applicable terms of service.

---

## Signing In

- **Import local Codex login (`~/.codex/auth.json`)**: Reads the active Codex Desktop / CLI login (or Magpie's `codex` entry in `logins.json`) read-only and verifies it against `DiscoveryService/ListModels`. Borrowed local logins keep `refresh: ""` so the plugin **never spends or races another app's rotating `refresh_token`**.
- **ChatGPT Access Token (JWT)**: Paste an access token directly (`type: "api"`).
- **Import from file** (Magpie): Import one or more `auth.json` files directly. Owned imported OAuth tokens renew automatically via single-flight deduplicated OAuth refresh (`refreshLead: 5m`) and persist rotated refresh tokens back to Magpie / OpenCode storage.

OpenCode keeps credentials in `auth.json`; Magpie keeps them in `plugin-auth.json`.

---

## Installation

### Magpie

```bash
# From GitHub
magpie plugin add https://github.com/hacksynth/opencode-codex-aeon-auth

# Or from npm (once published)
magpie plugin add opencode-codex-aeon-auth

# Or from a local directory
magpie plugin add /path/to/opencode-codex-aeon-auth

# Sign in
magpie plugin login codex-aeon
```

### OpenCode (`opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-codex-aeon-auth"]
}
```

Then run `opencode auth login`.

---

## Models, Reasoning & Speed Tiers

- **Live Model Catalog**: Fetched from `DiscoveryService/ListModels` (falling back to the bundled catalog when offline), with reasoning effort variants (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`) and image input support.
- **Namespace-Preserving Tool Loop**: Full client tool-calling via `Prewarm.dynamicTools` + `Attach` `serverRequest.itemToolCall` + `ThreadService/RespondServerRequest` across OpenAI Responses `function_call` / `custom_tool_call`, OpenAI Chat `tool_calls`, and Anthropic `tool_use` (including parallel tool calls and automatic fallback replay if a parked cloud turn expires). Codex namespace/tool groups (e.g. `collaboration`, `mcp__codex_app`) stay namespaced end to end. Client tools and namespaces that collide with the backend's built-in names (e.g. `exec_command`, `apply_patch`, `shell`, `collaboration`) are registered under a `client_` alias and restored before they reach the client, so the model never calls the cloud sandbox's unusable built-in version. Freeform `custom` tools (e.g. `apply_patch`, `exec`) are bridged through a single `input` string field.
- **Context Safety**: Oversized tool results are capped head+tail (80K chars) with inline base64 images replaced by a marker, and old conversation history is compacted or trimmed to fit the model's context window with an explicit omission note instead of failing upstream with a context-length error.
- **Verified Windows**: The catalog and replay budget use the observed cloud windows: 475,000 tokens for 6.2-Sol, 6.1-Sol and 6.1-Terra; 258,400 for 6.2-Astra, 6-Astra, 6-Sol and 6-Luna. Instructions and reply headroom consume part of that window. An account's smaller live window takes precedence.
- **Large streamed results**: The reader scans received packets once and accounts for the existing per-record budget in UTF-8 bytes. Native SSE usage/error metrics come from the translator without reparsing the outgoing payload; third-party streams retain the wire observer.
- **Gateway Reliability**: Default routes can switch accounts when setup stalls before submission; running inference and active tool continuations are not cut short by this deadline. The selected model, effort, and requested tier are unchanged. Oversized image batches fail explicitly with HTTP 413 instead of losing any images; send smaller attachments or split the batch.
- **Hot Continuations**: A completed Responses turn can retain its live Attach for its next `previous_response_id` request, skipping Resume and Attach when still healthy. Cold recovery keeps a bounded, complete replay snapshot (including input images) and forks older response IDs onto a fresh thread. If a snapshot is unavailable after eviction or restart and the thread cannot be resumed, the client gets HTTP 404 with instructions to resend full history, not an answer from incomplete context.
- **Server-side Image Generation**: The cloud backend's built-in image tool surfaces as OpenAI Responses `image_generation_call` items (base64 `result` + `revised_prompt`), Chat Completions `message.images` data URLs, and Anthropic `image` content blocks, in both streaming and non-streaming modes. Later turns keep a lightweight image marker instead of replaying the image bytes.
- **Speed Tiers (`service_tier`)**: Supports `fast` (alias `priority`), `flex`, `ultrafast`, and `default` via request body `service_tier`, request header `X-Codex-Service-Tier`, or the Magpie `fast_mode` option. In Magpie each model also declares its tiers (`serviceTiers`: `priority`, `ultrafast`), so Fast / Ultrafast can be switched per model and per agent, as for the built-in Codex subscription.
- **Standby Prewarm Pool & Multi-turn Reuse**: Background standby threads isolated by account, model, `service_tier`, instructions, and tool schema signature cut cold-start latency on subsequent turns with zero cross-conversation leakage.
- **Quota Cards (Magpie)**: Reads the account's Codex rate-limit windows (`5h`, `7d`) and credits from `DiscoveryService/ReadAccountRateLimits` and shows them on the card. Aeon turns are not gated by these access-token windows (a turn still answers with the weekly window at 100%), so the windows are sent `aside: true`: display only, and Magpie keeps routing to the account.

---

## Magpie Provider Options

| Option | Default | Description |
| --- | --- | --- |
| `ultrafast_mode` | `false` | Default `serviceTier='ultrafast'` on supported models (e.g. `gpt-6.2-sol`) when the caller omits `service_tier`; falls back to `fast` if `fast_mode` is also on. |
| `fast_mode` | `false` | Default `serviceTier='fast'` when the caller omits `service_tier`. |
| `ultra_effort` | `false` | Use the model's highest supported reasoning effort (e.g. `ultra` or `max`) when unspecified. |
| `reasoning_summary` | `true` | Stream reasoning summary deltas from `ThreadService/Attach`. |
| `warm_thread_pool` | `true` | Prewarm standby `aeon_child` threads to reduce first-token latency. |

### Environment Variables

| Variable | Description |
| --- | --- |
| `CODEX_AUTH_PATH` / `CODEX_HOME` | Custom path for local Codex `auth.json`. |
| `MAGPIE_CONFIG_DIR` / `MAGPIE_LOGINS_PATH` | Custom Magpie config directory / `logins.json` path. |

---

## Development & Testing

Requires Node.js 22+; the plugin itself has no runtime dependencies (ESLint is a dev tool only). The suite mocks Codex Cloud, so it needs no account. Run `node bench/gateway-reliability.mjs` for a local, credential-free comparison of setup failover and statistics batching.

Two offline benchmarks isolate large streaming payloads. Given a clean previous checkout, run
`node bench/stream-frames.mjs --baseline /path/to/previous` for the parser and
`node bench/gateway-stream.mjs --baseline /path/to/previous` for complete localhost HTTP delivery with a fixed mock upstream.
Both alternate builds and verify the decoded output, including non-ASCII text. Neither measures internet or model latency.

```bash
npm ci
npm test            # Node
npm run test:bun    # Bun, which Magpie runs plugins on
npm run lint
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the code layout and release steps, [SECURITY.md](./SECURITY.md) for reporting issues, and [CHANGELOG.md](./CHANGELOG.md) for changes.

---

## Standalone HTTP Gateway & Web Console

In addition to functioning as a pure OpenCode / Magpie plugin, this fork includes a zero-dependency standalone HTTP gateway ([`gateway.mjs`](./gateway.mjs)) and Web Admin Console ([`ui/`](./ui/)):

```bash
# Start the HTTP gateway + Web UI (default: http://127.0.0.1:14327/)
node gateway.mjs
```

- **Endpoints**: `/v1/models`, `/v1/responses`, `/v1/chat/completions`, `/v1/messages`, `/v1/images/generations` (and `/health` for unauthenticated liveness checks).
- **Web UI**: Open `http://127.0.0.1:14327/` and sign in with the generated `GATEWAY_API_KEY` (stored with `0600` permissions in `GATEWAY_STATE_PATH`) to upload/paste `auth.json` or JWT tokens, inspect usage windows, toggle options (`fast_mode`, `ultra_effort`, `reasoning_summary`, `warm_thread_pool`), and run live protocol tests.
- **Gateway Environment Variables**:
  - `GATEWAY_HOST` (default `127.0.0.1`)
  - `GATEWAY_PORT` (default `14327`)
  - `GATEWAY_STATE_PATH` (default `~/.config/opencode-codex-aeon-auth/gateway-state.json`)
  - `GATEWAY_API_KEY` (optional override; auto-generated if unset)
  - `GATEWAY_SETUP_TIMEOUT_MS` (default `8000`; set to `0` to disable; only before admission when a healthy alternate account exists)

---

## License

[MIT](./LICENSE)
