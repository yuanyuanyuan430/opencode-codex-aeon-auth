// Standby thread pool and responseId / conversation -> thread chains.
import crypto from "node:crypto"
import { ASB_GRPC_URL, normalizeModelContextWindow, normalizeServiceTier } from "../constants.mjs"
import { AsbRpcError, isThreadAccessOrMissingError } from "./rpc.mjs"
import { ReplayCache } from "./replay-cache.mjs"
import { openAttach, prewarmAeonChild, resumeThread } from "./threads.mjs"

export function sessionAccountId(cred) {
  if (cred?.accountId) return cred.accountId
  // Some imports have only an opaque bearer token. Keep those sessions isolated too.
  return cred?.accessToken ? "token:" + crypto.createHash("sha256").update(cred.accessToken).digest("hex") : ""
}

const scoped = (accountId, id) => JSON.stringify([accountId || "", id])
const metricKeys = [
  "hotAttachHits", "convHotAttachHits", "standbyHits", "standbyHotAttachHits",
  "convReuseHits", "chainHotAttachHits", "overflowRecoveries", "ttftSamples", "ttftTotalMs", "setupTimeouts",
]

// An idle entry owns its open attempt, reader and timers until checkout.
function takeIdleAttach(entry) {
  clearTimeout(entry.preAttachTimer)
  entry.preAttachTimer = null
  entry.openController?.abort()
  entry.openController = null
  clearTimeout(entry.hotTimer)
  entry.hotTimer = null
  const attach = entry.attach
  entry.attach = null
  if (!attach) return null
  if (attach.closed || Date.now() >= entry.hotUntil) {
    attach.close()
    return null
  }
  return attach
}

function closeIdleAttach(entry) {
  takeIdleAttach(entry)?.close()
}

function parkIdleAttach(entry, attach, ttlMs, { betweenTurns = false } = {}) {
  if (!attach) return
  if (attach.closed || ttlMs <= 0) {
    attach.close()
    return
  }
  entry.attach = attach
  entry.hotUntil = Date.now() + ttlMs
  entry.hotTimer = setTimeout(() => closeIdleAttach(entry), ttlMs)
  entry.hotTimer.unref?.()
  if (betweenTurns) {
    attach.drainWhileIdle?.(() => entry.attach === attach && !entry.inFlight, () => closeIdleAttach(entry))
  }
}

/**
 * Manages clean prewarmed standby aeon_child threads + stateful responseId -> threadId chains.
 * Standby threads are unused (0 turns), guaranteeing zero cross-conversation leakage.
 */
export class AeonChildSessionManager {
  constructor({
    metrics,
    maxStandby = 6,
    standbyTtlMs = 4 * 60 * 1000,
    maxChains = 200,
    maxReplayBytes,
    hotAttachTtlMs = 100_000,
    preAttachStandby = true,
    standbyHotAttachTtlMs = Math.min(75_000, hotAttachTtlMs),
    pendingTtlMs = 30 * 60 * 1000,
    convTtlMs = 30 * 60 * 1000,
    maxConvThreads = 100,
  } = {}) {
    this.maxStandby = maxStandby
    this.standbyTtlMs = standbyTtlMs
    this.maxChains = maxChains
    this.hotAttachTtlMs = hotAttachTtlMs
    this.preAttachStandby = preAttachStandby
    this.standbyHotAttachTtlMs = standbyHotAttachTtlMs
    this.lifetime = new AbortController()
    this.metrics = metrics ?? {}
    for (const key of metricKeys) this.metrics[key] ??= 0
    this.contextWindows = new Map()
    this.cloudBaselines = new Map()
    this.accessSequence = 0
    this.pendingTtlMs = pendingTtlMs
    this.convTtlMs = convTtlMs
    this.maxConvThreads = maxConvThreads
    this.standby = [] // { key, threadId, appliedServiceTier, createdAt }
    this.chains = new ReplayCache(maxChains, maxReplayBytes) // responseId -> { threadId, model, accountId, updatedAt }
    this.replenishing = new Set()
    this.pendingTurns = new Map() // threadId -> PendingTurn
    this.pendingByCallId = new Map() // clientCallId -> PendingTurn
    this.convThreads = new Map() // prefixHash -> { threadId, accountId, model, appliedServiceTier, updatedAt, inFlight }
    this.activeThreadIds = new Set() // threadIds currently checked out for an in-flight turn
    this.relaxedPrincipals = new Set() // accounts whose workspace policy rejects permissive sandbox/approvalPolicy overrides
  }

  markRelaxedPrincipal(cred) {
    const pk = sessionAccountId(cred)
    if (!pk || this.relaxedPrincipals.has(pk)) return
    this.relaxedPrincipals.add(pk)
    this.standby = this.standby.filter((slot) => {
      if (slot.accountId === pk && !slot.relaxedSandbox) {
        closeIdleAttach(slot)
        return false
      }
      return true
    })
  }

  isRelaxedPrincipal(cred) {
    return this.relaxedPrincipals.has(sessionAccountId(cred))
  }

  async _prewarmFresh(
    cred,
    {
      model,
      serviceTier,
      modelContextWindow = null,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
      retryDelaysMs,
      background = false,
    },
  ) {
    const relaxed = this.isRelaxedPrincipal(cred)
    if (relaxed) {
      const pre = await prewarmAeonChild(cred, {
        model,
        serviceTier,
        modelContextWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        sandbox: null,
        approvalPolicy: null,
        fetchImpl,
        signal,
        grpcUrl,
        retryDelaysMs,
        background,
      })
      return { ...pre, relaxedSandbox: true }
    }
    try {
      const pre = await prewarmAeonChild(cred, {
        model,
        serviceTier,
        modelContextWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        signal,
        grpcUrl,
        retryDelaysMs,
        background,
      })
      return { ...pre, relaxedSandbox: false }
    } catch (err) {
      if (err?.httpStatus === 403 && !signal?.aborted) {
        const pre = await prewarmAeonChild(cred, {
          model,
          serviceTier,
          modelContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
          retryDelaysMs,
          background,
        })
        this.markRelaxedPrincipal(cred)
        return { ...pre, relaxedSandbox: true }
      }
      throw err
    }
  }

  _key(cred, model, { developerInstructions = "", baseInstructions = "", dynamicTools = null, serviceTier = "", modelContextWindow = null } = {}) {
    const toolSig =
      Array.isArray(dynamicTools) && dynamicTools.length > 0
        ? JSON.stringify(dynamicTools)
        : ""
    const ctxSig = modelContextWindow ? String(modelContextWindow) : ""
    const h = crypto
      .createHash("sha256")
      .update(`${sessionAccountId(cred)}\0${model}\0${serviceTier || ""}\0${ctxSig}\0${developerInstructions || ""}\0${baseInstructions || ""}\0${toolSig}`)
      .digest("hex")
      .slice(0, 16)
    return h
  }

  _prune() {
    const now = Date.now()
    this.standby = this.standby.filter((slot) => {
      if (now - slot.createdAt < this.standbyTtlMs) return true
      closeIdleAttach(slot)
      return false
    })
    for (const pending of this.pendingTurns.values()) {
      if (!pending.inFlight && now - pending.updatedAt > this.pendingTtlMs) {
        this.clearPendingTurn(pending.threadId, pending.credAccountId)
      }
    }
    for (const [hash, entry] of this.convThreads.entries()) {
      if (!entry.inFlight && now - entry.updatedAt > this.convTtlMs) {
        closeIdleAttach(entry)
        this.convThreads.delete(hash)
      }
    }
    if (this.convThreads.size > this.maxConvThreads) {
      const oldest = [...this.convThreads.entries()]
        .filter(([, v]) => !v.inFlight)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k, entry] of oldest.slice(0, Math.max(0, this.convThreads.size - this.maxConvThreads))) {
        closeIdleAttach(entry)
        this.convThreads.delete(k)
      }
    }
  }

  getChain(responseId, accountId = "") {
    if (!responseId) return null
    const entry = this.chains.get(scoped(accountId, responseId)) || null
    if (!entry) return null
    return entry
  }

  saveChain(responseId, threadId, model, accountId = "", replayTurns, attachKey) {
    if (!responseId || !threadId || this.lifetime.signal.aborted) return
    this.chains.set(scoped(accountId, responseId), { threadId, model, replayTurns, attachKey, accountId: accountId || "", updatedAt: Date.now() })
    this._prune()
  }

  deleteChain(responseId, accountId = "") {
    if (!responseId) return
    this.chains.delete(scoped(accountId, responseId))
  }

  retireThreadChains(threadId, accountId) {
    for (const entry of this.chains.values()) {
      if (entry.threadId === threadId && entry.accountId === accountId) entry.retired = true
    }
  }

  invalidateChain(responseId, accountId = "") {
    const key = scoped(accountId, responseId)
    this._invalidateChainEntry(key, this.chains.get(key))
  }

  _invalidateChainEntry(key, entry) {
    if (entry?.replayTurns) {
      entry.retired = true
      entry.attachKey = undefined
    } else if (entry) this.chains.delete(key)
  }

  invalidateThreadChains(threadId, accountId = "") {
    if (!threadId) return
    for (const [key, entry] of this.chains) {
      if (entry.accountId === accountId && entry.threadId === threadId) this._invalidateChainEntry(key, entry)
    }
  }

  deleteChainByThreadId(threadId, accountId = "") {
    if (!threadId) return
    for (const [respId, entry] of this.chains.entries()) {
      if (entry.accountId === accountId && entry.threadId === threadId) {
        this.chains.delete(respId)
      }
    }
  }

  registerPendingToolCalls({ cred, threadId, turnId, model, appliedServiceTier, calls, answeredRequestIds, attach, interrupt, lastUsage = null }) {
    if (this.lifetime.signal.aborted) {
      attach?.close()
      interrupt?.()
      return null
    }
    if (!threadId || !Array.isArray(calls) || calls.length === 0) return null
    const accountId = sessionAccountId(cred)
    const key = scoped(accountId, threadId)
    const existing = this.pendingTurns.get(key)
    const pending = existing || {
      threadId,
      turnId: turnId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      credAccountId: accountId,
      calls: new Map(),
      answeredRequestIds: new Set(),
      lastUsage: null,
      inFlight: false,
      updatedAt: Date.now(),
    }
    pending.turnId = turnId || pending.turnId
    pending.model = model || pending.model
    pending.appliedServiceTier = appliedServiceTier ?? pending.appliedServiceTier
    if (lastUsage) pending.lastUsage = lastUsage
    pending.inFlight = false
    pending.updatedAt = Date.now()
    if (answeredRequestIds) {
      for (const rid of answeredRequestIds) pending.answeredRequestIds.add(rid)
    }
    for (const c of calls) {
      pending.calls.set(c.callId, {
        callId: c.callId,
        requestId: c.requestId,
        name: c.name,
        answered: false,
      })
      this.pendingByCallId.set(scoped(accountId, c.callId), pending)
    }
    clearTimeout(pending.expiryTimer)
    closeIdleAttach(pending)
    pending.interrupt = interrupt
    parkIdleAttach(pending, attach, this.hotAttachTtlMs)
    pending.expiryTimer = setTimeout(() => this.clearPendingTurn(threadId, accountId), this.pendingTtlMs)
    pending.expiryTimer.unref?.()
    this.pendingTurns.set(key, pending)
    this._prune()
    return pending
  }

  matchPendingToolResults(cred, toolResults) {
    this._prune()
    if (!Array.isArray(toolResults) || toolResults.length === 0) return null
    const acct = sessionAccountId(cred)
    for (let i = toolResults.length - 1; i >= 0; i--) {
      const cid = String(toolResults[i]?.callId || "")
      if (!cid) continue
      const pending = this.pendingByCallId.get(scoped(acct, cid))
      if (!pending) continue
      if (pending.inFlight) throw new AsbRpcError("Tool results are already being delivered", {
        code: "THREAD_BUSY", httpStatus: 409,
      })
      const callEntry = pending.calls.get(cid)
      if (callEntry && !callEntry.answered) {
        return pending
      }
    }
    return null
  }

  takePendingAttach(pending) {
    pending.inFlight = true
    clearTimeout(pending.expiryTimer)
    pending.expiryTimer = null
    const attach = takeIdleAttach(pending)
    if (attach) this.metrics.hotAttachHits++
    return attach
  }

  clearPendingTurn(threadId, accountId = "", { completed = false } = {}) {
    const key = scoped(accountId, threadId)
    const pending = this.pendingTurns.get(key)
    if (!pending) return
    clearTimeout(pending.expiryTimer)
    pending.expiryTimer = null
    closeIdleAttach(pending)
    if (!completed) pending.interrupt?.()
    for (const callId of pending.calls.keys()) {
      const cid = scoped(accountId, callId)
      if (this.pendingByCallId.get(cid) === pending) {
        this.pendingByCallId.delete(cid)
      }
    }
    this.pendingTurns.delete(key)
  }

  checkoutConversationThread(cred, prefixHash, { hotThreadId } = {}) {
    if (!prefixHash) return null
    this._prune()
    const accountId = sessionAccountId(cred)
    const entry = this.convThreads.get(scoped(accountId, prefixHash))
    if (!entry || entry.inFlight || this.activeThreadIds.has(scoped(accountId, entry.threadId))) return null
    // A content key may have been replaced by another response to the same
    // prompt. A response-id chain may only borrow its own thread's live reader.
    if (hotThreadId && hotThreadId !== entry.threadId) return null
    entry.attach = takeIdleAttach(entry)
    if (hotThreadId && !entry.attach) return null
    if (!hotThreadId) this.metrics.convReuseHits++
    if (entry.attach) {
      this.metrics[hotThreadId ? "chainHotAttachHits" : "convHotAttachHits"]++
      this.metrics.hotAttachHits++
    }
    entry.inFlight = true
    entry.updatedAt = Date.now()
    this.activeThreadIds.add(scoped(accountId, entry.threadId))
    return entry
  }

  saveConversationThread(prefixHash, { threadId, accountId = "", model, appliedServiceTier, attach }) {
    if (!prefixHash || !threadId || this.lifetime.signal.aborted) {
      attach?.close()
      return
    }
    const key = scoped(accountId, prefixHash)
    // Ensure a threadId is only indexed under its latest conversation state hash.
    for (const [h, existing] of this.convThreads.entries()) {
      if (h === key || (existing.accountId === accountId && existing.threadId === threadId)) {
        closeIdleAttach(existing)
        this.convThreads.delete(h)
      }
    }
    const entry = {
      threadId,
      accountId: accountId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      updatedAt: Date.now(),
      inFlight: false,
    }
    this.convThreads.set(key, entry)
    parkIdleAttach(entry, attach, Math.min(this.hotAttachTtlMs, this.convTtlMs), { betweenTurns: true })
    this._prune()
  }

  releaseConversationThread(prefixHash, { drop = false, accountId = "", checkedOut } = {}) {
    if (!prefixHash) return
    const key = scoped(accountId, prefixHash)
    const entry = checkedOut || this.convThreads.get(key)
    if (!entry) return
    if (entry.inFlight) {
      entry.inFlight = false
      this.activeThreadIds.delete(scoped(accountId, entry.threadId))
    }
    if (entry !== this.convThreads.get(key)) return
    closeIdleAttach(entry)
    if (drop) this.convThreads.delete(key)
    else entry.updatedAt = Date.now()
  }

  discardIdleConversationThread(threadId, accountId) {
    for (const [key, entry] of this.convThreads) {
      if (entry.accountId === accountId && entry.threadId === threadId && !entry.inFlight) {
        closeIdleAttach(entry)
        this.convThreads.delete(key)
      }
    }
  }

  invalidateThread(threadId, accountId) {
    if (!threadId) return
    this.invalidateThreadChains(threadId, accountId)
    this.discardIdleConversationThread(threadId, accountId)
  }

  recordTtft(elapsedMs) {
    this.metrics.ttftSamples++
    this.metrics.ttftTotalMs += elapsedMs
  }

  recordCloudBaseline(cred, model, tokens) {
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return
    const key = scoped(sessionAccountId(cred), model)
    this.cloudBaselines.delete(key)
    this.cloudBaselines.set(key, tokens)
    if (this.cloudBaselines.size > this.maxChains) this.cloudBaselines.delete(this.cloudBaselines.keys().next().value)
  }

  getCloudBaseline(cred, model) {
    return this.cloudBaselines.get(scoped(sessionAccountId(cred), model))
  }

  recordContextWindow(cred, model, size) {
    const tokens = Number(size)
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return
    const key = scoped(sessionAccountId(cred), model)
    this.contextWindows.delete(key)
    this.contextWindows.set(key, tokens)
    if (this.contextWindows.size > this.maxChains) this.contextWindows.delete(this.contextWindows.keys().next().value)
  }

  getContextWindow(cred, model) {
    return this.contextWindows.get(scoped(sessionAccountId(cred), model))
  }

  async acquireThread(
    cred,
    {
      model,
      serviceTier,
      modelContextWindow = null,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool = true,
      takeHotAttach = false,
      previousResponseId,
      fetchImpl = fetch,
      signal,
      grpcUrl = ASB_GRPC_URL,
    },
  ) {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    signal.throwIfAborted()
    this._prune()
    const tier = normalizeServiceTier(serviceTier, null)
    const ctxWindow = normalizeModelContextWindow(modelContextWindow, null)
    if (previousResponseId) {
      const accountId = sessionAccountId(cred)
      const existing = this.getChain(previousResponseId, accountId)
      const activeKey = existing && scoped(accountId, existing.threadId)
      // Never append to an older branch or a thread leased by another request.
      if (existing && !existing.retired && !this.activeThreadIds.has(activeKey) && !this.pendingTurns.has(activeKey)) {
        const hot = takeHotAttach && existing.attachKey &&
          this.checkoutConversationThread(cred, existing.attachKey, { hotThreadId: existing.threadId })
        if (hot) {
          const { attach, threadId } = hot
          hot.attach = null
          return {
            threadId, attach, reused: true, chained: true, appliedServiceTier: tier, relaxedSandbox: false,
            release: () => this.releaseConversationThread(existing.attachKey, { accountId, checkedOut: hot, drop: true }),
          }
        }
        this.discardIdleConversationThread(existing.threadId, accountId)
        this.activeThreadIds.add(activeKey)
        const release = () => this.activeThreadIds.delete(activeKey)
        try {
          await resumeThread(cred, existing.threadId, { wait: true, fetchImpl, signal, grpcUrl })
          return { threadId: existing.threadId, reused: true, chained: true, appliedServiceTier: tier, relaxedSandbox: false, release, resumed: true }
        } catch (err) {
          release()
          if (signal.aborted || !isThreadAccessOrMissingError(err)) throw err
          this.invalidateChain(previousResponseId, accountId)
        }
      }
    }

    const canStandby = Boolean(warmPool)
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
      modelContextWindow: ctxWindow,
    })
    if (canStandby) {
      const idx = this.standby.findIndex((x) => x.key === key)
      if (idx >= 0) {
        const picked = this.standby.splice(idx, 1)[0]
        // Legacy thread-ID-only callers never acquire ownership of a socket.
        const attach = takeHotAttach ? takeIdleAttach(picked) : null
        if (!takeHotAttach) closeIdleAttach(picked)
        this.metrics.standbyHits++
        if (attach) {
          this.metrics.standbyHotAttachHits++
          this.metrics.hotAttachHits++
        }
        this._replenishAsync(cred, {
          model,
          serviceTier: tier,
          modelContextWindow: ctxWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          grpcUrl,
        })
        return {
          threadId: picked.threadId,
          reused: true,
          chained: false,
          appliedServiceTier: picked.appliedServiceTier === undefined ? tier : picked.appliedServiceTier,
          relaxedSandbox: Boolean(picked.relaxedSandbox),
          attach,
        }
      }
    }

    const pre = await this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      modelContextWindow: ctxWindow,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
    })
    signal.throwIfAborted()

    if (canStandby) {
      this._replenishAsync(cred, {
        model,
        serviceTier: tier,
        modelContextWindow: ctxWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        grpcUrl,
      })
    }

    return {
      threadId: pre.threadId,
      reused: false,
      chained: false,
      appliedServiceTier: pre.appliedServiceTier,
      relaxedSandbox: Boolean(pre.relaxedSandbox),
    }
  }

  _replenishAsync(cred, { model, serviceTier, modelContextWindow = null, developerInstructions, baseInstructions, dynamicTools, fetchImpl, grpcUrl }) {
    const tier = normalizeServiceTier(serviceTier, null)
    const ctxWindow = normalizeModelContextWindow(modelContextWindow, null)
    const accountId = sessionAccountId(cred)
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
      modelContextWindow: ctxWindow,
    })
    if (this.lifetime.signal.aborted) return
    const lastUsed = ++this.accessSequence
    for (const slot of this.standby) if (slot.key === key) slot.lastUsed = lastUsed
    if (this.replenishing.has(key) || !this.maxStandby) return
    if (this.standby.filter((x) => x.key === key).length >= 2) return
    if (this.standby.length >= this.maxStandby && this.standby.every((x) => x.key === key)) return

    this.replenishing.add(key)
    this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      modelContextWindow: ctxWindow,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      grpcUrl,
      retryDelaysMs: [],
      signal: this.lifetime.signal,
      background: true,
    })
      .then((res) => {
        if (this.lifetime.signal.aborted) return
        if (this.relaxedPrincipals.has(accountId) && !res.relaxedSandbox) return
        this._prune()
        if (this.standby.length >= this.maxStandby) {
          const oldest = this.standby.filter((slot) => slot.key !== key).sort((a, b) => a.lastUsed - b.lastUsed)[0]
          if (oldest && oldest.lastUsed <= lastUsed) {
            this.standby.splice(this.standby.indexOf(oldest), 1)
            closeIdleAttach(oldest)
          }
        }
        if (this.standby.length < this.maxStandby) {
          const slot = {
            key,
            accountId,
            lastUsed,
            threadId: res.threadId,
            appliedServiceTier: res.appliedServiceTier,
            relaxedSandbox: Boolean(res.relaxedSandbox),
            createdAt: Date.now(),
          }
          this.standby.push(slot)
          if (this.preAttachStandby && this.standbyHotAttachTtlMs > 0) {
            // Let the foreground Attach / admission run first. Checkout never waits for a speculative open.
            slot.preAttachTimer = setTimeout(() => this._openStandbyAttach(slot, cred, { fetchImpl, grpcUrl }), 0)
            slot.preAttachTimer.unref?.()
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        this.replenishing.delete(key)
      })
  }

  async _openStandbyAttach(slot, cred, options) {
    slot.preAttachTimer = null
    const controller = new AbortController()
    slot.openController = controller
    try {
      const attach = await openAttach(cred, slot.threadId, {
        ...options, signal: controller.signal, retryDelaysMs: [], background: true,
      })
      if (controller.signal.aborted) {
        attach.close()
        return
      }
      const ttl = Math.min(this.standbyHotAttachTtlMs, slot.createdAt + this.standbyTtlMs - Date.now())
      parkIdleAttach(slot, attach, ttl, { betweenTurns: true })
    } catch {
      // The prewarmed thread can still be attached in the foreground.
    } finally {
      slot.openController = null
    }
  }

  destroy() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    for (const slot of this.standby) closeIdleAttach(slot)
    for (const entry of this.convThreads.values()) closeIdleAttach(entry)
    for (const pending of this.pendingTurns.values()) this.clearPendingTurn(pending.threadId, pending.credAccountId)
    this.standby.length = 0
    this.convThreads.clear()
    this.replenishing.clear()
    this.chains.clear()
    this.activeThreadIds.clear()
    this.contextWindows.clear()
    this.cloudBaselines.clear()
    this.relaxedPrincipals.clear()
  }
}

export const defaultSessionManager = new AeonChildSessionManager()
