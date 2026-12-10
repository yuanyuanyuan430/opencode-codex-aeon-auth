// Codex Cloud app-server backend: auth headers, unary gRPC-JSON calls, errors and discovery (models, rate limits, threads).
import {
  ASB_GRPC_URL,
  ASB_MODEL_CATALOG_MAX_BYTES,
  ASB_MODEL_CATALOG_TIMEOUT_MS,
  ASB_RPC_TIMEOUT_MS,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "../constants.mjs"

export class AsbRpcError extends Error {
  constructor(message, { code, httpStatus, body, signIn } = {}) {
    super(message)
    this.name = "AsbRpcError"
    this.code = code
    this.httpStatus = httpStatus
    this.body = body
    if (signIn) this.signIn = signIn
  }
}

function contextErrorCode(code) {
  return typeof code === "string" && /(?:CONTEXT_WINDOW|CONTEXT_LENGTH|INPUT_TOO_LONG|PROMPT_TOO_LONG|(?:^|_)TOO_LONG(?:$|_))/i.test(code)
}

export function isContextOverflow(err) {
  if (Number(err?.httpStatus) !== 400) return false
  const detail = err.body?.error || err.body
  return [err.code, detail?.code, detail?.codexErrorInfo?.string, detail?.codexErrorInfo].some(contextErrorCode) ||
    /context (?:window|length).*(?:exceed|limit|too (?:long|large))|exceed.*context (?:window|length)|(?:input|prompt) (?:is )?too long/i.test(err.message)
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
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  }
  if (cred.accountId) {
    headers["ChatGPT-Account-Id"] = cred.accountId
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
