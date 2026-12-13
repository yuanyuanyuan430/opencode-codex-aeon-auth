import {
  DEFAULT_MODELS,
  ICON_DATA_URI,
  MAX_MODEL_CONTEXT_WINDOW,
  NPM_ANTHROPIC,
  NPM_CHAT,
  NPM_RESPONSES,
  PROVIDER_ID,
  GATEWAY_REQUEST,
  PROVIDER_NAME,
  VIRTUAL_IMAGE_MODELS,
  resolveDefaultReasoningEffort,
  resolveDefaultServiceTier,
} from "./lib/constants.mjs"
import {
  defaultCodexAuthPath,
  parseCodexAuthText,
  readLocalCodexAuth,
  refreshOAuthToken,
  resolveUpstreamCredential,
} from "./lib/auth.mjs"
import { AeonChildSessionManager, sessionAccountId } from "./lib/aeon/session.mjs"
import {
  listLiveModels,
  readAccountRateLimits,
} from "./lib/aeon-client.mjs"
import {
  buildModelsListResponse,
  executeImagesRequest,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")
const VIRTUAL_BASE_URL = "https://codex-cloud-backend.chatgpt.com/v1"

function readHeaderValue(init, input, name) {
  const lower = name.toLowerCase()
  const hdrs = init?.headers
  if (hdrs) {
    if (typeof hdrs.get === "function") {
      const v = hdrs.get(name)
      if (v != null) return v
    } else if (Array.isArray(hdrs)) {
      const hit = hdrs.find(([k]) => String(k).toLowerCase() === lower)
      if (hit) return String(hit[1])
    } else if (typeof hdrs === "object") {
      for (const [k, v] of Object.entries(hdrs)) {
        if (k.toLowerCase() === lower && v != null) return String(v)
      }
    }
  }
  if (input instanceof Request) {
    const v = input.headers.get(name)
    if (v != null) return v
  }
  return undefined
}

// Magpie's drawer matching only sends a plugin model to the Images API when
// the model itself speaks an OpenAI-compatible SDK (@ai-sdk/openai-compatible).
// A virtual image model that declares @ai-sdk/openai is hidden from
// Settings → Models → Images → Image generation even though its capabilities
// say it outputs images only. The plugin answers /images/generations itself
// for these models, so declaring chat-completions compatibility changes
// nothing about how the request is served — it only makes the model eligible
// for Magpie's image-model picker.
function modelNpm(m) {
  return m.imageOutput ? NPM_CHAT : NPM_RESPONSES
}

// Magpie reads a model's speed tiers (m.serviceTiers) to offer per-agent
// Fast / Ultrafast picks, as it does for its built-in Codex subscription.
// Magpie names Fast "priority"; the gateway then sends service_tier
// "priority" or "ultrafast", which normalizeServiceTier maps back.
const CODEX_WEBSITE = "https://chatgpt.com/codex"

export function magpieServiceTiers(m) {
  if (m?.imageOutput || !Array.isArray(m?.serviceTiers)) return []
  const out = []
  for (const t of m.serviceTiers) {
    const id = t === "fast" ? "priority" : t
    if ((id === "priority" || id === "ultrafast") && !out.includes(id)) out.push(id)
  }
  return out
}

// Codex Aeon turns run on the Codex Cloud backend and are not gated by the
// account's Codex (access-token) rate limits: a turn still answers with the
// weekly window at 100%. ReadAccountRateLimits only reports those Codex
// windows, so they are shown on the card but sent `aside`, which tells
// Magpie that using them up doesn't stop the account. Without it Magpie
// benches a working account until the window resets.
export function magpieUsageWindows(rl) {
  const windows = []
  for (const [win, fallbackMins] of [[rl?.primary, 300], [rl?.secondary, 10080]]) {
    if (!win) continue
    const mins = Number(win.windowDurationMins || fallbackMins)
    windows.push({
      name: formatWindowName(mins),
      used: Number(win.usedPercent || 0),
      resetsAt: win.resetsAt ? Number(win.resetsAt) : undefined,
      span: mins * 60,
      aside: true,
    })
  }
  return windows
}

function reasoningVariants(m) {
  const efforts = m.efforts || ["low", "medium", "high", "xhigh", "max"]
  return Object.fromEntries(efforts.map((e) => [e, e === "ultra" || e === "persistent" ? { reasoningEffort: e } : {}]))
}

function toConfigModel(m, { maxContextWindow = false } = {}) {
  const variants = reasoningVariants(m)
  return {
    id: m.id,
    name: m.name,
    reasoning: true,
    attachment: m.image !== false,
    tool_call: true,
    temperature: false,
    limit: {
      context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      output: m.output || 128000,
    },
    modalities: {
      input: m.image !== false ? ["text", "image"] : ["text"],
      // Image-generation models are picked by Magpie's drawer matching only
      // when the model declares images as its output. Keep them image-only:
      // a text+image declaration is treated as an ordinary chat model.
      output: m.imageOutput ? ["image"] : ["text"],
    },
    variants,
    serviceTiers: magpieServiceTiers(m),
    provider: {
      npm: modelNpm(m),
      api: VIRTUAL_BASE_URL,
    },
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

function toRuntimeModel(m, { maxContextWindow = false } = {}) {
  const variants = reasoningVariants(m)
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    name: m.name,
    api: {
      id: m.id,
      url: VIRTUAL_BASE_URL,
      npm: modelNpm(m),
    },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      output: m.output || 128000,
    },
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: m.image !== false,
      toolcall: true,
      input: { text: true, image: m.image !== false, audio: false, video: false, pdf: false },
      output: { text: !m.imageOutput, image: Boolean(m.imageOutput), audio: false, video: false, pdf: false },
      interleaved: false,
    },
    variants,
    serviceTiers: magpieServiceTiers(m),
    also: [NPM_CHAT, NPM_ANTHROPIC],
  }
}

export function hasUsableCredits(credits) {
  if (!credits?.hasCredits) return false
  if (credits.unlimited) return true
  const n = Number(credits.balance)
  return Number.isFinite(n) && n > 0
}

function formatPlanName(planType) {
  const s = String(planType || "").replace(/^PLAN_TYPE_/i, "").toLowerCase()
  if (!s) return ""
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function formatWindowName(mins) {
  const n = Number(mins)
  if (!Number.isFinite(n) || n <= 0) return "5h"
  if (n >= 1440) return `${Math.round(n / 1440)}d`
  if (n >= 60) return `${Math.round(n / 60)}h`
  return `${Math.round(n)}m`
}

function getBoolOption(magpie, key, fallback) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    if (typeof val === "boolean") return val
  } catch {}
  return fallback
}

async function importLocalCodexSignIn({ signal } = {}) {
  return {
    url: "",
    instructions: "Importing active Codex Desktop / CLI login from ~/.codex/auth.json…",
    method: "auto",
    async callback() {
      const authPath = defaultCodexAuthPath()
      const local = readLocalCodexAuth(authPath, { source: "codex-cli" }) || readLocalCodexAuth(authPath)
      if (!local) {
        return { type: "failed", error: `Not found: ${authPath}. Please sign in to Codex Desktop / CLI first.` }
      }
      // Verify the credential against codex-cloud-backend DiscoveryService/ListModels.
      try {
        await listLiveModels(local, { signal })
      } catch (err) {
        return { type: "failed", error: err?.message || String(err) }
      }
      return {
        type: "success",
        provider: PROVIDER_ID,
        access: local.accessToken,
        // Keep refresh empty for borrowed local logins so we never race/burn Codex Desktop's rotating refresh token.
        refresh: "",
        expires: local.expires || 0,
        accountId: local.email || local.accountId || "codex-local",
        metadata: {
          accountId: local.accountId,
          email: local.email,
          plan: local.plan,
          userId: local.userId || "",
          isFedramp: Boolean(local.isFedramp),
          idToken: local.idToken,
          source: local.source === "magpie-codex" ? "magpie-codex" : "codex-cli",
          authPath,
        },
      }
    },
  }
}

export async function CodexAeonPlugin({ client, magpie, directory, allowLocalFallback = true, fetchImpl, sessionManager = new AeonChildSessionManager() } = {}) {
  // Cache latest live model catalog from DiscoveryService/ListModels so option-based
  // default service_tier selection knows which models support ultrafast dynamically.
  const liveModelsCache = new Map()
  async function persistRefreshedAuth(oldAuth, cred) {
    if (!cred?.refreshed || !client?.auth?.set) return
    try {
      const md = oldAuth?.metadata && typeof oldAuth.metadata === "object" ? oldAuth.metadata : {}
      await client.auth.set({
        path: { id: PROVIDER_ID },
        body: {
          type: "oauth",
          access: cred.accessToken,
          refresh: cred.refreshToken || oldAuth?.refresh || "",
          expires: cred.expires || 0,
          accountId: cred.email || cred.accountId || oldAuth?.accountId || "",
          metadata: {
            ...md,
            accountId: cred.accountId || md.accountId || "",
            email: cred.email || md.email || "",
            plan: cred.plan || md.plan || "",
            userId: cred.userId || md.userId || "",
            isFedramp: Boolean(cred.isFedramp || md.isFedramp),
            idToken: cred.idToken || md.idToken || "",
          },
        },
      })
    } catch {}
  }

  const dispose = () => {
    sessionManager.destroy()
    liveModelsCache.clear()
  }
  return {
    dispose,
    event({ event }) {
      if (event?.type === "server.instance.disposed" && (!directory || directory === event.properties?.directory)) dispose()
    },
    auth: {
      provider: PROVIDER_ID,
      icon: ICON_DATA_URI,
      refreshLead: 5 * 60 * 1000,
      keepAlive: true,
      rotating: true,
      importFrom: "Codex auth.json (~/.codex/auth.json)",
      importFroms: {
        zh: "Codex 登录文件 (~/.codex/auth.json)",
        en: "Codex auth.json (~/.codex/auth.json)",
      },
      options: [
        {
          key: "ultrafast_mode",
          placement: "top",
          default: false,
          label: "Default Ultrafast mode (6.2-Sol)",
          labels: {
            zh: "默认开启 Ultrafast 极速模式 (6.2-Sol)",
            en: "Default Ultrafast mode (6.2-Sol)",
          },
          description:
            "Sends serviceTier='ultrafast' on supported models (e.g. gpt-6.2-sol) when the caller omits service_tier. Other models fall back to fast if Fast mode is on, otherwise default.",
          descriptions: {
            zh: "调用方未显式传入 service_tier 时，对支持 Ultrafast 的模型（如 gpt-6.2-sol）默认以 serviceTier='ultrafast' 发起请求；不支持的模型在开启 Fast 模式时自动回退为 fast，否则使用默认速度。",
          },
        },
        {
          key: "fast_mode",
          placement: "top",
          default: false,
          label: "Default Fast mode (service_tier='fast')",
          labels: {
            zh: "默认开启 Fast 加速模式 (service_tier='fast')",
            en: "Default Fast mode (service_tier='fast')",
          },
          description: "Sends serviceTier='fast' on aeon_child Prewarm and AddUserMessage when the caller does not specify service_tier.",
          descriptions: {
            zh: "调用方未显式传入 service_tier 时，默认以 serviceTier='fast' 发起请求（约 1.5x~2x 生成速度，部分模型会增加配额消耗）。",
          },
        },
        {
          key: "max_context_window",
          placement: "top",
          default: true,
          label: "Max context window (872K / 828K effective)",
          labels: {
            zh: "开启最大上下文窗口 (872K / 有效 828K)",
            en: "Max context window (872K / 828K effective)",
          },
          description: "Sends config.model_context_window=872000 on aeon_child Prewarm to unlock Codex Cloud's 872K (828.4K effective) maximum context window.",
          descriptions: {
            zh: "在 aeon_child Prewarm 中传入 config.model_context_window=872000，解锁 Codex Cloud 服务端最大 872K（95% 有效 828.4K）上下文窗口。",
          },
        },
        {
          key: "ultra_effort",
          default: false,
          label: "Highest supported default reasoning effort",
          labels: {
            zh: "默认使用模型支持的最高思考等级",
            en: "Highest supported default reasoning effort",
          },
          description: "Uses each model's highest supported effort when the caller does not specify it.",
          descriptions: {
            zh: "调用方未显式传入思考等级时，用模型支持的最高档（如 Ultra 或 Max）。",
          },
        },
        {
          key: "reasoning_summary",
          default: true,
          label: "Stream reasoning summary",
          labels: {
            zh: "流式输出思考摘要",
            en: "Stream reasoning summary",
          },
          description: "Requests auto reasoning summary deltas from ThreadService/Attach.",
          descriptions: {
            zh: "请求 AddUserMessage 返回自动思考摘要并通过 Attach 实时流式透传。",
          },
        },
        {
          key: "warm_thread_pool",
          default: true,
          label: "Prewarm standby aeon_child threads",
          labels: {
            zh: "预热空闲 aeon_child 线程（提速）",
            en: "Prewarm standby aeon_child threads",
          },
          description: "Keeps clean unused prewarmed aeon_child threads ready to cut first-token latency.",
          descriptions: {
            zh: "后台保持干净的未用 aeon_child 预热线程，显著降低首字延迟且零会话串扰。",
          },
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "Import local Codex login (~/.codex/auth.json)",
          labels: {
            zh: "一键导入本机 Codex 登录 (~/.codex/auth.json)",
            en: "Import local Codex login (~/.codex/auth.json)",
          },
          authorize: importLocalCodexSignIn,
        },
        {
          type: "api",
          label: "ChatGPT Access Token (JWT)",
          labels: {
            zh: "粘贴 ChatGPT Access Token (JWT)",
            en: "ChatGPT Access Token (JWT)",
          },
          placeholder: "eyJhbGciOiJSUzI1NiIs...",
        },
      ],

      async import(texts, { signal } = {}) {
        const results = []
        for (const text of texts) {
          try {
            const parsed = parseCodexAuthText(text, "imported auth.json")
            await listLiveModels(parsed, { signal, fetchImpl })
            results.push({
              type: "success",
              provider: PROVIDER_ID,
              access: parsed.accessToken,
              refresh: parsed.refreshToken || "",
              expires: parsed.expires || 0,
              accountId: parsed.email || parsed.accountId || "codex-imported",
              metadata: {
                accountId: parsed.accountId,
                email: parsed.email,
                plan: parsed.plan,
                userId: parsed.userId || "",
                isFedramp: Boolean(parsed.isFedramp),
                idToken: parsed.idToken,
                source: "import",
              },
            })
          } catch (err) {
            results.push({ type: "failed", error: err?.message || String(err) })
          }
        }
        return results
      },

      async refresh(auth) {
        if (!auth || auth.type !== "oauth") return undefined
        const md = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
        if (md.source === "codex-cli" || md.source === "magpie-codex") {
          try {
            const local = readLocalCodexAuth(md.authPath || defaultCodexAuthPath(), { source: md.source, accountId: md.accountId })
            if (local && local.accessToken && local.accessToken !== auth.access) {
              return {
                access: local.accessToken,
                refresh: "",
                expires: local.expires,
                accountId: local.email || local.accountId || auth.accountId,
                metadata: { ...md, accountId: local.accountId, email: local.email, plan: local.plan, userId: local.userId || md.userId || "", isFedramp: Boolean(local.isFedramp || md.isFedramp), idToken: local.idToken },
              }
            }
          } catch {}
          // Borrowed local login: never burn Codex Desktop / Magpie's rotating refresh token.
          return undefined
        }
        if (!auth.refresh) return undefined
        const next = await refreshOAuthToken(auth.refresh)
        return {
          access: next.accessToken,
          refresh: next.refreshToken,
          expires: next.expires,
          accountId: next.email || next.accountId || auth.accountId,
          metadata: { ...md, accountId: next.accountId || md.accountId, email: next.email || md.email, plan: next.plan || md.plan, userId: next.userId || md.userId || "", isFedramp: Boolean(next.isFedramp || md.isFedramp), idToken: next.idToken || md.idToken },
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const stored = await getAuth()
        const cred = await resolveUpstreamCredential(stored, { allowLocalFallback: false, signal, fetchImpl })
        if (!cred) return { error: "not signed in", signIn: "kept" }
        await persistRefreshedAuth(stored, cred)
        try {
          const rl = await readAccountRateLimits(cred, { signal, fetchImpl })
          if (!rl) return { user: cred.email || cred.accountId, plan: formatPlanName(cred.plan), windows: [], signIn: "kept" }
          const windows = magpieUsageWindows(rl)
          return {
            plan: formatPlanName(rl.planType || cred.plan),
            user: cred.email || cred.accountId || "",
            balance: rl.credits?.hasCredits ? String(rl.credits.balance ?? "0") : "",
            windows,
            signIn: "renewed",
          }
        } catch (err) {
          return {
            error: err?.message || String(err),
            signIn: err?.signIn || "kept",
          }
        }
      },

      async loader(getAuth) {
        const stored = await getAuth()
        const cred = await resolveUpstreamCredential(stored, { allowLocalFallback, fetchImpl })
        if (!cred) return {}
        await persistRefreshedAuth(stored, cred)

        return {
          baseURL: VIRTUAL_BASE_URL,
          apiKey: cred.accessToken,
          async fetch(input, init = {}) {
            const request = init[GATEWAY_REQUEST]
            const startTime = request?.startTime ?? performance.now()
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || ""
            const pathname = new URL(rawUrl, VIRTUAL_BASE_URL).pathname
            const method = (init.method || (input instanceof Request ? input.method : "POST")).toUpperCase()
            const signal = init.signal || (input instanceof Request ? input.signal : undefined)

            const freshStored = await getAuth()
            const liveCred = await resolveUpstreamCredential(freshStored, { allowLocalFallback, signal, fetchImpl })
            if (!liveCred) return Response.json({ error: { message: "Account credentials unavailable" } }, { status: 401 })
            await persistRefreshedAuth(freshStored, liveCred)

            const maxCtxEnabled = getBoolOption(magpie, "max_context_window", true)
            if (method === "GET" && /\/models\/?$/i.test(pathname)) {
              const live = await listLiveModels(liveCred, { signal, fetchImpl }).catch(() => [])
              signal?.throwIfAborted()
              if (live.length) liveModelsCache.set(sessionAccountId(liveCred), live)
              const base = live.length ? live : DEFAULT_MODELS
              const seen = new Set(base.map((m) => m.id))
              const virtual = VIRTUAL_IMAGE_MODELS.filter((m) => !seen.has(m.id))
              return Response.json(buildModelsListResponse([...base, ...virtual], { maxContextWindow: maxCtxEnabled }))
            }

            const isImagesGen = /\/images\/generations\/?$/i.test(pathname)
            const isImagesEdit = /\/images\/edits\/?$/i.test(pathname)
            const isImagesEndpoint = isImagesGen || isImagesEdit
            const contentType = String(readHeaderValue(init, input, "content-type") || "")
            const isMultipart = contentType.toLowerCase().includes("multipart/form-data")

            if (isImagesEndpoint && isMultipart) {
              let rawBody = init.body
              if (rawBody === undefined && input instanceof Request) {
                rawBody = Buffer.from(await input.arrayBuffer())
              }
              signal?.throwIfAborted()
              const imageRoute = String(readHeaderValue(init, input, "x-codex-image-route") || "auto").trim()
              const defaults = {
                defaultServiceTier: resolveDefaultServiceTier({
                  modelId: "gpt-image-2",
                  liveModels: liveModelsCache.get(sessionAccountId(liveCred)),
                  ultrafastMode: getBoolOption(magpie, "ultrafast_mode", false),
                  fastMode: getBoolOption(magpie, "fast_mode", false),
                }),
                headerServiceTier: readHeaderValue(init, input, "x-codex-service-tier"),
                imageRoute,
              }
              return executeImagesRequest(rawBody, liveCred, {
                contentType,
                isEdit: isImagesEdit,
                imageRoute,
                warmPool: getBoolOption(magpie, "warm_thread_pool", true),
                signal,
                defaults,
                sessionManager,
                fetchImpl,
                onComplete: request?.onComplete,
                startTime,
                onAdmissionStart: request?.onAdmissionStart,
              })
            }

            // A gateway request has already parsed the JSON for routing/debug. Keep
            // the original body available to other adapters, without parsing it twice here.
            let body = request?.parsedBody
            if (body === undefined) {
              let bodyText = ""
              if (typeof init.body === "string") bodyText = init.body
              else if (ArrayBuffer.isView(init.body)) {
                bodyText = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString("utf8")
              } else if (init.body instanceof ArrayBuffer) {
                bodyText = Buffer.from(init.body).toString("utf8")
              } else if (input instanceof Request) bodyText = await input.text()
              try {
                body = bodyText ? JSON.parse(bodyText) : {}
              } catch {
                return Response.json({ error: { message: "Invalid JSON request body", type: "invalid_request_error" } }, { status: 400 })
              }
            }
            signal?.throwIfAborted()

            if (!body || typeof body !== "object" || Array.isArray(body)) {
              return Response.json({ error: { message: "Expected a JSON object", type: "invalid_request_error" } }, { status: 400 })
            }

            const modelId = isImagesEndpoint ? body.model || "gpt-image-2" : body.model
            const liveModels = liveModelsCache.get(sessionAccountId(liveCred))
            const optionDefaultTier = resolveDefaultServiceTier({
              modelId, liveModels,
              ultrafastMode: getBoolOption(magpie, "ultrafast_mode", false),
              fastMode: getBoolOption(magpie, "fast_mode", false),
            })
            const defaults = {
              defaultEffort: resolveDefaultReasoningEffort({
                modelId, liveModels, ultraEffort: getBoolOption(magpie, "ultra_effort", false),
              }),
              headerEffort: readHeaderValue(init, input, "x-codex-reasoning-effort"),
              defaultServiceTier: optionDefaultTier,
              headerServiceTier: readHeaderValue(init, input, "x-codex-service-tier"),
              defaultContextWindow: maxCtxEnabled ? MAX_MODEL_CONTEXT_WINDOW : null,
              headerContextWindow: readHeaderValue(init, input, "x-codex-context-window"),
              imageRoute: String(readHeaderValue(init, input, "x-codex-image-route") || "auto").trim(),
              reasoningSummary: getBoolOption(magpie, "reasoning_summary", true),
              liveModels,
            }
            const warmPool = getBoolOption(magpie, "warm_thread_pool", true)
            // Usage reaches Magpie through each reply's own usage fields, which
            // the gateway records. magpie.usage is only for requests the plugin
            // sends on its own; calling it per turn would count turns twice.

            const onComplete = request?.onComplete
            const runWithCred = async (credToUse) => {
              if (isImagesEndpoint) {
                return executeImagesRequest(body, credToUse, {
                  contentType,
                  isEdit: isImagesEdit,
                  imageRoute: defaults.imageRoute,
                  warmPool,
                  signal,
                  defaults,
                  sessionManager,
                  fetchImpl,
                  onComplete,
                  startTime,
                  onAdmissionStart: request?.onAdmissionStart,
                })
              }

              let parsed
              if (/\/responses\/?$/i.test(pathname)) {
                parsed = parseResponsesRequest(body, defaults)
              } else if (/\/messages\/?$/i.test(pathname)) {
                parsed = parseAnthropicRequest(body, defaults)
              } else {
                parsed = parseChatRequest(body, defaults)
              }

              return executeProtocolRequest(parsed, credToUse, {
                warmPool,
                sessionManager,
                onComplete,
                startTime,
                replayHistory: request?.priorTurns,
                onAdmissionStart: request?.onAdmissionStart,
                fetchImpl,
                signal,
              })
            }

            const firstRes = await runWithCred(liveCred)
            if (firstRes?.status === 401 && liveCred.owned && liveCred.refreshToken && !signal?.aborted) {
              const renewed = await resolveUpstreamCredential(freshStored || stored, {
                allowLocalFallback: false,
                fetchImpl,
                signal,
                forceRefresh: true,
              }).catch(() => null)
              if (renewed?.accessToken && renewed.accessToken !== liveCred.accessToken) {
                await persistRefreshedAuth(freshStored || stored, renewed)
                return runWithCred(renewed)
              }
            }
            return firstRes
          },
        }
      },
    },

    async config(config) {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      const maxCtxEnabled = getBoolOption(magpie, "max_context_window", true)
      const defaultMap = Object.fromEntries(
        [...DEFAULT_MODELS, ...VIRTUAL_IMAGE_MODELS].map((m) => [m.id, toConfigModel(m, { maxContextWindow: maxCtxEnabled })]),
      )
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM_RESPONSES,
        api: VIRTUAL_BASE_URL,
        // Magpie links the provider card to this site; OpenCode doesn't know the key.
        ...(magpie ? { website: CODEX_WEBSITE } : {}),
        ...was,
        models: { ...defaultMap, ...(was.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        const maxCtxEnabled = getBoolOption(magpie, "max_context_window", true)
        const addVirtual = (map) => {
          for (const m of VIRTUAL_IMAGE_MODELS) {
            if (!map[m.id]) map[m.id] = toRuntimeModel(m, { maxContextWindow: maxCtxEnabled })
          }
          return map
        }
        const withVirtual = (models) =>
          addVirtual(Object.fromEntries(models.map((m) => [m.id, toRuntimeModel(m, { maxContextWindow: maxCtxEnabled })])))
        const cred = await resolveUpstreamCredential(auth, { allowLocalFallback: false, signal, fetchImpl }).catch(() => null)
        if (!cred) {
          if (Array.isArray(provider.models)) return withVirtual(provider.models)
          return addVirtual({ ...(provider?.models || {}) })
        }
        try {
          const live = await listLiveModels(cred, { signal, fetchImpl })
          if (live.length > 0) {
            liveModelsCache.set(sessionAccountId(cred), live)
            return withVirtual(live)
          }
        } catch (err) {
          const fallback = withVirtual(DEFAULT_MODELS)
          fallback[FELL_BACK] = true
          fallback[FELL_BACK_WHY] = err?.message || String(err)
          if (err?.signIn === "expired") throw err
          return fallback
        }
        const fallback = withVirtual(DEFAULT_MODELS)
        fallback[FELL_BACK] = true
        return fallback
      },
    },
  }
}

export default {
  id: PROVIDER_ID,
  server: CodexAeonPlugin,
}
