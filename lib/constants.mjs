// Verified against local OpenAI.Codex build 26.1201.5006.0 (Release 26.1201.41126)
// and live probes against https://codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.

// Private metadata exchanged by the in-process gateway and provider fetch.
export const GATEWAY_REQUEST = Symbol("codex-aeon.gatewayRequest")
export const VISIBLE_OUTPUT = Symbol.for("codex-aeon.visibleOutput")
export const MODEL_CAPACITY = Symbol.for("codex-aeon.modelCapacity")

export function isModelCapacityError(message, code = "") {
  return /at capacity|try a different model/i.test(String(message || "")) || /(?:^|[^a-z])capacity(?:$|[^a-z])/i.test(String(code || ""))
}

export const PROVIDER_ID = "codex-aeon"
export const PROVIDER_NAME = "Codex Aeon"
export const DISPLAY_PREFIX = "Codex Aeon · "
export const LEGACY_DISPLAY_PREFIX = "ChatGPT Dot · "

export const ASB_BASE_URL = "https://codex-cloud-backend.chatgpt.com"
export const ASB_GRPC_URL = `${ASB_BASE_URL}/grpc`
export const CHATGPT_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// Native Codex direct image endpoints (independent 24h quota pool x-codex-active-limit: "imagegen_premium").
export const CHATGPT_CODEX_IMAGES_GEN_URL = "https://chatgpt.com/backend-api/codex/images/generations"
export const CHATGPT_CODEX_IMAGES_EDIT_URL = "https://chatgpt.com/backend-api/codex/images/edits"

// Verified in codex.exe binary (app-server-client / login auth):
export const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"

export const CODEX_ORIGINATOR = "Codex Desktop"
export const CODEX_PRODUCT_SKU = "codex"
export const CODEX_USER_AGENT = "Codex Desktop/26.1201.41126 (Windows; x86_64)"

// Transport limits mirrored from openai/codex codex-rs/cloud-client (lib.rs, turns.rs).
// Every unary RPC is bounded, including its response body.
export const ASB_RPC_TIMEOUT_MS = 150_000
// The model catalog is read on the host's config/usage path, so fail fast there.
export const ASB_MODEL_CATALOG_TIMEOUT_MS = 10_000
export const ASB_MODEL_CATALOG_MAX_BYTES = 1024 * 1024
// Codex Cloud forwards AddUserMessage through a 4 MiB boundary; reserve 256 KiB for the envelope.
// Attach is a long-lived NDJSON stream: bound only the wait for its response headers.
export const ASB_ATTACH_OPEN_TIMEOUT_MS = 30_000
// aeon_child threads are ephemeral (no ListTurns/ListItems backfill), so a dropped Attach stream is
// re-opened only before any output was relayed, and abandoned if it then stays silent this long.
export const ASB_ATTACH_RECOVERY_IDLE_MS = 120_000
export const ASB_MAX_IMAGE_MESSAGE_BYTES = 4 * 1024 * 1024 - 256 * 1024
// AddUserMessage submission modes (Steer = 1, Queue = 2, StartIfIdle = 3). Without a mode the
// backend steers into a turn that is still running, so always ask for a fresh turn.
export const ADD_USER_MESSAGE_MODE_START_IF_IDLE = 3
// AddUserMessage is idempotent per clientUserMessageId (a repeat returns ADMISSION_OUTCOME_DUPLICATE),
// so transient failures are retried with the same id.
export const ADD_USER_MESSAGE_RETRY_DELAYS_MS = Object.freeze([300, 900])
// Prewarm creates an unused ephemeral thread; retrying transient 502/503/504/network errors is side-effect free.
export const PREWARM_RETRY_DELAYS_MS = Object.freeze([300, 900])

export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const RPC_METHODS = Object.freeze({
  LIST_MODELS: "/oaiproto.codex_app_server_backend.DiscoveryService/ListModels",
  READ_RATE_LIMITS: "/oaiproto.codex_app_server_backend.DiscoveryService/ReadAccountRateLimits",
  PREWARM: "/oaiproto.codex_app_server_backend.ThreadService/Prewarm",
  RESUME: "/oaiproto.codex_app_server_backend.ThreadService/Resume",
  ATTACH: "/oaiproto.codex_app_server_backend.ThreadService/Attach",
  ADD_USER_MESSAGE: "/oaiproto.codex_app_server_backend.ThreadService/AddUserMessage",
  RESPOND_SERVER_REQUEST: "/oaiproto.codex_app_server_backend.ThreadService/RespondServerRequest",
  INTERRUPT_TURN: "/oaiproto.codex_app_server_backend.ThreadService/InterruptTurn",
  READ_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ReadThread",
  READ_ADMISSION_POLICY: "/oaiproto.codex_app_server_backend.ThreadService/ReadThreadAdmissionPolicy",
  LIST_THREADS: "/oaiproto.codex_app_server_backend.ThreadService/ListThreads",
  ARCHIVE_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ArchiveThread",
})

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]

// Verified from OpenAI.Codex 26.1201.5006.0 (app-server-host.js & ASB protobuf schemas)
// and live probes on codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.
export const VALID_SERVICE_TIERS = ["fast", "flex", "ultrafast"]

// Codex Cloud Prewarm config.model_context_window ceiling (872,000 -> 828,400 effective at 95%).
export const MAX_MODEL_CONTEXT_WINDOW = 872000

// Built-in Codex Cloud aeon_child tool and namespace names. Client tools sharing
// these identifiers are shadowed by the cloud sandbox (which has no execution
// environment) unless aliased before Prewarm. Keep this list in sync with the
// backend; aliasing a name the backend does not actually own is harmless.
export const LOCAL_TOOL_ALIAS_PREFIX = "client_"
export const CLOUD_BUILTIN_TOOL_NAMES = new Set([
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "wait_for_environment",
  "clock__curr_time",
  "image_gen__imagegen",
  "message_user__request_user_input",
  "exec",
  "wait",
  "request_user_input_async",
  "send_message_to_user_async",
  "spawn_agent",
  "send_message",
  "wait_agent",
  "list_agents",
  "interrupt_agent",
  "followup_task",
  "shell",
  "shell_command",
  "local_shell",
  "update_plan",
  "request_user_input",
  "send_input",
  "close_agent",
  "resume_agent",
])
export const CLOUD_BUILTIN_NAMESPACES = new Set(["functions", "collaboration", "image_gen"])

// Empty aeon_child turns consume ~11,200 cloud prompt tokens (cloud system
// prompt + built-in tools). A single tool output is capped head+tail so one
// giant result cannot exhaust the thread context on its own.
export const AEON_CLOUD_BASELINE_TOKENS = 12000
export const MAX_TOOL_OUTPUT_CHARS = 80000

// Model availability from ListModels; runtime windows from modelContextWindow
// on completed upstream turns (2026-12-10). Unprobed models retain a fallback.
const LONG_CONTEXT = 475000
const STANDARD_CONTEXT = 258400
export const DEFAULT_MODELS = Object.freeze([
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.3-Astra`,
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: [...VALID_EFFORTS],
    defaultEffort: "low",
    serviceTiers: ["fast"],
    family: "6.3",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.2-Sol`,
    context: LONG_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    serviceTiers: ["fast", "ultrafast"],
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.2-Astra`,
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    serviceTiers: ["fast"],
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    name: `${DISPLAY_PREFIX}GPT-6.1 Terra`,
    context: LONG_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.1",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.1-Sol`,
    context: LONG_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.1",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6-Sol",
    name: `${DISPLAY_PREFIX}GPT-6-Sol`,
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "medium",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    name: `${DISPLAY_PREFIX}GPT-6-Luna`,
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    name: `${DISPLAY_PREFIX}GPT-6-Astra`,
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    serviceTiers: ["fast"],
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    name: `${DISPLAY_PREFIX}GPT-5.6-Luna`,
    context: 272000,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    serviceTiers: ["fast"],
    family: "5.6",
    latest: true,
    image: true,
  },
])

export const DEFAULT_IMAGE_MODEL_ID = "gpt-image-2"
export const DEFAULT_IMAGE_BACKEND_MODEL = "gpt-6.2-astra"

// Virtual image models. The Codex client's imagegen tool calls the OpenAI
// Images API directly; Magpie's /v1/images/generations endpoint only routes a
// request if the model is registered by a provider. Primary calls go direct to
// /backend-api/codex/images/* with fallback to an Aeon text model that draws natively.
export const IMAGE_MODEL_ALIASES = Object.freeze({
  "gpt-image-2": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-2-codex": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-2.6": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-2.5": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-1.5": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-1": DEFAULT_IMAGE_BACKEND_MODEL,
  "gpt-image-1-mini": DEFAULT_IMAGE_BACKEND_MODEL,
})

export const VIRTUAL_IMAGE_MODELS = Object.freeze([
  {
    id: DEFAULT_IMAGE_MODEL_ID,
    displayName: "GPT Image 2",
    name: `${DISPLAY_PREFIX}GPT Image 2`,
    description: "Native Codex image generation & editing (direct gpt-image-2-codex + Codex Aeon fallback).",
    context: STANDARD_CONTEXT,
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultEffort: "high",
    family: "image",
    latest: false,
    image: true,
    imageOutput: true,
    backendModel: DEFAULT_IMAGE_BACKEND_MODEL,
  },
])

export function isImageGenerationModel(modelId) {
  const clean = stripProviderPrefix(modelId).toLowerCase()
  return Object.hasOwn(IMAGE_MODEL_ALIASES, clean) || VIRTUAL_IMAGE_MODELS.some((m) => m.id.toLowerCase() === clean)
}

export function resolveImageBackendModel(modelId) {
  const clean = stripProviderPrefix(modelId).toLowerCase()
  return IMAGE_MODEL_ALIASES[clean] || DEFAULT_IMAGE_BACKEND_MODEL
}

export function resolveUpstreamModel(modelId) {
  const clean = stripProviderPrefix(modelId)
  return IMAGE_MODEL_ALIASES[clean.toLowerCase()] || clean
}

export const ICON_DATA_URI =
  "data:image/svg+xml;base64," +
  "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj4" +
  "8cmVjdCB4PSI0IiB5PSI0IiB3aWR0aD0iOTIiIGhlaWdodD0iOTIiIHJ4PSIyMiIgZmlsbD0iIzE0MTgyNCIvPg" +
  "o8cGF0aCBkPSJNNTAgMjBMNzcgMzVWNjVMNTAgODBMIDIzIDY1VjM1WiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjOThhOGMwIiBzdHJva2Utd2lkdGg9IjUiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8cGF0aCBkPSJNMjMgMzVMNTAgNTBMNzcgMzVNNTAgNTBWODAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzYwYTVmYSIgc3Ryb2tlLXdpZHRoPSI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8Y2lyY2xlIGN4PSI1MCIgY3k9IjUwIiByPSI2IiBmaWxsPSIjZmZmZmZmIi8+PC9zdmc+"

export function normalizeEffort(raw, fallback = "medium") {
  if (!raw || typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (VALID_EFFORTS.includes(v)) return v
  if (v === "minimal" || v === "none" || v === "min") return "low"
  if (v === "standard") return "medium"
  if (v === "extended") return "high"
  if (v === "extra_high" || v === "extra-high" || v === "extrahigh" || v === "very_high") return "xhigh"
  if (v === "maximum") return "max"
  return fallback
}

export function mapThinkingBudgetToEffort(budgetTokens) {
  const n = Number(budgetTokens || 0)
  if (!Number.isFinite(n) || n <= 0) return "high"
  if (n <= 4096) return "low"
  if (n <= 12000) return "medium"
  if (n <= 24000) return "high"
  if (n <= 48000) return "xhigh"
  return "max"
}

export function clampEffortForModel(modelId, effort, liveModels = null) {
  const norm = normalizeEffort(effort, "medium")
  const id = resolveUpstreamModel(modelId).toLowerCase()
  const hit = findLiveModel(id, liveModels) ?? findStaticModel(id)
  if (!hit?.efforts?.length) return norm === "persistent" ? "ultra" : norm
  const supported = hit.efforts.map((e) => normalizeEffort(e, null)).filter(Boolean)
  if (supported.includes(norm)) return norm
  const targetIdx = VALID_EFFORTS.indexOf(norm)
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (supported.includes(VALID_EFFORTS[i])) return VALID_EFFORTS[i]
  }
  return norm === "persistent" || norm === "ultra" ? "max" : norm
}

export function normalizeServiceTier(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null) return null
  if (typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (!v) return fallback
  if (v === "default" || v === "standard" || v === "auto" || v === "none" || v === "off") return null
  if (v === "priority" || v === "fast") return "fast"
  if (v === "flex" || v === "ultrafast") return v
  return fallback
}

export function stripProviderPrefix(modelId) {
  if (!modelId || typeof modelId !== "string") return "gpt-6.2-sol"
  let m = modelId.trim()
  if (m.toLowerCase().startsWith(`${PROVIDER_ID}/`)) {
    m = m.slice(PROVIDER_ID.length + 1)
  }
  const prefix = [DISPLAY_PREFIX, LEGACY_DISPLAY_PREFIX].find((p) => m.startsWith(p))
  if (prefix) {
    const label = m.slice(prefix.length).trim()
    const hit = [...DEFAULT_MODELS, ...VIRTUAL_IMAGE_MODELS].find(
      (x) => x.displayName.toLowerCase() === label.toLowerCase(),
    )
    if (hit) return hit.id
  }
  return m || "gpt-6.2-sol"
}

/** Default context window advertised for a model, used for history budgeting. */
export function getModelContextWindow(modelId) {
  const upstreamId = resolveUpstreamModel(modelId).toLowerCase()
  return findStaticModel(upstreamId)?.context ?? 272000
}

export function getMaxModelContextWindow(modelId) {
  const upstreamId = resolveUpstreamModel(modelId).toLowerCase()
  return Number(findStaticModel(upstreamId)?.maxContext || MAX_MODEL_CONTEXT_WINDOW)
}

export function normalizeModelContextWindow(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null || raw === false || raw === 0) return null
  if (raw === true) return MAX_MODEL_CONTEXT_WINDOW
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase()
    if (!v) return fallback
    if (v === "default" || v === "standard" || v === "off" || v === "false" || v === "0" || v === "none") return null
    if (v === "max" || v === "872k" || v === "extended" || v === "true") return MAX_MODEL_CONTEXT_WINDOW
    const n = Number(v)
    if (Number.isFinite(n) && n >= 32000) {
      return Math.min(Math.floor(n), MAX_MODEL_CONTEXT_WINDOW)
    }
    return fallback
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return null
    if (raw >= 32000) return Math.min(Math.floor(raw), MAX_MODEL_CONTEXT_WINDOW)
  }
  return fallback
}

const findStaticModel = (id) => DEFAULT_MODELS.find((m) => m.id === id)

function findLiveModel(id, liveModels) {
  if (liveModels instanceof Map) {
    if (liveModels.has(id)) return liveModels.get(id)
    for (const [k, v] of liveModels) {
      if (String(k || v?.id || "").toLowerCase() === id) return v
    }
  } else if (Array.isArray(liveModels)) {
    return liveModels.find((m) => String(m?.id || "").toLowerCase() === id)
  }
}

/** Highest supported default when enabled. Explicit caller effort is parsed separately. */
export function resolveDefaultReasoningEffort({ modelId, ultraEffort = false, liveModels } = {}) {
  if (!ultraEffort) return "medium"
  const id = resolveUpstreamModel(modelId).toLowerCase()
  for (const model of [findLiveModel(id, liveModels), findStaticModel(id)]) {
    if (!Array.isArray(model?.efforts)) continue
    const efforts = new Set(model.efforts.map((e) => normalizeEffort(e, null)))
    const highest = VALID_EFFORTS.findLast((e) => efforts.has(e))
    if (highest) return highest
  }
  return "medium"
}

/** Unknown models default to Fast but never Ultrafast. */
export function getModelSupportedServiceTiers(modelId, liveModels = null) {
  const id = resolveUpstreamModel(modelId).toLowerCase()
  const hit = findLiveModel(id, liveModels) ?? findStaticModel(id)
  if (hit && Array.isArray(hit.serviceTiers) && hit.serviceTiers.length > 0) {
    const normalized = [...new Set(hit.serviceTiers.map((t) => normalizeServiceTier(t, null)).filter(Boolean))]
    if (normalized.length > 0) return normalized
  }
  return ["fast"]
}

export function modelSupportsServiceTier(modelId, tier, liveModels = null) {
  const normalized = normalizeServiceTier(tier, null)
  if (!normalized) return false
  return getModelSupportedServiceTiers(modelId, liveModels).includes(normalized)
}

/**
 * Resolves the fallback service_tier from plugin/gateway boolean options for a specific model:
 * - If ultrafastMode is on and the model supports "ultrafast" (e.g. gpt-6.2-sol), use "ultrafast".
 * - Otherwise, if fastMode is on and the model supports "fast", use "fast" (avoiding upstream
 *   downgrading an unsupported "ultrafast" request all the way down to "default").
 * - Otherwise return null (standard/default tier).
 */
export function resolveDefaultServiceTier({
  modelId,
  ultrafastMode = false,
  fastMode = false,
  liveModels = null,
} = {}) {
  if (ultrafastMode && modelSupportsServiceTier(modelId, "ultrafast", liveModels)) {
    return "ultrafast"
  }
  if (fastMode && modelSupportsServiceTier(modelId, "fast", liveModels)) {
    return "fast"
  }
  return null
}
