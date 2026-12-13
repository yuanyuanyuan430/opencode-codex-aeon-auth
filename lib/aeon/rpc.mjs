// Codex Cloud app-server backend: auth headers, unary gRPC-JSON calls, errors and discovery (models, rate limits, threads).
import {
  ASB_GRPC_URL,
  ASB_MODEL_CATALOG_MAX_BYTES,
  ASB_MODEL_CATALOG_TIMEOUT_MS,
  ASB_RPC_TIMEOUT_MS,
  CHATGPT_CODEX_IMAGES_EDIT_URL,
  CHATGPT_CODEX_IMAGES_GEN_URL,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_IMAGE_MODEL_ID,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  MAX_MODEL_CONTEXT_WINDOW,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "../constants.mjs"
import { extractTokenMeta, sanitizeUpstreamAccountId } from "../auth.mjs"

export function extractCodexErrorInfo(errObj) {
  if (!errObj || typeof errObj !== "object") return ""
  const info = errObj.codexErrorInfo ?? errObj.codex_error_info ?? errObj.errorInfo
  if (typeof info === "string") return info
  if (info && typeof info === "object") {
    if (typeof info.string === "string" && info.string.trim()) return info.string.trim()
    const keys = Object.keys(info)
    if (keys.length > 0) return keys[0]
  }
  return ""
}

function inferHttpStatusFromErrorMeta(type, code) {
  const t = String(type || "").toLowerCase()
  const c = String(code || "").toLowerCase()
  if (
    t === "invalid_request_error" ||
    c === "invalid_json_schema" ||
    c === "invalid_value" ||
    c === "missing_required_parameter" ||
    c === "invalid_function_parameters" ||
    c === "context_length_exceeded"
  ) {
    return 400
  }
  if (t === "authentication_error" || c === "invalid_api_key" || c === "token_revoked") return 401
  if (t === "permission_error" || c === "permission_denied") return 403
  if (t === "not_found_error" || c === "not_found") return 404
  if (t === "rate_limit_error" || c === "rate_limit_exceeded") return 429
  if (t === "overloaded_error" || c === "server_overloaded") return 503
  return undefined
}

function tryParseEmbeddedJsonObject(raw) {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

/** Unwraps OpenAI-style JSON error envelopes embedded inside ASB error messages. */
export function parseEmbeddedUpstreamError(errOrMsg) {
  const candidates = []
  if (typeof errOrMsg === "string") {
    candidates.push(errOrMsg)
  } else if (errOrMsg && typeof errOrMsg === "object") {
    if (typeof errOrMsg.message === "string") candidates.push(errOrMsg.message)
    if (typeof errOrMsg.body === "string") candidates.push(errOrMsg.body)
    if (errOrMsg.body && typeof errOrMsg.body === "object") {
      if (typeof errOrMsg.body.error?.message === "string") candidates.push(errOrMsg.body.error.message)
      if (typeof errOrMsg.body.message === "string") candidates.push(errOrMsg.body.message)
      if (errOrMsg.body.error && typeof errOrMsg.body.error === "object") candidates.push(errOrMsg.body)
    }
    if (errOrMsg.error && typeof errOrMsg.error === "object") {
      if (typeof errOrMsg.error.message === "string") candidates.push(errOrMsg.error.message)
      candidates.push(errOrMsg)
    }
  }
  for (const cand of candidates) {
    const obj = typeof cand === "string" ? tryParseEmbeddedJsonObject(cand) : cand
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue
    const inner = obj.error && typeof obj.error === "object" && !Array.isArray(obj.error) ? obj.error : obj
    const rawStatus = Number(obj.status ?? obj.httpStatus ?? inner.status ?? inner.httpStatus ?? 0)
    const type =
      typeof inner.type === "string" && inner.type && inner.type !== "error"
        ? inner.type
        : typeof obj.type === "string" && obj.type && obj.type !== "error"
          ? obj.type
          : ""
    const code =
      typeof inner.code === "string" && inner.code
        ? inner.code
        : typeof obj.code === "string" && obj.code
          ? obj.code
          : ""
    const param =
      typeof inner.param === "string" && inner.param
        ? inner.param
        : typeof obj.param === "string" && obj.param
          ? obj.param
          : ""
    const message =
      typeof inner.message === "string" && inner.message
        ? inner.message
        : typeof obj.message === "string" && obj.message
          ? obj.message
          : ""
    const explicitStatus = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined
    const inferredStatus = explicitStatus ?? inferHttpStatusFromErrorMeta(type, code)
    if (explicitStatus || type || code || param) {
      return {
        httpStatus: inferredStatus,
        type: type || undefined,
        code: code || undefined,
        param: param || undefined,
        message: message || undefined,
      }
    }
  }
  return null
}

export class AsbRpcError extends Error {
  constructor(
    message,
    { code, httpStatus, body, signIn, codexErrorInfo, contextWindowExceeded, retryAfter, errorType, errorCode, param } = {},
  ) {
    super(message)
    this.name = "AsbRpcError"
    const embedded = parseEmbeddedUpstreamError({ message, body })
    this.code = code
    this.httpStatus = httpStatus ?? embedded?.httpStatus
    this.body = body
    if (signIn) this.signIn = signIn
    if (codexErrorInfo) this.codexErrorInfo = codexErrorInfo
    if (retryAfter) this.retryAfter = String(retryAfter)
    const resolvedType = errorType || embedded?.type
    const resolvedCode = errorCode || embedded?.code
    const resolvedParam = param || embedded?.param
    if (resolvedType) this.errorType = String(resolvedType)
    if (resolvedCode) this.errorCode = String(resolvedCode)
    if (resolvedParam) this.param = String(resolvedParam)
    if (contextWindowExceeded) this.contextWindowExceeded = true
  }
}

function contextErrorCode(code) {
  return typeof code === "string" && /(?:CONTEXT_WINDOW|CONTEXT_LENGTH|MODEL_CONTEXT_WINDOW|INPUT_TOO_LONG|PROMPT_TOO_LONG|PAYLOAD_TOO_LARGE|REQUEST_TOO_LARGE|WEBSOCKET_MESSAGE_TOO_LARGE|(?:^|_)TOO_LONG(?:$|_))/i.test(code)
}

export function isContextOverflow(err) {
  if (!err) return false
  if (err.contextWindowExceeded === true) return true
  const status = Number(err?.httpStatus || 0)
  if (status !== 400 && status !== 413) return false
  const detail = err.body?.error || err.body
  const info = extractCodexErrorInfo(detail)
  return [err.code, err.errorCode, err.codexErrorInfo, info, detail?.code, detail?.codexErrorInfo?.string, detail?.codexErrorInfo].some(contextErrorCode) ||
    /context (?:window|length).*(?:exceed|limit|full|too (?:long|large))|exceed.*context (?:window|length)|ran out of room in the model's context window|(?:input|prompt) (?:is )?too long|too many tokens|(?:payload|message) too large|received message larger than max/i.test(String(err.message || ""))
}

export function rpcErrorStatus(code, status) {
  if (status >= 400) return status
  if (contextErrorCode(code)) return 400
  return ({
    UNAUTHENTICATED: 401, 16: 401, RESOURCE_EXHAUSTED: 429, 8: 429,
    UNAVAILABLE: 503, 14: 503, DEADLINE_EXCEEDED: 504, 4: 504,
  })[code] || status
}

export function isTransientRpcError(err) {
  if (err?.name === "AbortError" || err?.signIn === "expired" || [401, 429].includes(Number(err?.httpStatus))) return false
  if (err instanceof AsbRpcError) {
    return err.code === "DEADLINE_EXCEEDED" || err.code === 4 || [502, 503, 504].includes(Number(err.httpStatus))
  }
  // fetch() network failures (TypeError: fetch failed, ECONNRESET, ...).
  return true
}

export async function retryTransient(operation, signal, delays = [250, 750]) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await operation()
    } catch (err) {
      if (signal?.aborted || attempt >= delays.length || !isTransientRpcError(err)) throw err
      await sleepWithSignal(delays[attempt], signal)
    }
  }
}

export function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"))
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason ?? new Error("aborted"))
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export function isThreadAccessOrMissingError(err) {
  if (!err) return false
  const status = Number(err.httpStatus || 0)
  if (status === 403 || status === 404) return true
  const msg = String(err.message || "").toLowerCase()
  return (
    msg.includes("thread access denied") ||
    msg.includes("thread not found") ||
    msg.includes("is archived") ||
    msg.includes("unknown thread")
  )
}

export function classifyCloudTurnError(ep) {
  const errObj = ep?.error && typeof ep.error === "object" ? ep.error : {}
  const infoStr = String(
    errObj?.codexErrorInfo?.string ||
    (typeof errObj?.codexErrorInfo === "string" ? errObj.codexErrorInfo : "") || errObj.code ||
    "",
  )
  const additional = String(errObj?.additionalDetails || "").trim()
  const baseMsg = String(errObj?.message || ep?.message || "Cloud turn error").trim()
  const msg = additional && !baseMsg.includes(additional)
    ? (/^reconnecting\b/i.test(baseMsg) ? additional : `${baseMsg}: ${additional}`)
    : baseMsg

  let httpStatus = 502
  let signIn
  if (/SERVER_OVERLOADED|OVERLOADED|CAPACITY/i.test(infoStr) || /at capacity|overloaded|try a different model/i.test(msg)) {
    httpStatus = 503
  } else if (/USAGE_LIMIT|RATE_LIMIT/i.test(infoStr) || /rate limit|too many requests|usage limit/i.test(msg)) {
    httpStatus = 429
  } else if (/UNAUTHORIZED|UNAUTHENTICATED|AUTH/i.test(infoStr) || /unauthorized|invalid_token/i.test(msg)) {
    httpStatus = 401
    signIn = "expired"
  } else if (contextErrorCode(infoStr) || /context.*(?:length|window)|too long/i.test(msg)) {
    httpStatus = 400
  }

  return { msg, infoStr, httpStatus, signIn }
}

export function buildAsbHeaders(cred, accept = "application/json") {
  if (!cred?.accessToken) {
    const err = new Error("Codex Aeon is not signed in (missing ChatGPT access_token)")
    err.signIn = "expired"
    throw err
  }
  const meta = extractTokenMeta(cred.accessToken, cred.idToken, cred.accountId)
  const accountId = sanitizeUpstreamAccountId(cred.accountId) || meta.accountId
  const isFedramp = cred.isFedramp === true || meta.isFedramp === true
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  }
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId
  }
  if (isFedramp) {
    headers["X-OpenAI-Fedramp"] = "true"
  }
  return headers
}

function timeoutError(method, ms) {
  return new AsbRpcError(`ASB ${method} timed out after ${Math.round(ms / 1000)}s`, {
    code: "DEADLINE_EXCEEDED",
    httpStatus: 504,
  })
}

export async function readBoundedText(res, maxBytes, method) {
  if (!maxBytes || !res.body || typeof res.body.getReader !== "function") {
    const text = await res.text()
    if (maxBytes && Buffer.byteLength(text) > maxBytes) {
      throw new AsbRpcError(`ASB ${method} response exceeded ${maxBytes} bytes`, { httpStatus: 502 })
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        reader.cancel().catch(() => {})
        throw new AsbRpcError(`ASB ${method} response exceeded ${maxBytes} bytes`, { httpStatus: 502 })
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, total).toString("utf8")
  } finally {
    reader.releaseLock()
  }
}

export async function callAsbUnary(
  method,
  request,
  cred,
  { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, timeoutMs = ASB_RPC_TIMEOUT_MS, maxBytes = 0, background = false } = {},
) {
  // Bound the whole unary call (headers, body and parse), as the official client does.
  const timeoutCtl = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => timeoutCtl.abort(), timeoutMs) : null
  if (background) timer?.unref?.()
  const combined = signal ? AbortSignal.any([signal, timeoutCtl.signal]) : timeoutCtl.signal
  let res
  let rawText
  try {
    res = await fetchImpl(grpcUrl, {
      method: "POST",
      headers: buildAsbHeaders(cred, "application/json"),
      body: JSON.stringify({ method, request: request ?? {} }),
      signal: combined,
      redirect: "error",
    })
    rawText = await readBoundedText(res, maxBytes, method)
  } catch (err) {
    if (timeoutCtl.signal.aborted && !signal?.aborted) throw timeoutError(method, timeoutMs)
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }

  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : {}
  } catch {
    parsed = null
  }

  if (!res.ok) {
    const trimmedRaw = String(rawText || "").trim()
    const compactRaw = /^<!doctype\s+html\b|^<html\b/i.test(trimmedRaw)
      ? `upstream gateway HTML error page (HTTP ${res.status})`
      : trimmedRaw.slice(0, 300)
    const msg = parsed?.message || parsed?.detail || parsed?.error?.message || compactRaw || `HTTP ${res.status}`
    const signIn = res.status === 401 ? "expired" : undefined
    throw new AsbRpcError(`ASB ${method} failed (HTTP ${res.status}): ${msg}`, {
      code: parsed?.code ?? parsed?.error?.code,
      httpStatus: res.status,
      body: parsed ?? rawText,
      signIn,
    })
  }

  if (parsed && typeof parsed === "object" && "code" in parsed && "message" in parsed && !("thread" in parsed) && !("data" in parsed)) {
    throw new AsbRpcError(`ASB ${method} RPC error (${parsed.code}): ${parsed.message}`, {
      code: parsed.code,
      httpStatus: rpcErrorStatus(parsed.code, res.status),
      body: parsed,
    })
  }

  return parsed ?? {}
}

export async function listLiveModels(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_MODELS, { limit: 100 }, cred, {
    fetchImpl,
    signal,
    grpcUrl,
    timeoutMs: ASB_MODEL_CATALOG_TIMEOUT_MS,
    maxBytes: ASB_MODEL_CATALOG_MAX_BYTES,
  })
  const values = res?.data?.values
  if (!Array.isArray(values) || values.length === 0) return []

  const defaultsById = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))
  return values
    .filter((m) => m && !m.hidden && (m.id || m.model))
    .map((m) => {
      const id = String(m.id || m.model)
      const fallback = defaultsById.get(id)
      const displayName = String(m.displayName || fallback?.displayName || id)
      const efforts = Array.isArray(m.supportedReasoningEfforts?.values)
        ? m.supportedReasoningEfforts.values
            .map((e) => e?.reasoningEffort)
            .filter((x) => typeof x === "string" && x)
        : fallback?.efforts || ["low", "medium", "high", "xhigh", "max"]
      const modalities = Array.isArray(m.inputModalities?.values) ? m.inputModalities.values : null
      const image = modalities ? modalities.some((x) => String(x).includes("IMAGE")) : (fallback?.image ?? true)
      const rawTiers = [
        ...(Array.isArray(m.additionalSpeedTiers?.values) ? m.additionalSpeedTiers.values : []),
        ...(Array.isArray(m.serviceTiers?.values) ? m.serviceTiers.values.map((t) => t?.id) : []),
      ]
      const serviceTiers = [...new Set(rawTiers.map((t) => normalizeServiceTier(t, null)).filter(Boolean))]
      const familyMatch = id.match(/^gpt-([0-9]+(?:\.[0-9]+)?)/i)
      return {
        id,
        displayName,
        name: `${DISPLAY_PREFIX}${displayName}`,
        description: String(m.description || ""),
        context: fallback?.context || 272000,
        maxContext: fallback?.maxContext || MAX_MODEL_CONTEXT_WINDOW,
        output: fallback?.output || 128000,
        efforts: efforts.length ? efforts : ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: normalizeEffort(m.defaultReasoningEffort, fallback?.defaultEffort || "medium"),
        serviceTiers: serviceTiers.length ? serviceTiers : (fallback?.serviceTiers || ["fast"]),
        family: fallback?.family || (familyMatch ? familyMatch[1] : "other"),
        latest: fallback?.latest ?? false,
        image,
      }
    })
}

export async function readAccountRateLimits(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.READ_RATE_LIMITS, {}, cred, { fetchImpl, signal, grpcUrl })
  const rl = res?.rateLimits || res?.rateLimitsByLimitId?.values?.codex || null
  if (!rl) return null
  return rl
}

export async function readWhamUsage(cred, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(CHATGPT_WHAM_USAGE_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${cred.accessToken}`,
      ...(cred.accountId ? { "ChatGPT-Account-Id": cred.accountId } : {}),
      originator: CODEX_ORIGINATOR,
      "User-Agent": CODEX_USER_AGENT,
    },
    signal,
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export async function listThreads(cred, { limit = 20, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_THREADS, { limit }, cred, { fetchImpl, signal, grpcUrl })
  if (Array.isArray(res?.data?.values)) return res.data.values
  if (Array.isArray(res?.data)) return res.data
  return []
}

const DIRECT_IMAGE_BACKGROUNDS = new Set(["transparent", "opaque", "auto"])
const DIRECT_IMAGE_QUALITIES = new Set(["low", "medium", "high", "auto"])
const DIRECT_IMAGE_FORMATS = new Set(["png", "jpeg", "webp"])

/**
 * Calls Codex's native direct image endpoints:
 * - POST https://chatgpt.com/backend-api/codex/images/generations
 * - POST https://chatgpt.com/backend-api/codex/images/edits
 * Uses independent 24h imagegen_premium quota pool and marks transport/CF/404/5xx
 * errors with allowDotFallback = true so callers can fall back seamlessly to aeon_child.
 */
export async function callDirectCodexImages(
  cred,
  reqData,
  {
    fetchImpl = fetch,
    signal,
    generationsUrl = CHATGPT_CODEX_IMAGES_GEN_URL,
    editsUrl = CHATGPT_CODEX_IMAGES_EDIT_URL,
    timeoutMs = ASB_RPC_TIMEOUT_MS,
  } = {},
) {
  const isEdit = Boolean(reqData?.isEdit && Array.isArray(reqData?.inputImages) && reqData.inputImages.length > 0)
  const targetUrl = isEdit ? editsUrl : generationsUrl
  const headers = buildAsbHeaders(cred, "application/json")

  const prompt = String(reqData?.prompt || "").trim()
  const payload = {
    prompt,
    model: reqData?.model || DEFAULT_IMAGE_MODEL_ID,
  }
  const n = Number(reqData?.n || 0)
  if (Number.isInteger(n) && n >= 1 && n <= 4) payload.n = n
  if (reqData?.size && typeof reqData.size === "string") payload.size = reqData.size.trim()
  const q = String(reqData?.quality || "").trim().toLowerCase()
  if (DIRECT_IMAGE_QUALITIES.has(q)) payload.quality = q
  const bg = String(reqData?.background || "").trim().toLowerCase()
  if (DIRECT_IMAGE_BACKGROUNDS.has(bg)) payload.background = bg
  const fmtRaw = String(reqData?.outputFormat || "").trim().toLowerCase()
  const fmt = fmtRaw === "jpg" ? "jpeg" : fmtRaw
  if (DIRECT_IMAGE_FORMATS.has(fmt)) payload.output_format = fmt
  if (reqData?.gif && typeof reqData.gif === "object" && !Array.isArray(reqData.gif)) {
    payload.gif = reqData.gif
  }
  if (isEdit) {
    const images = reqData.inputImages.map((url) => ({ image_url: url }))
    if (reqData.maskImage) {
      images.push({ image_url: reqData.maskImage })
      payload.prompt = `${prompt}\n\nNote: the final attached image is an edit mask; modify only the masked/transparent region and preserve the rest.`
    }
    payload.images = images
  }

  const timeoutCtl = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => timeoutCtl.abort(), timeoutMs) : null
  const combined = signal ? AbortSignal.any([signal, timeoutCtl.signal]) : timeoutCtl.signal
  let res
  let rawText
  try {
    res = await fetchImpl(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: combined,
      redirect: "error",
    })
    rawText = await res.text()
  } catch (err) {
    if (signal?.aborted || (err?.name === "AbortError" && !timeoutCtl.signal.aborted)) throw err
    const wrapped = new AsbRpcError(`Direct Codex Images network error: ${err?.message || String(err)}`, {
      httpStatus: timeoutCtl.signal.aborted ? 504 : 502,
      errorCode: timeoutCtl.signal.aborted ? "direct_image_timeout" : "direct_image_network_error",
    })
    wrapped.allowDotFallback = true
    throw wrapped
  } finally {
    if (timer) clearTimeout(timer)
  }

  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : null
  } catch {
    parsed = null
  }

  const retryAfter = res.headers?.get?.("retry-after") || undefined
  const activeLimit = res.headers?.get?.("x-codex-active-limit") || ""
  const requestId = res.headers?.get?.("x-codex-imagegen-request-id") || res.headers?.get?.("x-oai-request-id") || ""

  if (!res.ok) {
    const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null
    const msg =
      errObj?.message ||
      (typeof parsed?.detail === "string" ? parsed.detail : "") ||
      (typeof parsed?.message === "string" ? parsed.message : "") ||
      `Direct Codex Images HTTP ${res.status}`
    const rpcErr = new AsbRpcError(msg, {
      httpStatus: res.status,
      errorType: errObj?.type || undefined,
      errorCode: errObj?.code || undefined,
      param: errObj?.param || undefined,
      retryAfter,
      signIn: res.status === 401 ? "expired" : undefined,
      body: parsed ?? rawText.slice(0, 400),
    })
    const isNonJsonError = !parsed || typeof parsed !== "object"
    const isFallbackStatus = res.status === 403 || res.status === 404 || res.status === 405 || res.status >= 500
    rpcErr.allowDotFallback = Boolean(isFallbackStatus || (isNonJsonError && res.status !== 401 && res.status !== 429))
    throw rpcErr
  }

  if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) {
    const emptyErr = new AsbRpcError("Direct Codex Images returned an empty or non-JSON response", {
      httpStatus: 502,
      errorCode: "direct_image_empty",
      body: rawText.slice(0, 400),
    })
    emptyErr.allowDotFallback = true
    throw emptyErr
  }

  return {
    payload: parsed,
    meta: {
      route: "direct",
      endpoint: targetUrl,
      activeLimit,
      requestId,
      primaryUsedPercent: res.headers?.get?.("x-codex-primary-used-percent") || "",
      primaryWindowMinutes: res.headers?.get?.("x-codex-primary-window-minutes") || "",
    },
  }
}
