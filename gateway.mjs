import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Readable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import { CodexAeonPlugin } from "./index.mjs"
import { streamOutcomes } from "./lib/protocol/stream-outcome.mjs"
import { ReplayCache } from "./lib/aeon/replay-cache.mjs"
import { AeonChildSessionManager } from "./lib/aeon/session.mjs"
import { listLiveModels } from "./lib/aeon-client.mjs"
import { parseCodexAuthText, resolveUpstreamCredential } from "./lib/auth.mjs"
import { GATEWAY_REQUEST, MODEL_CAPACITY, PROVIDER_ID, VISIBLE_OUTPUT, isModelCapacityError, stripProviderPrefix } from "./lib/constants.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, "ui")

const DEFAULT_HOST = "127.0.0.1"
const DEFAULT_PORT = 14327
const MAX_BODY_BYTES = 32 * 1024 * 1024
const VIRTUAL_ORIGIN = "https://codex-cloud-backend.chatgpt.com"
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const LOGIN_RATE_LIMIT = { windowMs: 60_000, max: 20 }
const API_RATE_LIMIT = { windowMs: 60_000, max: 300 }
const MAX_RECENT_STATS = 100
const MAX_ERROR_LOGS = 100
function positiveEnvMs(name, fallback) {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback
}
const DEFAULT_SETUP_TIMEOUT_MS = 8_000
const DEFAULT_STATS_FLUSH_MS = 250
const ACCOUNT_COOLDOWN_MS = {
  401: positiveEnvMs("GATEWAY_COOLDOWN_401_MS", 300_000),
  429: positiveEnvMs("GATEWAY_COOLDOWN_429_MS", 60_000),
  502: positiveEnvMs("GATEWAY_COOLDOWN_503_MS", 30_000),
  503: positiveEnvMs("GATEWAY_COOLDOWN_503_MS", 30_000),
  504: positiveEnvMs("GATEWAY_COOLDOWN_503_MS", 30_000),
}
const MODEL_CAPACITY_COOLDOWN_MS = positiveEnvMs("GATEWAY_COOLDOWN_CAPACITY_MS", 10_000)
const STICKY_TTL_MS = 30 * 60 * 1000
const MAX_STICKY_ENTRIES = 1000
const SESSION_HEADERS = [
  "session_id", "session-id", "x-session-id", "x-codex-session-id",
  "x-opencode-session", "conversation_id", "thread-id",
]
const SESSION_COUNTERS = [
  "hotAttachHits", "convHotAttachHits", "chainHotAttachHits", "standbyHits", "standbyHotAttachHits", "convReuseHits",
  "overflowRecoveries", "ttftTotalMs", "ttftSamples", "setupTimeouts",
]

const CSP_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ")

const CSP_POLICY_EMBED = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
].join("; ")

const HEALTH_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'

function isLoopbackIp(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1"
}

function loopbackCorsHeaders(req) {
  const origin = String(req.headers.origin || "").trim()
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) {
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
  }
  return {}
}

const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": CSP_POLICY,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cache-Control": "no-store",
})

const UI_ASSETS = Object.freeze({
  "/": { file: path.join(UI_DIR, "index.html"), contentType: "text/html; charset=utf-8" },
  "/ui/index.html": { file: path.join(UI_DIR, "index.html"), contentType: "text/html; charset=utf-8" },
  "/ui/app.css": { file: path.join(UI_DIR, "app.css"), contentType: "text/css; charset=utf-8" },
  "/ui/app.js": { file: path.join(UI_DIR, "app.js"), contentType: "application/javascript; charset=utf-8" },
})

export function defaultStatePath() {
  if (process.env.GATEWAY_STATE_PATH?.trim()) {
    return path.resolve(process.env.GATEWAY_STATE_PATH.trim())
  }
  return path.join(os.homedir(), ".config", "opencode-codex-aeon-auth", "gateway-state.json")
}

export function generateApiKey(prefix = "ocae") {
  return `${prefix}_${crypto.randomBytes(24).toString("hex")}`
}

export function maskSecret(secret) {
  const s = String(secret || "")
  if (s.length <= 10) return s ? `${s.slice(0, 3)}...` : ""
  return `${s.slice(0, 6)}...${s.slice(-4)}`
}

export function maskEmail(email) {
  const s = String(email || "").trim()
  const at = s.indexOf("@")
  if (at <= 0) return s ? "***" : ""
  const local = s.slice(0, at)
  const domain = s.slice(at + 1)
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)
  return `${visible}***@${domain}`
}

export function sanitizeErrorMessage(raw) {
  let s = String(raw || "").trim()
  if (!s) return ""
  s = s.replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [REDACTED]")
  s = s.replace(/\b(ocae_(?:key_)?[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_KEY]")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{4,})?/g, "[REDACTED_JWT]")
  return s.slice(0, 600)
}

function constantTimeMatch(provided, expected) {
  if (!provided || !expected || typeof provided !== "string" || typeof expected !== "string") {
    return false
  }
  const a = crypto.createHash("sha256").update(provided, "utf8").digest()
  const b = crypto.createHash("sha256").update(expected, "utf8").digest()
  return crypto.timingSafeEqual(a, b)
}

function parseBoolEnv(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw === "") return fallback
  const v = String(raw).trim().toLowerCase()
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true
  if (v === "0" || v === "false" || v === "no" || v === "off") return false
  return fallback
}

function normalizeModelKey(model) {
  const raw = String(model || "").trim()
  if (!raw) return ""
  return stripProviderPrefix(raw).toLowerCase()
}

function cleanSessionToken(val) {
  if (typeof val !== "string") return ""
  const s = val.trim()
  return s && s.length <= 256 ? s : ""
}

function extractSessionKey(req, parsedBody) {
  const fromBody = cleanSessionToken(parsedBody?.prompt_cache_key)
    || cleanSessionToken(parsedBody?.client_metadata?.session_id)
    || cleanSessionToken(parsedBody?.client_metadata?.thread_id)
    || cleanSessionToken(parsedBody?.metadata?.user_id)
  if (fromBody) return fromBody
  const headers = req?.headers
  if (headers && typeof headers === "object") {
    for (const name of SESSION_HEADERS) {
      const hit = cleanSessionToken(headers[name])
      if (hit) return hit
    }
  }
  return ""
}

function extractTrailingToolCallIds(parsedBody) {
  const ids = []
  if (!parsedBody || typeof parsedBody !== "object") return ids
  if (Array.isArray(parsedBody.input)) {
    for (let i = parsedBody.input.length - 1; i >= 0; i--) {
      const item = parsedBody.input[i]
      if (!item || typeof item !== "object") continue
      if ((item.type === "function_call_output" || item.type === "custom_tool_call_output") && typeof item.call_id === "string" && item.call_id.trim()) {
        ids.push(item.call_id.trim())
      } else if (ids.length > 0) {
        break
      }
    }
  } else if (Array.isArray(parsedBody.messages)) {
    for (let i = parsedBody.messages.length - 1; i >= 0; i--) {
      const msg = parsedBody.messages[i]
      if (!msg || typeof msg !== "object") continue
      if (msg.role === "tool" && typeof msg.tool_call_id === "string" && msg.tool_call_id.trim()) {
        ids.push(msg.tool_call_id.trim())
      } else if (msg.role === "user" && Array.isArray(msg.content)) {
        for (let j = msg.content.length - 1; j >= 0; j--) {
          const blk = msg.content[j]
          if (blk?.type === "tool_result" && typeof blk.tool_use_id === "string" && blk.tool_use_id.trim()) {
            ids.push(blk.tool_use_id.trim())
          }
        }
        break
      } else {
        break
      }
    }
  }
  return ids
}

function setBoundedSticky(map, key, account, maxSize) {
  if (!key || !account) return
  const now = Date.now()
  map.delete(key)
  map.set(key, { account, updatedAt: now })
  if (map.size > maxSize) {
    for (const [k, v] of map) {
      if (now - v.updatedAt > STICKY_TTL_MS || map.size > maxSize) map.delete(k)
      if (map.size <= maxSize) break
    }
  }
}

function emptyAccountStats() {
  return {
    totalRequests: 0,
    successRequests: 0,
    errorRequests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    lastUsedAt: null,
    lastModel: "",
    lastError: "",
  }
}

function emptyGlobalStats() {
  return {
    totalRequests: 0,
    successRequests: 0,
    errorRequests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    failoverCount: 0,
    byModel: Object.create(null),
    recent: [],
    errorLogs: [],
  }
}

function normalizeUsageNumbers(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    }
  }
  const inputTokens = Number(raw.input_tokens ?? raw.prompt_tokens ?? raw.inputTokens ?? 0) || 0
  const cachedInputTokens =
    Number(
      raw.input_tokens_details?.cached_tokens ??
        raw.prompt_tokens_details?.cached_tokens ??
        raw.cache_read_input_tokens ??
        raw.cachedInputTokens ??
        0,
    ) || 0
  const outputTokens = Number(raw.output_tokens ?? raw.completion_tokens ?? raw.outputTokens ?? 0) || 0
  const reasoningOutputTokens =
    Number(
      raw.output_tokens_details?.reasoning_tokens ??
        raw.completion_tokens_details?.reasoning_tokens ??
        raw.reasoningOutputTokens ??
        0,
    ) || 0
  const totalTokens = Number(raw.total_tokens ?? raw.totalTokens ?? inputTokens + outputTokens) || 0
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  }
}

class SlidingWindowRateLimiter {
  constructor({ windowMs, max, maxEntries = 2000 }) {
    this.windowMs = windowMs
    this.max = max
    this.maxEntries = maxEntries
    this.buckets = new Map()
  }

  consume(key) {
    const now = Date.now()
    if (this.buckets.size > this.maxEntries) {
      for (const [k, entry] of this.buckets) {
        if (entry.resetAt <= now) this.buckets.delete(k)
      }
      if (this.buckets.size > this.maxEntries) this.buckets.clear()
    }
    let entry = this.buckets.get(key)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs }
      this.buckets.set(key, entry)
    }
    entry.count += 1
    if (entry.count > this.max) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) }
    }
    return { allowed: true, retryAfterSec: 0 }
  }
}

class SessionManager {
  constructor(ttlMs = SESSION_TTL_MS) {
    this.ttlMs = ttlMs
    this.sessions = new Map()
  }

  _prune() {
    const now = Date.now()
    for (const [id, sess] of this.sessions) {
      if (sess.expiresAt <= now) this.sessions.delete(id)
    }
  }

  create() {
    this._prune()
    const id = crypto.randomBytes(32).toString("hex")
    const csrfToken = crypto.randomBytes(24).toString("hex")
    const expiresAt = Date.now() + this.ttlMs
    const sess = { id, csrfToken, expiresAt }
    this.sessions.set(id, sess)
    return sess
  }

  get(id) {
    if (!id || typeof id !== "string") return null
    const sess = this.sessions.get(id)
    if (!sess) return null
    if (sess.expiresAt <= Date.now()) {
      this.sessions.delete(id)
      return null
    }
    return sess
  }

  destroy(id) {
    if (id) this.sessions.delete(id)
  }
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase()
  return proto === "https"
}

function parseCookies(req) {
  const raw = req.headers.cookie
  const out = Object.create(null)
  if (!raw || typeof raw !== "string") return out
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k && v) out[k] = v
  }
  return out
}

function buildSessionCookie(req, value, maxAgeSec) {
  const https = isHttpsRequest(req)
  const name = https ? "__Host-ocae_sid" : "ocae_sid"
  const attrs = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSec}`,
  ]
  if (https) {
    attrs.push("Secure")
  }
  // TODO(security): when accessed directly over HTTP (without TLS reverse proxy), browsers reject Secure cookies;
  // deploy behind an HTTPS reverse proxy in production so __Host- + Secure is always enforced.
  return attrs.join("; ")
}

function getSessionCookieValue(req) {
  const cookies = parseCookies(req)
  return cookies["__Host-ocae_sid"] || cookies.ocae_sid || ""
}

function getClientIp(req) {
  return String(req.socket?.remoteAddress || "unknown")
}

function summarizeIncomingPayload(targetPath, body) {
  if (!body || typeof body !== "object") return { path: targetPath }
  const extraTools = Array.isArray(body.input)
    ? body.input.filter((it) => it && it.type === "additional_tools").flatMap((it) => (Array.isArray(it.tools) ? it.tools : [it]))
    : []
  const rawTools = [...(Array.isArray(body.tools) ? body.tools : []), ...extraTools]
  const tools = rawTools.slice(0, 60).map((t) => {
    if (!t || typeof t !== "object") return { type: typeof t }
    if (Array.isArray(t.tools)) {
      return {
        type: t.type || "namespace",
        name: String(t.name || ""),
        children: t.tools.slice(0, 20).map((c) => String(c?.name || c?.function?.name || c?.type || "")),
      }
    }
    return {
      type: String(t.type || ""),
      name: String(t.name || t.function?.name || ""),
      hasParams: Boolean(t.parameters || t.input_schema || t.function?.parameters),
    }
  })

  const inputItems = Array.isArray(body.input)
    ? body.input.slice(0, 40).map((it) => ({
        type: String(it?.type || ""),
        role: String(it?.role || ""),
        name: String(it?.name || ""),
      }))
    : Array.isArray(body.messages)
      ? body.messages.slice(0, 40).map((m) => ({
          role: String(m?.role || ""),
          contentTypes: Array.isArray(m?.content) ? m.content.map((p) => String(p?.type || typeof p)) : [typeof m?.content],
        }))
      : [{ type: typeof body.input }]

  return {
    at: new Date().toISOString(),
    path: targetPath,
    model: String(body.model || ""),
    stream: body.stream === true,
    hasInstructions: Boolean(body.instructions || body.system),
    previousResponseId: Boolean(body.previous_response_id),
    toolChoice: body.tool_choice ?? null,
    toolCount: rawTools.length,
    tools,
    inputItems,
  }
}

export class GatewayStateStore {
  constructor(filePath = defaultStatePath(), { apiKeyOverride = "", statsFlushMs = 0 } = {}) {
    this.filePath = path.resolve(filePath)
    this.apiKeyOverride = String(apiKeyOverride || "").trim()
    this.statsFlushMs = statsFlushMs
    this.statsTimer = null
    this.state = this._load()
  }

  _normalizeAccount(raw) {
    if (!raw || typeof raw !== "object") return null
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : crypto.randomUUID()
    const callerKey =
      typeof raw.callerKey === "string" && raw.callerKey.trim() ? raw.callerKey.trim() : generateApiKey("ocae_key")
    const auth = raw.auth && typeof raw.auth === "object" ? raw.auth : null
    const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
    const fallbackLabel = md.email || auth?.accountId || md.accountId || `account-${id.slice(0, 6)}`
    const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 64) : String(fallbackLabel).slice(0, 64)
    const rawStats = raw.stats && typeof raw.stats === "object" ? raw.stats : {}
    const stats = {
      ...emptyAccountStats(),
      totalRequests: Number(rawStats.totalRequests || 0) || 0,
      successRequests: Number(rawStats.successRequests || 0) || 0,
      errorRequests: Number(rawStats.errorRequests || 0) || 0,
      inputTokens: Number(rawStats.inputTokens || 0) || 0,
      cachedInputTokens: Number(rawStats.cachedInputTokens || 0) || 0,
      outputTokens: Number(rawStats.outputTokens || 0) || 0,
      reasoningOutputTokens: Number(rawStats.reasoningOutputTokens || 0) || 0,
      totalTokens: Number(rawStats.totalTokens || 0) || 0,
      totalLatencyMs: Number(rawStats.totalLatencyMs || 0) || 0,
      lastUsedAt: typeof rawStats.lastUsedAt === "string" ? rawStats.lastUsedAt : null,
      lastModel: typeof rawStats.lastModel === "string" ? rawStats.lastModel : "",
      lastError: typeof rawStats.lastError === "string" ? rawStats.lastError : "",
    }
    return {
      id,
      label,
      callerKey,
      enabled: raw.enabled !== false,
      auth,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      stats,
    }
  }

  _load() {
    const defaults = {
      version: 2,
      apiKey: this.apiKeyOverride || generateApiKey("ocae"),
      defaultAccountId: "",
      accounts: [],
      stats: emptyGlobalStats(),
      options: {
        ultrafast_mode: parseBoolEnv("GATEWAY_ULTRAFAST_MODE", false),
        fast_mode: parseBoolEnv("GATEWAY_FAST_MODE", false),
        max_context_window: parseBoolEnv("GATEWAY_MAX_CONTEXT_WINDOW", true),
        ultra_effort: parseBoolEnv("GATEWAY_ULTRA_EFFORT", false),
        reasoning_summary: parseBoolEnv("GATEWAY_REASONING_SUMMARY", true),
        warm_thread_pool: parseBoolEnv("GATEWAY_WARM_POOL", true),
      },
      auth: null,
      updatedAt: new Date().toISOString(),
    }

    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"))
        const opts = parsed?.options && typeof parsed.options === "object" ? parsed.options : {}
        const accounts = Array.isArray(parsed?.accounts)
          ? parsed.accounts.map((a) => this._normalizeAccount(a)).filter(Boolean)
          : []

        let migrated = false
        // Migrate legacy v1 single `auth` record into multi-account list automatically.
        if (accounts.length === 0 && parsed?.auth && typeof parsed.auth === "object" && (parsed.auth.access || parsed.auth.key)) {
          const acct = this._normalizeAccount({
            label: parsed.auth.metadata?.email || parsed.auth.accountId || "default",
            auth: parsed.auth,
            enabled: true,
          })
          if (acct) {
            accounts.push(acct)
            migrated = true
          }
        }

        let defaultAccountId = typeof parsed?.defaultAccountId === "string" ? parsed.defaultAccountId.trim() : ""
        if (!defaultAccountId || !accounts.some((a) => a.id === defaultAccountId)) {
          defaultAccountId = accounts.find((a) => a.enabled)?.id || accounts[0]?.id || ""
        }

        const rawStats = parsed?.stats && typeof parsed.stats === "object" ? parsed.stats : {}
        const stats = {
          ...emptyGlobalStats(),
          totalRequests: Number(rawStats.totalRequests || 0) || 0,
          successRequests: Number(rawStats.successRequests || 0) || 0,
          errorRequests: Number(rawStats.errorRequests || 0) || 0,
          inputTokens: Number(rawStats.inputTokens || 0) || 0,
          cachedInputTokens: Number(rawStats.cachedInputTokens || 0) || 0,
          outputTokens: Number(rawStats.outputTokens || 0) || 0,
          reasoningOutputTokens: Number(rawStats.reasoningOutputTokens || 0) || 0,
          totalTokens: Number(rawStats.totalTokens || 0) || 0,
          totalLatencyMs: Number(rawStats.totalLatencyMs || 0) || 0,
          failoverCount: Number(rawStats.failoverCount) || 0,
          byModel: Object.assign(Object.create(null), rawStats.byModel),
          recent: Array.isArray(rawStats.recent) ? rawStats.recent.slice(-MAX_RECENT_STATS) : [],
          errorLogs: Array.isArray(rawStats.errorLogs) ? rawStats.errorLogs.slice(-MAX_ERROR_LOGS) : [],
        }

        const merged = {
          version: 2,
          apiKey:
            this.apiKeyOverride ||
            (typeof parsed?.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey.trim() : defaults.apiKey),
          defaultAccountId,
          accounts,
          stats,
          options: {
            ultrafast_mode:
              typeof opts.ultrafast_mode === "boolean" ? opts.ultrafast_mode : defaults.options.ultrafast_mode,
            fast_mode: typeof opts.fast_mode === "boolean" ? opts.fast_mode : defaults.options.fast_mode,
            max_context_window:
              typeof opts.max_context_window === "boolean" ? opts.max_context_window : defaults.options.max_context_window,
            ultra_effort: typeof opts.ultra_effort === "boolean" ? opts.ultra_effort : defaults.options.ultra_effort,
            reasoning_summary:
              typeof opts.reasoning_summary === "boolean" ? opts.reasoning_summary : defaults.options.reasoning_summary,
            warm_thread_pool:
              typeof opts.warm_thread_pool === "boolean" ? opts.warm_thread_pool : defaults.options.warm_thread_pool,
          },
          auth: null,
          updatedAt: parsed?.updatedAt || defaults.updatedAt,
        }
        if (migrated || !parsed?.apiKey && !this.apiKeyOverride) {
          this._save(merged)
        }
        return merged
      }
    } catch {
      // Fallback cleanly on corrupt file and re-persist
    }

    this._save(defaults)
    return defaults
  }

  _save(next = this.state) {
    clearTimeout(this.statsTimer)
    this.statsTimer = null
    next.updatedAt = new Date().toISOString()
    const serialized = JSON.stringify(next, null, 2)
    const dir = path.dirname(this.filePath)
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.tmp`)
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 })
      try {
        fs.renameSync(tmp, this.filePath)
      } catch {
        fs.writeFileSync(this.filePath, serialized, { encoding: "utf8", mode: 0o600 })
        try {
          fs.unlinkSync(tmp)
        } catch {}
      }
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {}
    }
  }

  getApiKey() {
    return this.apiKeyOverride || this.state.apiKey
  }

  listAccounts() {
    return this.state.accounts
  }

  getAccountById(id) {
    if (!id) return null
    return this.state.accounts.find((a) => a.id === id) || null
  }

  findAccountByCallerKey(key) {
    if (!key) return null
    for (const acct of this.state.accounts) {
      if (constantTimeMatch(key, acct.callerKey)) {
        return acct
      }
    }
    return null
  }

  getDefaultAccount() {
    if (this.state.defaultAccountId) {
      const def = this.getAccountById(this.state.defaultAccountId)
      if (def && def.enabled) return def
    }
    return this.state.accounts.find((a) => a.enabled) || this.state.accounts[0] || null
  }

  getAccountAuth(accountId) {
    const acct = this.getAccountById(accountId)
    return acct?.auth || null
  }

  setAccountAuth(accountId, authObj) {
    const acct = this.getAccountById(accountId)
    if (!acct) return null
    acct.auth = authObj
    acct.updatedAt = new Date().toISOString()
    this._save()
    return acct
  }

  upsertAccount({ accountId = "", label = "", auth, setDefault = false }) {
    const now = new Date().toISOString()
    if (accountId) {
      const existing = this.getAccountById(accountId)
      if (!existing) return null
      if (label) existing.label = String(label).trim().slice(0, 64)
      if (auth) existing.auth = auth
      existing.updatedAt = now
      if (setDefault) this.state.defaultAccountId = existing.id
      this._save()
      return existing
    }

    const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
    const defaultLabel = md.email || auth?.accountId || md.accountId || `account-${this.state.accounts.length + 1}`
    const cleanLabel = (label && String(label).trim()) || String(defaultLabel)
    const acct = this._normalizeAccount({
      id: crypto.randomUUID(),
      label: cleanLabel.slice(0, 64),
      callerKey: generateApiKey("ocae_key"),
      enabled: true,
      auth,
      createdAt: now,
      updatedAt: now,
    })
    this.state.accounts.push(acct)
    if (setDefault || !this.state.defaultAccountId || this.state.accounts.length === 1) {
      this.state.defaultAccountId = acct.id
    }
    this._save()
    return acct
  }

  updateAccount(accountId, patch = {}) {
    const acct = this.getAccountById(accountId)
    if (!acct) return null
    if (typeof patch.label === "string" && patch.label.trim()) {
      acct.label = patch.label.trim().slice(0, 64)
    }
    if (typeof patch.enabled === "boolean") {
      acct.enabled = patch.enabled
    }
    if (patch.isDefault === true) {
      this.state.defaultAccountId = acct.id
    }
    acct.updatedAt = new Date().toISOString()
    if (!this.getAccountById(this.state.defaultAccountId)?.enabled) {
      this.state.defaultAccountId = this.state.accounts.find((a) => a.enabled)?.id || this.state.accounts[0]?.id || ""
    }
    this._save()
    return acct
  }

  rotateAccountKey(accountId) {
    const acct = this.getAccountById(accountId)
    if (!acct) return null
    acct.callerKey = generateApiKey("ocae_key")
    acct.updatedAt = new Date().toISOString()
    this._save()
    return acct
  }

  deleteAccount(accountId) {
    const idx = this.state.accounts.findIndex((a) => a.id === accountId)
    if (idx < 0) return false
    this.state.accounts.splice(idx, 1)
    if (this.state.defaultAccountId === accountId) {
      this.state.defaultAccountId = this.state.accounts.find((a) => a.enabled)?.id || this.state.accounts[0]?.id || ""
    }
    this._save()
    return true
  }

  // Legacy compatibility helpers for callers expecting single auth
  getAuth() {
    return this.getDefaultAccount()?.auth || null
  }

  setAuth(authObj) {
    const def = this.getDefaultAccount()
    if (def) {
      return this.setAccountAuth(def.id, authObj)
    }
    return this.upsertAccount({ auth: authObj, setDefault: true })
  }

  flushStats() {
    if (this.statsTimer) this._save()
  }

  _saveStats() {
    if (!(this.statsFlushMs > 0)) return this._save()
    if (this.statsTimer) return
    this.statsTimer = setTimeout(() => this._save(), this.statsFlushMs)
    this.statsTimer.unref?.()
  }

  getOption(key, fallback) {
    if (key in this.state.options) {
      return this.state.options[key]
    }
    return fallback
  }

  updateOptions(patch) {
    if (!patch || typeof patch !== "object") return { ...this.state.options }
    for (const key of ["ultrafast_mode", "fast_mode", "max_context_window", "ultra_effort", "reasoning_summary", "warm_thread_pool"]) {
      if (typeof patch[key] === "boolean") {
        this.state.options[key] = patch[key]
      }
    }
    this._save()
    return { ...this.state.options }
  }

  _appendErrorLog({
    accountId = "",
    accountLabel = "",
    keySource = "admin",
    method = "POST",
    path: reqPath = "",
    model = "",
    status = 500,
    latencyMs = 0,
    errorType = "",
    errorCode = "",
    message = "",
    failoverTo = null,
    requestId,
  }) {
    const gs = this.state.stats
    if (!Array.isArray(gs.errorLogs)) gs.errorLogs = []
    const entry = {
      id: crypto.randomUUID(),
      requestId,
      at: new Date().toISOString(),
      accountId: accountId || "",
      accountLabel: accountLabel || (keySource === "local-fallback" ? "local(~/.codex)" : "default"),
      keySource,
      method: String(method || "POST").toUpperCase(),
      path: String(reqPath || ""),
      model: String(model || "unknown").trim() || "unknown",
      status: Number(status || 500) || 500,
      latencyMs: Math.round(Math.max(0, Number(latencyMs || 0) || 0)),
      errorType: String(errorType || ""),
      errorCode: String(errorCode || ""),
      message: sanitizeErrorMessage(message || `HTTP ${status}`),
      ...(failoverTo ? { failoverToAccountId: failoverTo.id, failoverToAccountLabel: failoverTo.label } : {}),
    }
    gs.errorLogs.push(entry)
    if (gs.errorLogs.length > MAX_ERROR_LOGS) {
      gs.errorLogs = gs.errorLogs.slice(-MAX_ERROR_LOGS)
    }
    return entry
  }

  recordErrorLog(details) {
    const entry = this._appendErrorLog(details)
    this._saveStats()
    return entry
  }

  recordRequestStats({
    accountId = "",
    accountLabel = "",
    keySource = "admin",
    method = "POST",
    path: reqPath = "",
    model = "",
    status = 200,
    latencyMs = 0,
    attemptLatencyMs = latencyMs,
    failoverTo = null,
    failoverCount = 0,
    requestId,
    usage = null,
    error = "",
    errorType = "",
    errorCode = "",
  }) {
    const ok = status >= 200 && status < 400 && !error
    const isInference = reqPath !== "/v1/models"
    if (!isInference && ok) return
    const u = normalizeUsageNumbers(usage)
    const gs = this.state.stats
    const modelKey = String(model || "unknown").trim() || "unknown"
    const cleanErr = sanitizeErrorMessage(error)
    const nowIso = new Date().toISOString()
    if (failoverTo) gs.failoverCount += 1
    // A client request has one final outcome, even when multiple accounts were attempted.
    if (isInference && !failoverTo) {
      gs.totalRequests += 1
      if (ok) gs.successRequests += 1
      else gs.errorRequests += 1
      gs.inputTokens += u.inputTokens
      gs.cachedInputTokens += u.cachedInputTokens
      gs.outputTokens += u.outputTokens
      gs.reasoningOutputTokens += u.reasoningOutputTokens
      gs.totalTokens += u.totalTokens
      gs.totalLatencyMs += Math.max(0, Number(latencyMs || 0) || 0)

      if (!gs.byModel[modelKey]) {
        gs.byModel[modelKey] = {
          requests: 0,
          success: 0,
          error: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
        }
      }
      const ms = gs.byModel[modelKey]
      ms.requests += 1
      if (ok) ms.success += 1
      else ms.error += 1
      ms.inputTokens += u.inputTokens
      ms.cachedInputTokens += u.cachedInputTokens
      ms.outputTokens += u.outputTokens
      ms.reasoningOutputTokens += u.reasoningOutputTokens
      ms.totalTokens += u.totalTokens

      gs.recent.push({
        requestId,
        at: nowIso,
        accountId: accountId || "",
        accountLabel: accountLabel || (keySource === "local-fallback" ? "local(~/.codex)" : "default"),
        keySource,
        path: reqPath,
        model: modelKey,
        status,
        latencyMs: Math.round(Math.max(0, Number(latencyMs || 0) || 0)),
        inputTokens: u.inputTokens,
        cachedInputTokens: u.cachedInputTokens,
        outputTokens: u.outputTokens,
        reasoningOutputTokens: u.reasoningOutputTokens,
        totalTokens: u.totalTokens,
        failoverCount,
        ...(cleanErr ? { error: cleanErr.slice(0, 160) } : {}),
      })
      if (gs.recent.length > MAX_RECENT_STATS) {
        gs.recent = gs.recent.slice(-MAX_RECENT_STATS)
      }
    }

    if (!ok) {
      this._appendErrorLog({
        requestId, accountId, accountLabel, keySource, method, path: reqPath, model: modelKey,
        status, latencyMs: attemptLatencyMs, errorType, errorCode, message: cleanErr, failoverTo,
      })
    }

    if (accountId && isInference) {
      const acct = this.getAccountById(accountId)
      if (acct) {
        const as = acct.stats
        as.totalRequests += 1
        if (ok) as.successRequests += 1
        else as.errorRequests += 1
        as.inputTokens += u.inputTokens
        as.cachedInputTokens += u.cachedInputTokens
        as.outputTokens += u.outputTokens
        as.reasoningOutputTokens += u.reasoningOutputTokens
        as.totalTokens += u.totalTokens
        as.totalLatencyMs += Math.max(0, Number(attemptLatencyMs || 0) || 0)
        as.lastUsedAt = nowIso
        as.lastModel = modelKey
        if (!ok && cleanErr) as.lastError = cleanErr.slice(0, 160)
        else if (ok) as.lastError = ""
      }
    }

    this._saveStats()
  }

  resetStats() {
    const prevErrors = Array.isArray(this.state.stats?.errorLogs) ? this.state.stats.errorLogs : []
    this.state.stats = { ...emptyGlobalStats(), errorLogs: prevErrors }
    for (const acct of this.state.accounts) {
      acct.stats = emptyAccountStats()
    }
    this._save()
  }

  resetErrorLogs() {
    if (!this.state.stats) this.state.stats = emptyGlobalStats()
    this.state.stats.errorLogs = []
    this._save()
  }
}

function errorStatus(err) {
  const status = err?.httpStatus ?? err?.statusCode ?? err?.status
  if (Number.isInteger(status) && status >= 400 && status < 600) return status
  return err?.signIn === "expired" ? 401 : 500
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function sendAsset(res, asset, { embedMagpie = false } = {}) {
  if (res.headersSent || res.writableEnded) return
  const content = fs.readFileSync(asset.file)
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": asset.contentType,
    "Content-Length": content.length,
  }
  if (embedMagpie) {
    headers["Content-Security-Policy"] = CSP_POLICY_EMBED
    delete headers["X-Frame-Options"]
  }
  res.writeHead(200, headers)
  res.end(content)
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const finish = (error) => {
      clearTimeout(timer)
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", finish)
      req.off("aborted", onAbort)
      if (error) {
        chunks.length = 0
        req.resume()
        reject(error)
      } else resolve(Buffer.concat(chunks, total))
    }
    const tooLarge = () => finish(Object.assign(new Error("Request body too large"), { statusCode: 413 }))
    const onData = (chunk) => {
      total += chunk.length
      if (total > maxBytes) return tooLarge()
      chunks.push(chunk)
    }
    const onEnd = () => finish()
    const onAbort = () => finish(Object.assign(new Error("Request aborted"), { statusCode: 499 }))
    const timer = setTimeout(() => finish(Object.assign(new Error("Request body timed out"), { statusCode: 408 })), timeoutMs)
    timer.unref?.()
    if (Number(req.headers["content-length"]) > maxBytes) return tooLarge()
    if (req.aborted || req.destroyed) return onAbort()
    req.on("data", onData)
    req.once("end", onEnd)
    req.once("error", finish)
    req.once("aborted", onAbort)
  })
}

function extractCallerKey(req) {
  const authHeader = req.headers.authorization
  if (typeof authHeader === "string" && /^bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^bearer\s+/i, "").trim()
  }
  const xApiKey = req.headers["x-api-key"]
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim()
  }
  return ""
}

function normalizeGatewayPath(pathname) {
  if (pathname === "/models" || pathname === "/v1/models") return "/v1/models"
  if (pathname === "/responses" || pathname === "/v1/responses") return "/v1/responses"
  if (pathname === "/chat/completions" || pathname === "/v1/chat/completions") return "/v1/chat/completions"
  if (pathname === "/messages" || pathname === "/v1/messages") return "/v1/messages"
  if (pathname === "/images/generations" || pathname === "/v1/images/generations") return "/v1/images/generations"
  if (pathname === "/images/edits" || pathname === "/v1/images/edits") return "/v1/images/edits"
  return null
}

function mergeUsageSnapshot(target, candidate) {
  if (!candidate || typeof candidate !== "object") return target
  const norm = normalizeUsageNumbers(candidate)
  return {
    inputTokens: Math.max(target?.inputTokens || 0, norm.inputTokens),
    cachedInputTokens: Math.max(target?.cachedInputTokens || 0, norm.cachedInputTokens),
    outputTokens: Math.max(target?.outputTokens || 0, norm.outputTokens),
    reasoningOutputTokens: Math.max(target?.reasoningOutputTokens || 0, norm.reasoningOutputTokens),
    totalTokens: Math.max(target?.totalTokens || 0, norm.totalTokens),
  }
}

async function pipeWebResponse(webRes, nodeRes, { onFinish, signal, usageKnown = false } = {}) {
  const outHeaders = { ...SECURITY_HEADERS }
  webRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === "transfer-encoding" || lower === "connection" || lower === "content-length") return
    outHeaders[key] = value
  })
  nodeRes.writeHead(webRes.status, outHeaders)
  nodeRes.flushHeaders()

  if (!webRes.body) {
    nodeRes.end()
    onFinish?.({
      status: webRes.status,
      usage: null,
      error: webRes.ok ? "" : `HTTP ${webRes.status}`,
      errorType: "",
      errorCode: "",
    })
    return
  }

  const ct = String(webRes.headers.get("content-type") || "").toLowerCase()
  const nativeOutcome = streamOutcomes.get(webRes)
  const isSse = !nativeOutcome && ct.includes("text/event-stream")
  const isJson = ct.includes("application/json") && (!webRes.ok || !usageKnown)
  const sseDecoder = isSse ? new StringDecoder("utf8") : null
  let sseTail = ""
  let skippingLine = false
  const jsonChunks = []
  let jsonBytes = 0
  let capturedUsage = null
  let estimatedUsage = false
  const captureUsage = (payload) => {
    if (payload?.metadata?.usage_estimated) estimatedUsage = true
    if (payload?.usage) capturedUsage = mergeUsageSnapshot(capturedUsage, payload.usage)
  }
  let capturedError = ""
  let capturedErrorType = ""
  let capturedErrorCode = ""
  let finished = false

  const emitFinish = () => {
    if (finished) return
    finished = true
    if (isJson && jsonChunks.length > 0) {
      try {
        const parsed = JSON.parse(Buffer.concat(jsonChunks).toString("utf8"))
        captureUsage(parsed)
        if (!webRes.ok && parsed?.error) {
          if (parsed.error.message) capturedError = String(parsed.error.message)
          if (parsed.error.type) capturedErrorType = String(parsed.error.type)
          if (parsed.error.code) capturedErrorCode = String(parsed.error.code)
        }
      } catch {}
    }
    if (!webRes.ok && !capturedError) capturedError = `HTTP ${webRes.status}`
    onFinish?.({
      status: webRes.status,
      usage: nativeOutcome ? nativeOutcome.usage : estimatedUsage ? null : capturedUsage,
      error: nativeOutcome?.error || capturedError,
      errorType: nativeOutcome?.errorType || capturedErrorType,
      errorCode: nativeOutcome?.errorCode || capturedErrorCode,
    })
  }

  const processSseLine = (line) => {
    if (!line.startsWith("data:")) return
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]" || (!payload.includes("usage") && !payload.includes('"error"'))) return
    try {
      const obj = JSON.parse(payload)
      captureUsage(obj)
      captureUsage(obj?.response)
      captureUsage(obj?.message)
      if (obj?.type === "error" || obj?.error) {
        const errObj = obj?.error && typeof obj.error === "object" ? obj.error : obj
        if (errObj?.message) capturedError = String(errObj.message)
        if (errObj?.type) capturedErrorType = String(errObj.type)
        if (errObj?.code) capturedErrorCode = String(errObj.code)
      }
    } catch {}
  }

  const readable = Readable.fromWeb(webRes.body)
  if (isSse || isJson) readable.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (isSse) {
      // A retained suffix contains no newline. Scan the new fragment only.
      const fragment = sseDecoder.write(buf)
      let pos = 0, nl
      while ((nl = fragment.indexOf("\n", pos)) !== -1) {
        if (!skippingLine) processSseLine((sseTail + fragment.slice(pos, nl)).trim())
        sseTail = ""
        skippingLine = false
        pos = nl + 1
      }
      if (!skippingLine) {
        if (sseTail.length + (fragment.length - pos) > 1024 * 1024) {
          sseTail = ""
          skippingLine = true
        } else {
          sseTail += fragment.slice(pos)
        }
      }
    } else if (isJson && jsonBytes < 1024 * 1024) {
      jsonChunks.push(buf.subarray(0, 1024 * 1024 - jsonBytes))
      jsonBytes += buf.length
    }
  })
  try {
    await pipeline(readable, nodeRes, { signal })
    if (isSse && !skippingLine) {
      sseTail += sseDecoder.end()
      if (sseTail.trim()) processSseLine(sseTail.trim())
    }
  } catch (err) {
    capturedError ||= err?.message || "Response stream closed"
  } finally {
    emitFinish()
  }
}

function summarizeAccount(acct, defaultAccountId) {
  const md = acct?.auth?.metadata && typeof acct.auth.metadata === "object" ? acct.auth.metadata : {}
  const email = md.email || ""
  const accountId = acct?.auth?.accountId || md.accountId || ""
  const plan = md.plan || ""
  const expires = Number(acct?.auth?.expires || 0)
  const owned = Boolean(acct?.auth?.refresh)
  return {
    id: acct.id,
    label: acct.label,
    callerKeyMasked: maskSecret(acct.callerKey),
    enabled: Boolean(acct.enabled),
    isDefault: acct.id === defaultAccountId,
    createdAt: acct.createdAt,
    updatedAt: acct.updatedAt,
    upstream: acct.auth
      ? {
          signedIn: true,
          accountId,
          emailMasked: maskEmail(email),
          plan,
          expires,
          owned,
        }
      : { signedIn: false },
    stats: { ...acct.stats },
  }
}

export async function createGatewayServer({
  statePath,
  apiKey = process.env.GATEWAY_API_KEY || "",
  pluginFactory = CodexAeonPlugin,
  allowLocalFallback = true,
  bodyTimeoutMs = 60_000,
  upstreamTimeoutMs = 5 * 60_000,
  setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
  statsFlushMs = 0,
  spreadUnpinned = parseBoolEnv(process.env.GATEWAY_SPREAD_UNPINNED, false),
  softCooldownFallback = parseBoolEnv(process.env.GATEWAY_SOFT_COOLDOWN_FALLBACK, false),
  fetchImpl = fetch,
} = {}) {
  const store = new GatewayStateStore(statePath, { apiKeyOverride: apiKey, statsFlushMs })
  const sessions = new SessionManager()
  const sessionManager = new AeonChildSessionManager()
  const defaultResponseHistory = new ReplayCache(sessionManager.maxChains)
  const accountHealth = new WeakMap()
  const modelCooldowns = new WeakMap()
  const stickyBySessionKey = new Map()
  const stickyByResponseId = new Map()
  const stickyByToolCallId = new Map()
  const inFlightByAccount = new WeakMap()
  const getInFlight = (account) => (account ? (inFlightByAccount.get(account) || 0) : 0)
  const getCooldown = (account) => {
    const health = accountHealth.get(account)
    return health?.until > Date.now() ? health : null
  }
  const getModelCooldowns = (account) => {
    const map = modelCooldowns.get(account)
    if (!map || map.size === 0) return {}
    const now = Date.now()
    const active = {}
    for (const [m, entry] of map) {
      if (entry.until > now) active[m] = { status: entry.status, until: entry.until, reason: entry.reason }
      else map.delete(m)
    }
    return active
  }
  const getEffectiveCooldown = (account, normModel) => {
    const now = Date.now()
    const acctCd = accountHealth.get(account)
    const acctActive = acctCd?.until > now ? acctCd : null
    if (!normModel) return acctActive
    const map = modelCooldowns.get(account)
    const mCd = map?.get(normModel)
    const modelActive = mCd?.until > now ? mCd : null
    if (mCd && !modelActive) map.delete(normModel)
    if (acctActive && modelActive) return acctActive.until >= modelActive.until ? acctActive : modelActive
    return acctActive || modelActive
  }
  const isAccountUsable = (account) => Boolean(account && account.enabled && store.getAccountById(account.id) === account)
  const lookupSticky = (map, key) => {
    if (!key) return null
    const entry = map.get(key)
    if (!entry) return null
    const now = Date.now()
    if (now - entry.updatedAt > STICKY_TTL_MS || !isAccountUsable(entry.account)) {
      map.delete(key)
      return null
    }
    // LRU touch
    map.delete(key)
    entry.updatedAt = now
    map.set(key, entry)
    return entry.account
  }
  const purgeStickyForAccount = (accountId) => {
    for (const map of [stickyBySessionKey, stickyByResponseId, stickyByToolCallId]) {
      for (const [k, v] of map) {
        if (v.account?.id === accountId) map.delete(k)
      }
    }
  }
  const loginLimiter = new SlidingWindowRateLimiter(LOGIN_RATE_LIMIT)
  const apiLimiter = new SlidingWindowRateLimiter(API_RATE_LIMIT)
  const recentDebug = []
  const pushDebug = (entry) => {
    recentDebug.push(entry)
    if (recentDebug.length > 20) recentDebug.shift()
  }

  const magpie = {
    option(_providerId, key) {
      return store.getOption(key, undefined)
    },
  }

  // Admin / shared plugin instance (used for auth.import and fallback when no account specified)
  const sharedPlugin = await pluginFactory({
    client: {
      auth: {
        async set({ path: p, body }) {
          if (p?.id === PROVIDER_ID && body && typeof body === "object") {
            store.setAuth(body)
          }
        },
      },
    },
    magpie, allowLocalFallback, fetchImpl, sessionManager,
  })

  // Isolated per-account plugin & loader cache so token refreshes and credentials never leak across accounts.
  const accountContexts = new Map()
  const getAccountLoader = async (account) => {
    const acctId = account.id
    if (!store.getAccountAuth(acctId)) return null
    let context = accountContexts.get(acctId)
    if (!context) {
      // Gateway entries have distinct caller keys, even when two entries import
      // the same upstream account. Share counters only across these instances.
      context = { sessions: new AeonChildSessionManager({ metrics: sessionManager.metrics }) }
      accountContexts.set(acctId, context)
      context.loader = (async () => {
        const plugin = await pluginFactory({
          magpie, allowLocalFallback: false, fetchImpl, sessionManager: context.sessions,
          client: { auth: {
            async set({ path: p, body }) {
              if (accountContexts.get(acctId) === context && p?.id === PROVIDER_ID && body) {
                store.setAccountAuth(acctId, body)
              }
            },
          } },
        })
        return plugin.auth.loader(async () => store.getAccountAuth(acctId))
      })()
    }
    let loader
    try {
      loader = await context.loader
      return typeof loader?.fetch === "function" ? loader : null
    } finally {
      if (typeof loader?.fetch !== "function" && accountContexts.get(acctId) === context) {
        context.sessions.destroy()
        accountContexts.delete(acctId)
      }
    }
  }

  let fallbackLoader = null
  const getFallbackLoader = async () => {
    if (fallbackLoader && typeof fallbackLoader.fetch === "function") {
      return fallbackLoader
    }
    const loaded = await sharedPlugin.auth.loader(async () => store.getAuth())
    if (loaded && typeof loaded.fetch === "function") {
      fallbackLoader = loaded
      return fallbackLoader
    }
    return null
  }

  async function fetchFromAccount(account, url, init) {
    const loader = account ? await getAccountLoader(account) : await getFallbackLoader()
    init.signal.throwIfAborted()
    if (account && (!account.enabled || store.getAccountById(account.id) !== account)) {
      return Response.json({ error: { type: "permission_error", message: "Account is no longer enabled" } }, { status: 403 })
    }
    if (!loader) {
      const message = "Upstream Codex credentials are not configured. Import credentials via Web UI or POST /admin/accounts/import."
      return Response.json({ error: { type: "service_unavailable_error", code: "credentials_missing", message } }, { status: 503 })
    }
    return loader.fetch(url, init)
  }

  const invalidateAccountCache = (accountId) => {
    accountContexts.get(accountId)?.sessions.destroy()
    accountContexts.delete(accountId)
    const acct = store.getAccountById(accountId)
    if (acct) {
      accountHealth.delete(acct)
      modelCooldowns.delete(acct)
    }
    purgeStickyForAccount(accountId)
    fallbackLoader = null
  }

  const authenticateRequest = (req, method) => {
    const callerKey = extractCallerKey(req)
    if (callerKey) {
      if (constantTimeMatch(callerKey, store.getApiKey())) {
        return { ok: true, mode: "admin" }
      }
      const matchedAcct = store.findAccountByCallerKey(callerKey)
      if (matchedAcct) {
        return { ok: true, mode: "account", account: matchedAcct }
      }
      return { ok: false, status: 401, message: "Unauthorized: invalid API key" }
    }

    const sid = getSessionCookieValue(req)
    const sess = sessions.get(sid)
    if (!sess) {
      return { ok: false, status: 401, message: "Unauthorized: valid Bearer key or login session required" }
    }

    if (method !== "GET") {
      const providedCsrf = String(req.headers["x-csrf-token"] || "").trim()
      if (!constantTimeMatch(providedCsrf, sess.csrfToken)) {
        return { ok: false, status: 403, message: "Forbidden: invalid or missing CSRF token" }
      }
    }

    return { ok: true, mode: "session", session: sess }
  }

  const server = http.createServer(async (req, res) => {
    let urlObj
    try { urlObj = new URL(req.url || "/", "http://127.0.0.1") } catch {
      return sendJson(res, 400, { error: { message: "Invalid request URL", type: "invalid_request_error" } })
    }
    const pathname = urlObj.pathname
    const method = (req.method || "GET").toUpperCase()
    const clientIp = getClientIp(req)

    if (method !== "GET" && method !== "POST") {
      return sendJson(res, 405, { error: { message: "Method not allowed", type: "invalid_request_error" } })
    }

    const reqAbort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort()
    }
    // Bun 1.3 clears the native socket abort callback when IncomingMessage
    // auto-destroys after the upload. Keep it alive through the response.
    const keepRequest = typeof Bun !== "undefined" && req._readableState?.autoDestroy
    if (keepRequest) req._readableState.autoDestroy = false
    const socket = req.socket
    socket.once("close", onClose)
    res.on("close", onClose)
    req.once("aborted", onClose)
    let routeInfo = {}
    const readBody = (limit) => readRequestBody(req, limit, bodyTimeoutMs)

    try {
      if (method === "GET" && Object.prototype.hasOwnProperty.call(UI_ASSETS, pathname)) {
        const embedMagpie = isLoopbackIp(clientIp) && urlObj.searchParams.get("embed") === "magpie"
        return sendAsset(res, UI_ASSETS[pathname], { embedMagpie })
      }

      if (method === "GET" && pathname === "/health.svg") {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          ...loopbackCorsHeaders(req),
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Content-Length": Buffer.byteLength(HEALTH_SVG),
        })
        res.end(HEALTH_SVG)
        return
      }

      if (method === "GET" && pathname === "/health") {
        const defAcct = store.getDefaultAccount()
        const resolved = await resolveUpstreamCredential(defAcct?.auth || null, {
          allowLocalFallback: allowLocalFallback && store.listAccounts().length === 0,
          fetchImpl,
          signal: reqAbort.signal,
        }).catch(() => null)
        return sendJson(
          res,
          200,
          {
            ok: true,
            service: "opencode-codex-aeon-auth",
            provider: PROVIDER_ID,
            accountCount: store.listAccounts().length,
            enabledAccountCount: store.listAccounts().filter((a) => a.enabled).length,
            signedIn: Boolean(resolved?.accessToken),
          },
          loopbackCorsHeaders(req),
        )
      }

      if (method === "GET" && pathname === "/ui/session") {
        const sess = sessions.get(getSessionCookieValue(req))
        if (!sess) {
          return sendJson(res, 200, { authenticated: false })
        }
        return sendJson(res, 200, { authenticated: true, csrfToken: sess.csrfToken })
      }

      if (method === "POST" && pathname === "/ui/login") {
        const rate = loginLimiter.consume(clientIp)
        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            { error: { message: "Too many login attempts, please try again later", type: "rate_limit_error" } },
            { "Retry-After": String(rate.retryAfterSec) },
          )
        }
        const raw = await readBody(16 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const providedKey = typeof body.apiKey === "string" ? body.apiKey.trim() : ""
        if (!constantTimeMatch(providedKey, store.getApiKey())) {
          return sendJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } })
        }
        const sess = sessions.create()
        const cookie = buildSessionCookie(req, sess.id, Math.floor(SESSION_TTL_MS / 1000))
        return sendJson(res, 200, { ok: true, csrfToken: sess.csrfToken }, { "Set-Cookie": cookie })
      }

      if (method === "POST" && pathname === "/ui/logout") {
        const sid = getSessionCookieValue(req)
        const sess = sessions.get(sid)
        if (sess) {
          const providedCsrf = String(req.headers["x-csrf-token"] || "").trim()
          if (!constantTimeMatch(providedCsrf, sess.csrfToken)) {
            return sendJson(res, 403, { error: { message: "Invalid CSRF token", type: "invalid_request_error" } })
          }
          sessions.destroy(sid)
        }
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": buildSessionCookie(req, "", 0) })
      }

      const apiRate = apiLimiter.consume(clientIp)
      if (!apiRate.allowed) {
        return sendJson(
          res,
          429,
          { error: { message: "Rate limit exceeded", type: "rate_limit_error" } },
          { "Retry-After": String(apiRate.retryAfterSec) },
        )
      }

      const authCheck = authenticateRequest(req, method)
      if (!authCheck.ok) {
        const extra = authCheck.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}
        return sendJson(
          res,
          authCheck.status,
          {
            error: {
              message: authCheck.message,
              type: authCheck.status === 403 ? "permission_error" : "authentication_error",
            },
          },
          extra,
        )
      }

      // Per-account caller keys are strictly scoped to inference (/v1/*) endpoints only.
      const isStatsPath = pathname === "/admin/stats" || pathname === "/api/stats"
      if ((isStatsPath || pathname.startsWith("/admin/")) && authCheck.mode === "account") {
        return sendJson(res, 403, {
          error: { message: "Forbidden: admin privileges required", type: "permission_error" },
        })
      }

      if (method === "GET" && pathname === "/admin/status") {
        const defAcct = store.getDefaultAccount()
        const resolved = await resolveUpstreamCredential(defAcct?.auth || null, {
          allowLocalFallback: allowLocalFallback && store.listAccounts().length === 0,
          fetchImpl,
          signal: reqAbort.signal,
        }).catch(() => null)
        return sendJson(res, 200, {
          ok: true,
          provider: PROVIDER_ID,
          options: { ...store.state.options },
          defaultAccountId: store.state.defaultAccountId,
          accountCount: store.listAccounts().length,
          upstream: resolved
            ? {
                signedIn: true,
                accountId: resolved.accountId || "",
                emailMasked: maskEmail(resolved.email),
                plan: resolved.plan || "",
                expires: resolved.expires || 0,
                owned: Boolean(resolved.owned),
              }
            : { signedIn: false },
        })
      }

      if (method === "GET" && pathname === "/admin/accounts") {
        const list = store.listAccounts().map((a) => ({
          ...summarizeAccount(a, store.state.defaultAccountId), cooldown: getCooldown(a), modelCooldowns: getModelCooldowns(a),
        }))
        return sendJson(res, 200, {
          ok: true,
          defaultAccountId: store.state.defaultAccountId,
          accounts: list,
        })
      }

      if (method === "POST" && pathname === "/admin/accounts/reveal-key") {
        const raw = await readBody(16 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const acct = store.getAccountById(String(body.accountId || "").trim())
        if (!acct) {
          return sendJson(res, 404, { error: { message: "Account not found", type: "not_found_error" } })
        }
        return sendJson(res, 200, {
          ok: true,
          accountId: acct.id,
          callerKey: acct.callerKey,
        })
      }

      if (method === "POST" && pathname === "/admin/accounts/update") {
        const raw = await readBody(32 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const acct = store.updateAccount(String(body.accountId || "").trim(), {
          label: body.label,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          isDefault: body.isDefault === true,
        })
        if (!acct) {
          return sendJson(res, 404, { error: { message: "Account not found", type: "not_found_error" } })
        }
        return sendJson(res, 200, {
          ok: true,
          account: summarizeAccount(acct, store.state.defaultAccountId),
        })
      }

      if (method === "POST" && pathname === "/admin/accounts/rotate-key") {
        const raw = await readBody(16 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const acct = store.rotateAccountKey(String(body.accountId || "").trim())
        if (!acct) {
          return sendJson(res, 404, { error: { message: "Account not found", type: "not_found_error" } })
        }
        return sendJson(res, 200, {
          ok: true,
          accountId: acct.id,
          callerKey: acct.callerKey,
          callerKeyMasked: maskSecret(acct.callerKey),
        })
      }

      if (method === "POST" && pathname === "/admin/accounts/delete") {
        const raw = await readBody(16 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const targetId = String(body.accountId || "").trim()
        const deleted = store.deleteAccount(targetId)
        if (!deleted) {
          return sendJson(res, 404, { error: { message: "Account not found", type: "not_found_error" } })
        }
        invalidateAccountCache(targetId)
        return sendJson(res, 200, { ok: true, defaultAccountId: store.state.defaultAccountId })
      }

      if (method === "GET" && pathname === "/admin/auth/usage") {
        const qId = String(urlObj.searchParams.get("accountId") || "").trim()
        const targetAcct = qId ? store.getAccountById(qId) : store.getDefaultAccount()
        if (qId && !targetAcct) {
          return sendJson(res, 404, { error: { message: "Account not found", type: "not_found_error" } })
        }
        const usage = await sharedPlugin.auth.usage(
          async () => targetAcct?.auth || null,
          undefined,
          { signal: reqAbort.signal },
        )
        return sendJson(res, 200, {
          ...usage,
          ...(usage?.user ? { user: maskEmail(usage.user) } : {}),
        })
      }

      if (method === "GET" && isStatsPath) {
        const metrics = Object.fromEntries(SESSION_COUNTERS.map((k) => [k, sessionManager.metrics?.[k] || 0]))
        const { cachedInputTokens, inputTokens } = store.state.stats
        const accounts = store.listAccounts().map((a) => ({
          id: a.id,
          label: a.label,
          enabled: a.enabled,
          isDefault: a.id === store.state.defaultAccountId,
          callerKeyMasked: maskSecret(a.callerKey),
          cooldown: getCooldown(a),
          modelCooldowns: getModelCooldowns(a),
          stats: { ...a.stats },
        }))
        return sendJson(res, 200, {
          ok: true,
          stats: {
            ...store.state.stats,
            ...metrics,
            avgTtftMs: metrics.ttftSamples ? metrics.ttftTotalMs / metrics.ttftSamples : 0,
            cacheHitRate: inputTokens ? cachedInputTokens / inputTokens : 0,
            recent: [...store.state.stats.recent].reverse(),
            errorLogs: [...(store.state.stats.errorLogs || [])].reverse(),
          },
          accounts,
        })
      }

      if (method === "POST" && pathname === "/admin/stats/reset") {
        store.resetStats()
        for (const key of SESSION_COUNTERS) sessionManager.metrics[key] = 0
        return sendJson(res, 200, { ok: true })
      }

      if (method === "GET" && pathname === "/admin/errors") {
        const logs = [...(store.state.stats.errorLogs || [])].reverse()
        return sendJson(res, 200, {
          ok: true,
          count: logs.length,
          max: MAX_ERROR_LOGS,
          errorLogs: logs,
        })
      }

      if (method === "POST" && pathname === "/admin/errors/reset") {
        store.resetErrorLogs()
        return sendJson(res, 200, { ok: true })
      }

      if (method === "GET" && pathname === "/admin/debug/recent") {
        return sendJson(res, 200, { ok: true, count: recentDebug.length, recent: recentDebug })
      }

      if (method === "POST" && pathname === "/admin/options") {
        const raw = await readBody(64 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }
        const options = store.updateOptions(body)
        return sendJson(res, 200, { ok: true, options })
      }

      if (method === "POST" && (pathname === "/admin/auth/import" || pathname === "/admin/accounts/import")) {
        const raw = await readBody(1024 * 1024)
        let body
        try {
          body = raw.length ? JSON.parse(raw.toString("utf8")) : {}
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } })
        }

        const label = typeof body.label === "string" ? body.label.trim() : ""
        const targetId = typeof body.accountId === "string" ? body.accountId.trim() : ""
        const setDefault = body.setDefault === true
        // Preserve legacy POST /admin/auth/import behavior when updating default if only 1 legacy flow without new flag
        const createNew = pathname === "/admin/accounts/import" || body.createNew === true || (!targetId && store.listAccounts().length > 0 && body.replaceDefault !== true)

        let authObj = null
        let respMeta = null

        if (typeof body.authJson === "string" && body.authJson.trim()) {
          const results = await sharedPlugin.auth.import([body.authJson], { signal: reqAbort.signal })
          const first = results?.[0]
          if (!first || first.type !== "success") {
            return sendJson(res, 400, { error: { message: first?.error || "Failed to import credential", type: "invalid_request_error" } })
          }
          authObj = {
            type: "oauth",
            access: first.access,
            refresh: first.refresh || "",
            expires: first.expires || 0,
            accountId: first.accountId || "",
            metadata: first.metadata || {},
          }
          respMeta = {
            accountId: first.metadata?.accountId || first.accountId || "",
            emailMasked: maskEmail(first.metadata?.email || ""),
            plan: first.metadata?.plan || "",
            expires: first.expires || 0,
          }
        } else if (body.authJson && typeof body.authJson === "object") {
          const results = await sharedPlugin.auth.import([JSON.stringify(body.authJson)], { signal: reqAbort.signal })
          const first = results?.[0]
          if (!first || first.type !== "success") {
            return sendJson(res, 400, { error: { message: first?.error || "Failed to import credential", type: "invalid_request_error" } })
          }
          authObj = {
            type: "oauth",
            access: first.access,
            refresh: first.refresh || "",
            expires: first.expires || 0,
            accountId: first.accountId || "",
            metadata: first.metadata || {},
          }
          respMeta = {
            accountId: first.metadata?.accountId || first.accountId || "",
            emailMasked: maskEmail(first.metadata?.email || ""),
            plan: first.metadata?.plan || "",
            expires: first.expires || 0,
          }
        } else if (typeof body.accessToken === "string" && body.accessToken.trim()) {
          const parsed = parseCodexAuthText(JSON.stringify({ access_token: body.accessToken.trim() }), "accessToken")
          await listLiveModels(parsed, { fetchImpl, signal: reqAbort.signal })
          authObj = {
            type: "api",
            key: parsed.accessToken,
            access: parsed.accessToken,
            refresh: "",
            expires: parsed.expires || 0,
            accountId: parsed.email || parsed.accountId || "codex-api",
            metadata: {
              accountId: parsed.accountId,
              email: parsed.email,
              plan: parsed.plan,
              source: "api",
            },
          }
          respMeta = {
            accountId: parsed.accountId,
            emailMasked: maskEmail(parsed.email),
            plan: parsed.plan,
            expires: parsed.expires,
          }
        } else {
          return sendJson(res, 400, {
            error: { message: "Provide authJson (string/object) or accessToken (string)", type: "invalid_request_error" },
          })
        }

        const effectiveTargetId = targetId || (!createNew && store.getDefaultAccount()?.id) || ""
        const saved = store.upsertAccount({
          accountId: effectiveTargetId,
          label,
          auth: authObj,
          setDefault: setDefault || !store.state.defaultAccountId,
        })
        if (!saved) {
          return sendJson(res, 404, { error: { message: "Target account not found", type: "not_found_error" } })
        }
        invalidateAccountCache(saved.id)
        return sendJson(res, 200, {
          ok: true,
          ...respMeta,
          account: {
            ...summarizeAccount(saved, store.state.defaultAccountId),
            callerKey: saved.callerKey,
          },
        })
      }

      const targetPath = normalizeGatewayPath(pathname)
      if (!targetPath) {
        return sendJson(res, 404, { error: { message: `Not found: ${method} ${pathname}`, type: "not_found_error" } })
      }

      if (targetPath === "/v1/models" && method !== "GET") {
        return sendJson(res, 405, { error: { message: "Method not allowed", type: "invalid_request_error" } })
      }
      if (targetPath !== "/v1/models" && method !== "POST") {
        return sendJson(res, 405, { error: { message: "Method not allowed", type: "invalid_request_error" } })
      }

      const explicitId = String(req.headers["x-account-id"] || "").trim()
      const pinnedByKey = authCheck.mode === "account"
      const defaultRoute = !pinnedByKey && !explicitId
      let routedAccount, keySource
      if (pinnedByKey) {
        routedAccount = authCheck.account
        keySource = "account-key"
      } else {
        routedAccount = explicitId ? store.getAccountById(explicitId) : store.getDefaultAccount()
        keySource = explicitId ? "admin-select" : "admin-default"
        if (authCheck.mode === "session") keySource = "ui-session"
      }
      routeInfo = { accountId: routedAccount?.id || "", accountLabel: routedAccount?.label || "", keySource }
      if (!routedAccount && explicitId) {
        return sendJson(res, 404, { error: { message: "Requested account not found", type: "not_found_error" } })
      }
      if (routedAccount && !routedAccount.enabled) {
        const message = pinnedByKey ? "This API key's account has been disabled." : "Requested account is disabled"
        store.recordErrorLog({ ...routeInfo, method, path: targetPath, status: 403, errorType: "permission_error", errorCode: "account_disabled", message })
        return sendJson(res, 403, { error: { message, type: "permission_error" } })
      }

      const startedAt = Date.now()
      const startTime = performance.now()
      const bodyBuf = method === "GET" ? Buffer.alloc(0) : await readBody(MAX_BODY_BYTES)
      let reqModel = ""
      let normModel = ""
      let previousResponseId, parsedBody
      let sessionKey = ""
      let toolCallIds = []
      const contentType = String(req.headers["content-type"] || "")
      const isMultipartImage =
        (targetPath === "/v1/images/generations" || targetPath === "/v1/images/edits") &&
        contentType.toLowerCase().includes("multipart/form-data")
      if (method === "POST" && bodyBuf.length > 0 && !isMultipartImage) {
        try {
          parsedBody = JSON.parse(bodyBuf.toString("utf8"))
          reqModel = String(parsedBody?.model || "")
          normModel = normalizeModelKey(reqModel)
          if (defaultRoute && targetPath === "/v1/responses" && typeof parsedBody?.previous_response_id === "string") {
            previousResponseId = parsedBody.previous_response_id.trim()
          }
          if (defaultRoute) {
            sessionKey = extractSessionKey(req, parsedBody)
            toolCallIds = extractTrailingToolCallIds(parsedBody)
          }
          const parsedMeta = summarizeIncomingPayload(targetPath, parsedBody)
          pushDebug(parsedMeta)
          console.log(`[gateway-meta] ${parsedMeta.path} model=${parsedMeta.model} tools=${parsedMeta.toolCount} names=${parsedMeta.tools.map((t) => t.name || t.type).join(",")}`)
        } catch {
          return sendJson(res, 400, { error: { message: "Invalid JSON request body", type: "invalid_request_error" } })
        }
      } else if (isMultipartImage) {
        reqModel = "gpt-image-2"
        normModel = normalizeModelKey(reqModel)
        if (defaultRoute) sessionKey = extractSessionKey(req, null)
      } else if (defaultRoute) {
        sessionKey = extractSessionKey(req, null)
      }
      const scopedSessionKey = sessionKey ? `${normModel}\0${sessionKey}` : ""

      const forwardHeaders = new Headers()
      for (const hName of [
        "content-type",
        "accept",
        "x-codex-service-tier",
        "x-codex-context-window",
        "x-codex-reasoning-effort",
        "x-codex-image-route",
        "anthropic-version",
      ]) {
        const val = req.headers[hName]
        if (typeof val === "string" && val.trim()) {
          forwardHeaders.set(hName, val)
        }
      }

      const targetUrl = `${VIRTUAL_ORIGIN}${targetPath}${urlObj.search}`
      const init = { method, headers: forwardHeaders, body: method === "GET" ? undefined : bodyBuf, signal: reqAbort.signal }
      const requestStats = { requestId: crypto.randomUUID(), method, path: targetPath, model: reqModel, keySource }
      // The account list can change while reading an upload.
      if (defaultRoute) routedAccount = store.getDefaultAccount()
      const attempted = new Set()
      let candidates = []
      if (defaultRoute && routedAccount) {
        const baseCandidates = [routedAccount, ...store.listAccounts().filter((a) => a !== routedAccount)]
        // Prefer the account holding this conversation's live cloud thread / prompt cache:
        // pending tool call -> previous_response_id -> explicit session/prompt_cache_key.
        let stickyAccount = null
        for (const cid of toolCallIds) {
          stickyAccount = lookupSticky(stickyByToolCallId, cid)
          if (stickyAccount) break
        }
        if (!stickyAccount && previousResponseId) stickyAccount = lookupSticky(stickyByResponseId, previousResponseId)
        if (!stickyAccount && scopedSessionKey) stickyAccount = lookupSticky(stickyBySessionKey, scopedSessionKey)
        if (stickyAccount) {
          candidates = [stickyAccount, ...baseCandidates.filter((a) => a !== stickyAccount)]
        } else if (scopedSessionKey || spreadUnpinned) {
          // Spread concurrent unpinned requests across healthy accounts by least in-flight load,
          // preserving default-account priority on ties when idle.
          candidates = baseCandidates
            .map((a, idx) => ({ a, idx, load: getInFlight(a) }))
            .sort((x, y) => (x.load - y.load) || (x.idx - y.idx))
            .map((x) => x.a)
        } else {
          candidates = baseCandidates
        }
      }
      const nextHealthy = () => candidates.find((a) =>
        !attempted.has(a.id) && isAccountUsable(a) && !getEffectiveCooldown(a, normModel))
      const nextSoftFallback = () => {
        if (!softCooldownFallback) return undefined
        const now = Date.now()
        const soft = []
        for (let idx = 0; idx < candidates.length; idx++) {
          const a = candidates[idx]
          if (attempted.has(a.id) || !isAccountUsable(a)) continue
          const acctCd = accountHealth.get(a)
          if (acctCd?.until > now && (acctCd.status === 401 || acctCd.status === 429)) continue
          const cd = getEffectiveCooldown(a, normModel)
          if (!cd || cd.status === 401 || cd.status === 429) continue
          soft.push({ a, idx, load: getInFlight(a), until: cd.until })
        }
        if (!soft.length) return undefined
        soft.sort((x, y) => (x.load - y.load) || (x.until - y.until) || (x.idx - y.idx))
        return soft[0].a
      }
      if (candidates.length) {
        routedAccount = nextHealthy() || nextSoftFallback()
        if (!routedAccount) {
          const enabled = candidates.filter((a) => a.enabled)
          if (!enabled.length) {
            return sendJson(res, 403, { error: { message: "Default account is disabled", type: "permission_error" } })
          }
          const earliest = enabled.reduce((until, a) => {
            const cd = getEffectiveCooldown(a, normModel)
            return cd ? Math.min(until, cd.until) : until
          }, Infinity)
          const retryAfter = Number.isFinite(earliest) ? Math.max(1, Math.ceil((earliest - Date.now()) / 1000)) : 1
          const message = "All enabled upstream accounts are cooling down"
          store.recordRequestStats({ ...requestStats, status: 503, error: message, errorCode: "accounts_cooling_down" })
          return sendJson(res, 503, { error: { type: "service_unavailable_error", code: "accounts_cooling_down", message } },
            { "Retry-After": String(retryAfter) })
        }
      }

      const upstreamTimer = setTimeout(() => reqAbort.abort(Object.assign(new Error("Upstream response timed out"), {
        statusCode: 504,
      })), upstreamTimeoutMs)
      upstreamTimer.unref?.()
      let webRes, attemptStartedAt, attemptError, attemptErrorCode
      let failoverCount = 0
      let trackedInFlightAccount = null
      const acquireInFlight = (acct) => {
        if (!acct || trackedInFlightAccount === acct) return
        if (trackedInFlightAccount) {
          inFlightByAccount.set(trackedInFlightAccount, Math.max(0, getInFlight(trackedInFlightAccount) - 1))
        }
        trackedInFlightAccount = acct
        inFlightByAccount.set(acct, getInFlight(acct) + 1)
      }
      const releaseInFlight = () => {
        if (!trackedInFlightAccount) return
        inFlightByAccount.set(trackedInFlightAccount, Math.max(0, getInFlight(trackedInFlightAccount) - 1))
        trackedInFlightAccount = null
      }
      // Raw translator usage also covers images, large JSON bodies and streams that omit usage on the wire.
      let upstreamUsage
      init[GATEWAY_REQUEST] = {
        startTime,
        parsedBody,
        // Only default-route Responses can carry their history across an account switch.
        priorTurns: defaultResponseHistory.get(previousResponseId)?.replayTurns,
        onComplete({ usage, responseId, replayTurns, toolCalls }) {
          upstreamUsage = usage?.estimated ? null : usage
          if (defaultRoute && routedAccount && isAccountUsable(routedAccount)) {
            if (scopedSessionKey) setBoundedSticky(stickyBySessionKey, scopedSessionKey, routedAccount, MAX_STICKY_ENTRIES)
            if (responseId) setBoundedSticky(stickyByResponseId, responseId, routedAccount, sessionManager.maxChains)
            if (Array.isArray(toolCalls)) {
              for (const tc of toolCalls) {
                if (typeof tc?.callId === "string" && tc.callId.trim()) {
                  setBoundedSticky(stickyByToolCallId, tc.callId.trim(), routedAccount, MAX_STICKY_ENTRIES)
                }
              }
            }
          }
          if (defaultRoute && responseId && replayTurns?.length) {
            defaultResponseHistory.set(responseId, { replayTurns })
          }
        },
      }
      try {
        try {
          while (true) {
            attemptStartedAt = Date.now()
            attemptError = ""
            attemptErrorCode = ""
            upstreamUsage = undefined
            routeInfo = {
              accountId: routedAccount?.id || "", accountLabel: routedAccount?.label || "",
              keySource: routedAccount ? keySource : "local-fallback",
            }
            // Invalidating the account on credential replacement detaches any in-flight health updates.
            let health = accountHealth.get(routedAccount)
            if (defaultRoute && routedAccount && !health) {
              health = { status: 0, until: 0 }
              accountHealth.set(routedAccount, health)
            }
            let modelHealthMap = modelCooldowns.get(routedAccount)
            if (defaultRoute && routedAccount && !modelHealthMap) {
              modelHealthMap = new Map()
              modelCooldowns.set(routedAccount, modelHealthMap)
            }
            if (routedAccount) {
              attempted.add(routedAccount.id)
              acquireInFlight(routedAccount)
            }
            // Bound only setup with a healthy alternative. Once admission (or an
            // existing tool turn) starts, let the chosen model finish unchanged.
            const alternative = nextHealthy()
            const watchdog = setupTimeoutMs > 0 && alternative && targetPath !== "/v1/models" ? new AbortController() : null
            const attemptSignal = watchdog ? AbortSignal.any([reqAbort.signal, watchdog.signal]) : reqAbort.signal
            let setupTimer
            const setupDeadline = watchdog && new Promise((_, reject) => {
              setupTimer = setTimeout(() => {
                const error = Object.assign(new Error("Upstream setup timed out before admission"), {
                  statusCode: 504, code: "upstream_setup_timeout",
                })
                watchdog.abort(error)
                reject(error)
              }, setupTimeoutMs)
              setupTimer.unref?.()
            })
            const clearSetup = () => clearTimeout(setupTimer)
            const attemptInit = { ...init, signal: attemptSignal, [GATEWAY_REQUEST]: {
              ...init[GATEWAY_REQUEST],
              onAdmissionStart: clearSetup,
              onComplete(result) {
                if (!attemptSignal.aborted) init[GATEWAY_REQUEST].onComplete(result)
              },
            } }
            try {
              // The plugin checks its signal at the admission boundary. Late
              // responses from aborted setup attempts never reach the client.
              const upstream = fetchFromAccount(routedAccount, targetUrl, attemptInit).then((response) => {
                if (attemptSignal.aborted) {
                  response.body?.cancel().catch(() => {})
                  attemptSignal.throwIfAborted()
                }
                return response
              })
              webRes = await (setupDeadline ? Promise.race([upstream, setupDeadline]) : upstream)
            } catch (err) {
              const reason = attemptSignal.reason || err
              if (reqAbort.signal.aborted && !reason.statusCode) throw reason
              const status = errorStatus(reason)
              if (watchdog?.signal.aborted) {
                attemptErrorCode = reason.code
                sessionManager.metrics.setupTimeouts++
              }
              attemptError = sanitizeErrorMessage(reason.message) || `HTTP ${status}`
              webRes = Response.json({ error: {
                message: status >= 500 && !attemptErrorCode ? "Gateway internal error" : attemptError,
                type: status >= 500 ? "server_error" : "invalid_request_error",
                ...(attemptErrorCode ? { code: attemptErrorCode } : {}),
              } }, { status })
              if (status === 503 && (reason?.[MODEL_CAPACITY] || isModelCapacityError(reason?.message, reason?.code))) {
                webRes[MODEL_CAPACITY] = true
              }
            } finally {
              clearSetup()
            }

            const isModelCapacity = webRes.status === 503 && Boolean(webRes[MODEL_CAPACITY]) && Boolean(normModel)
            const cooldownMs = isModelCapacity ? MODEL_CAPACITY_COOLDOWN_MS : ACCOUNT_COOLDOWN_MS[webRes.status]
            if (!defaultRoute || !routedAccount || !cooldownMs || webRes[VISIBLE_OUTPUT] || reqAbort.signal.aborted) {
              if (defaultRoute && routedAccount && webRes.ok && scopedSessionKey && isAccountUsable(routedAccount)) {
                setBoundedSticky(stickyBySessionKey, scopedSessionKey, routedAccount, MAX_STICKY_ENTRIES)
              }
              break
            }
            const until = Date.now() + cooldownMs
            // A late failure must not penalize newly imported credentials or shorten a longer cooldown.
            if (isModelCapacity) {
              const existing = modelHealthMap.get(normModel)
              if (!existing || until > existing.until) {
                modelHealthMap.set(normModel, { status: 503, until, reason: "model_capacity" })
              }
            } else if (until > health.until) {
              health.status = webRes.status
              health.until = until
            }
            const next = nextHealthy()
            if (!next) break
            // Drop the failed body before forwarding any headers. Its producer may still be streaming.
            webRes.body?.cancel().catch(() => {})
            store.recordRequestStats({
              ...requestStats, ...routeInfo, failoverTo: next, status: webRes.status,
              latencyMs: Date.now() - attemptStartedAt, errorCode: attemptErrorCode,
              error: attemptError || `HTTP ${webRes.status} ${http.STATUS_CODES[webRes.status]}`,
            })
            failoverCount += 1
            routedAccount = next
          }
        } finally {
          clearTimeout(upstreamTimer)
        }

        await pipeWebResponse(webRes, res, {
          usageKnown: upstreamUsage !== undefined,
          signal: reqAbort.signal.aborted ? undefined : reqAbort.signal,
          onFinish: (result) => store.recordRequestStats({
            ...requestStats, ...routeInfo, ...result, error: attemptError || result.error,
            errorCode: attemptErrorCode || result.errorCode,
            usage: upstreamUsage === undefined ? result.usage : upstreamUsage,
            latencyMs: Date.now() - startedAt, attemptLatencyMs: Date.now() - attemptStartedAt, failoverCount,
          }),
        })
      } finally {
        releaseInFlight()
      }
    } catch (err) {
      if (err?.statusCode === 413) {
        if (normalizeGatewayPath(pathname)) {
          store.recordErrorLog({
            ...routeInfo,
            method,
            path: pathname,
            status: 413,
            errorType: "invalid_request_error",
            errorCode: "payload_too_large",
            message: "Request body too large",
          })
        }
        return sendJson(res, 413, { error: { message: "Request body too large", type: "invalid_request_error" } }, { Connection: "close" })
      }
      if (reqAbort.signal.aborted && !reqAbort.signal.reason?.statusCode) {
        if (!res.writableEnded) res.end()
        return
      }
      const status = errorStatus(reqAbort.signal.reason || err)
      console.error(`[gateway] ${method} ${pathname} HTTP ${status}`)
      if (normalizeGatewayPath(pathname)) {
        store.recordErrorLog({
          ...routeInfo,
          method,
          path: pathname,
          status,
          errorType: status >= 500 ? "server_error" : "invalid_request_error",
          message: err?.message || "Gateway internal error",
        })
      }
      return sendJson(res, status, {
        error: {
          message: status >= 500 ? "Gateway internal error" : sanitizeErrorMessage(err?.message) || "Request failed",
          type: status >= 500 ? "server_error" : "invalid_request_error",
        },
      })
    } finally {
      res.off("close", onClose)
      req.off("aborted", onClose)
      socket.off("close", onClose)
      if (keepRequest) {
        req._readableState.autoDestroy = true
        if (req.readableEnded) req.destroy()
      }
    }
  })

  server.once("close", () => {
    store.flushStats()
    sessionManager.destroy()
    for (const context of accountContexts.values()) context.sessions.destroy()
    accountContexts.clear()
    defaultResponseHistory.clear()
    stickyBySessionKey.clear()
    stickyByResponseId.clear()
    stickyByToolCallId.clear()
  })
  return { server, store, plugin: sharedPlugin }
}

export async function startGatewayServer({
  host = process.env.GATEWAY_HOST || DEFAULT_HOST,
  port = Number(process.env.GATEWAY_PORT || DEFAULT_PORT),
  statePath,
  apiKey = process.env.GATEWAY_API_KEY || "",
  setupTimeoutMs = Number(process.env.GATEWAY_SETUP_TIMEOUT_MS ?? DEFAULT_SETUP_TIMEOUT_MS),
  statsFlushMs = DEFAULT_STATS_FLUSH_MS,
} = {}) {
  const actualPort = Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_PORT
  const { server, store, plugin } = await createGatewayServer({ statePath, apiKey, setupTimeoutMs, statsFlushMs })

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(actualPort, host)
  })

  const boundPort = server.address()?.port ?? actualPort
  const stop = () =>
    new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })

  return { server, store, plugin, host, port: boundPort, stop }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startGatewayServer()
    .then(({ host, port, store, stop }) => {
      const shutdown = () => {
        store.flushStats()
        stop().catch(() => { process.exitCode = 1 })
      }
      process.once("SIGTERM", shutdown)
      process.once("SIGINT", shutdown)
      console.log(`[opencode-codex-aeon-auth] HTTP gateway & Web UI listening on http://${host}:${port}`)
      console.log(`[opencode-codex-aeon-auth] State file: ${store.filePath}`)
      console.log(`[opencode-codex-aeon-auth] Admin API key: ${maskSecret(store.getApiKey())}`)
      console.log(`[opencode-codex-aeon-auth] Configured accounts: ${store.listAccounts().length}`)
    })
    .catch((err) => {
      console.error("[opencode-codex-aeon-auth] Failed to start:", err?.message || err)
      process.exit(1)
    })
}
