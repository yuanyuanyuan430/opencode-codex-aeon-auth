// aeon_child thread lifecycle (prewarm, resume, interrupt) and the Attach NDJSON stream reader.
import { ASB_ATTACH_OPEN_TIMEOUT_MS, ASB_GRPC_URL, PREWARM_RETRY_DELAYS_MS, RPC_METHODS, normalizeServiceTier } from "../constants.mjs"
import { AsbRpcError, buildAsbHeaders, callAsbUnary, readBoundedText, retryTransient, rpcErrorStatus } from "./rpc.mjs"

export async function prewarmAeonChild(
  cred,
  {
    model = "gpt-6.2-sol",
    serviceTier,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    sandbox = "SANDBOX_MODE_DANGER_FULL_ACCESS",
    approvalPolicy = "ASK_FOR_APPROVAL_STRING_NEVER",
    disableApps = true,
    ephemeral = true,
    threadSource = "aeon_child",
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
    retryDelaysMs = PREWARM_RETRY_DELAYS_MS,
    background = false,
  } = {},
) {
  const tier = normalizeServiceTier(serviceTier, null)
  const req = {
    ephemeral,
    threadSource,
    model,
    deferredEnvironment: true,
    enableTokenUsageProjection: true,
  }
  if (tier) req.serviceTier = { string: tier }
  if (sandbox) req.sandbox = sandbox
  if (approvalPolicy) req.approvalPolicy = { string: approvalPolicy }
  if (disableApps) {
    req.config = { features: { flags: { apps: false } } }
  }
  if (Array.isArray(dynamicTools) && dynamicTools.length > 0) {
    req.dynamicTools = { values: dynamicTools }
  }
  if (developerInstructions) req.developerInstructions = String(developerInstructions)
  if (baseInstructions) req.baseInstructions = String(baseInstructions)

  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs : []
  const res = await retryTransient(() => callAsbUnary(RPC_METHODS.PREWARM, req, cred, {
    fetchImpl, signal, grpcUrl, background,
  }), signal, delays)
  const threadId = res?.thread?.id
  if (!threadId) {
    throw new AsbRpcError("ASB ThreadService/Prewarm returned no thread.id", { body: res })
  }
  let appliedServiceTier = tier
  if (res?.serviceTier && typeof res.serviceTier === "object") {
    if (typeof res.serviceTier.string === "string" && res.serviceTier.string.trim()) {
      appliedServiceTier = normalizeServiceTier(res.serviceTier.string, null)
    } else if ("null" in res.serviceTier) {
      appliedServiceTier = null
    }
  }
  return { threadId, thread: res.thread, appliedServiceTier, raw: res }
}

export async function resumeThread(cred, threadId, { wait = true, sharedAccess = false, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  return callAsbUnary(
    RPC_METHODS.RESUME,
    { threadId, wait, sharedAccess },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function interruptTurn(cred, threadId, turnId, { fetchImpl = fetch, grpcUrl = ASB_GRPC_URL, signal } = {}) {
  if (!threadId || !turnId || signal?.aborted) return
  try {
    await callAsbUnary(RPC_METHODS.INTERRUPT_TURN, { threadId, turnId }, cred, { fetchImpl, grpcUrl, signal, background: true })
  } catch {
    // Best-effort cancellation cleanup.
  }
}

/**
 * Parses an application/x-ndjson ReadableStream from ThreadService/Attach
 * into decoded ASB stream envelope objects.
 */
// Image-generation envelopes carry the whole base64 PNG inline, so a line can
// legitimately run to tens of megabytes; keep a generous cap only to bound memory.
export async function* iterNdjsonEnvelopes(body, { maxLineBytes = 64 * 1024 * 1024, signal } = {}) {
  if (!body) return
  const reader = body.getReader()
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
      } else if (done) {
        buf += decoder.decode()
      }

      let nl
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.length > maxLineBytes) {
          throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        }
        if (!line) continue
        yield JSON.parse(line)
      }

      if (buf.length > maxLineBytes) {
        throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
      }

      if (done) {
        const tail = buf.trim()
        if (tail) yield JSON.parse(tail)
        return
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel)
    try {
      reader.releaseLock()
    } catch {}
  }
}

// Preserve both the decoder and its outstanding read across the park boundary.
// At most one envelope is read ahead, including partial lines in the same chunk.
class AttachStream {
  constructor(body, controller) {
    this.body = body
    this.controller = controller
    this.iterator = iterNdjsonEnvelopes(body, { signal: controller.signal })
    this.pending = null
    this.closed = false
  }

  readAhead() {
    this.pending ??= this.iterator.next().then((step) => {
      if (step.done) this.closed = true
      return step
    }, (error) => {
      this.closed = true
      return { error }
    })
    return this.pending
  }

  // A completed or unused thread cannot emit output for its next turn until checkout.
  // Drain stale frames while idle, but preserve the first outstanding read on transfer.
  async drainWhileIdle(ownsReader, onLoss) {
    while (ownsReader()) {
      const step = await this.readAhead()
      if (!ownsReader()) return
      if (step.done || step.error || step.value?.error) {
        onLoss()
        return
      }
      this.pending = null
    }
  }

  async read(deadline = Infinity) {
    const pending = this.readAhead()
    let timer
    try {
      const step = Number.isFinite(deadline)
        ? await Promise.race([pending, new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), Math.max(0, deadline - Date.now()))
        })])
        : await pending
      if (!step.timeout) this.pending = null
      if (step.error) throw step.error
      return step
    } finally {
      clearTimeout(timer)
    }
  }

  close() {
    if (this.controller.signal.aborted) return
    this.closed = true
    this.controller.abort()
    if (!this.body.locked) this.body.cancel().catch(() => {})
    this.iterator.return().catch(() => {})
  }
}

export function openAttach(cred, threadId, { fetchImpl, grpcUrl, signal, retryDelaysMs, background = false }) {
  return retryTransient(async () => {
    const ctl = new AbortController()
    const abort = () => ctl.abort(signal.reason)
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => ctl.abort(new AsbRpcError("ASB Attach timed out", {
      code: "DEADLINE_EXCEEDED", httpStatus: 504,
    })), ASB_ATTACH_OPEN_TIMEOUT_MS)
    if (background) timer.unref?.()
    try {
      const res = await fetchImpl(grpcUrl, {
        method: "POST",
        headers: buildAsbHeaders(cred, "application/x-ndjson"),
        body: JSON.stringify({ method: RPC_METHODS.ATTACH, request: { threadId } }),
        signal: ctl.signal,
        redirect: "error",
      })
      if (ctl.signal.aborted) {
        res.body?.cancel().catch(() => {})
        ctl.signal.throwIfAborted()
      }
      if (!res.ok || !res.headers.get("content-type")?.match(/^application\/x-ndjson(?:\s*;|$)/i) || !res.body) {
        const raw = await readBoundedText(res, 16 * 1024, RPC_METHODS.ATTACH).catch(() => "")
        ctl.signal.throwIfAborted()
        let details
        try { details = JSON.parse(raw) } catch {}
        throw new AsbRpcError(`ASB Attach failed (HTTP ${res.status}): ${details?.message || raw.slice(0, 300)}`, {
          httpStatus: rpcErrorStatus(details?.code, res.status), code: details?.code, signIn: res.status === 401 ? "expired" : undefined,
        })
      }
      ctl.signal.throwIfAborted()
      return new AttachStream(res.body, ctl)
    } catch (error) {
      if (ctl.signal.aborted) throw ctl.signal.reason
      ctl.abort()
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  }, signal, retryDelaysMs)
}
