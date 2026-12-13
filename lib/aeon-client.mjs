import crypto from "node:crypto"
import {
  ADD_USER_MESSAGE_MODE_START_IF_IDLE,
  AEON_CLOUD_BASELINE_TOKENS,
  ADD_USER_MESSAGE_RETRY_DELAYS_MS,
  ASB_ATTACH_RECOVERY_IDLE_MS,
  ASB_GRPC_URL,
  ASB_MAX_IMAGE_MESSAGE_BYTES,
  RPC_METHODS,
  clampEffortForModel,
  normalizeModelContextWindow,
  normalizeServiceTier,
} from "./constants.mjs"
import { AsbRpcError, callAsbUnary, classifyCloudTurnError, isContextOverflow, isThreadAccessOrMissingError, isTransientRpcError, rpcErrorStatus, sleepWithSignal } from "./aeon/rpc.mjs"
import { defaultSessionManager, sessionAccountId } from "./aeon/session.mjs"
import { extractServerRequestId, rejectServerRequest, respondDynamicToolCall, sanitizeToolCallId } from "./aeon/tool-calls.mjs"
import { interruptTurn, openAttach, prewarmAeonChild, resumeThread } from "./aeon/threads.mjs"

import { buildHistoryInput, estimateTokens } from "./protocol/conversation.mjs"

export { AsbRpcError, buildAsbHeaders, callAsbUnary, callDirectCodexImages, classifyCloudTurnError, extractCodexErrorInfo, isContextOverflow, isThreadAccessOrMissingError, listLiveModels, listThreads, parseEmbeddedUpstreamError, readAccountRateLimits, readWhamUsage } from "./aeon/rpc.mjs"
export { AeonChildSessionManager, defaultSessionManager } from "./aeon/session.mjs"
export { extractServerRequestId, normalizeToolOutputItems, rejectServerRequest, respondDynamicToolCall, sanitizeToolCallId, truncateTextHeadTail } from "./aeon/tool-calls.mjs"
export { interruptTurn, iterNdjsonEnvelopes, prewarmAeonChild, resumeThread } from "./aeon/threads.mjs"

function isImageItem(item) {
  return Boolean(item && typeof item === "object" && item.image)
}

/** Reject an oversized image batch intact rather than mutating its input. */
export function fitImagesToMessageLimit(addReq, maxBytes = ASB_MAX_IMAGE_MESSAGE_BYTES) {
  const values = addReq?.input?.values
  if (!Array.isArray(values) || !values.some(isImageItem)) return { dropped: 0 }
  const size = Buffer.byteLength(JSON.stringify(addReq))
  if (size > maxBytes) throw new AsbRpcError(
    `Image input exceeds the Codex Cloud message limit (${size} bytes; limit ${maxBytes}). Send smaller images or split the batch.`,
    { code: "IMAGE_TOO_LARGE", httpStatus: 413 },
  )
  return { dropped: 0 }
}

const ADMISSION_STARTED = /ADMISSION_OUTCOME_STARTED$/
const ADMISSION_DUPLICATE = /ADMISSION_OUTCOME_DUPLICATE$/

function isNotIdleError(err) {
  return err instanceof AsbRpcError && /NotIdle|not idle|start-if-idle/i.test(String(err.message || ""))
}

/**
 * Submit one user message as a new turn. Uses StartIfIdle (never steers into a running turn) and
 * retries transient failures with the same clientUserMessageId, which the backend de-duplicates.
 */
export async function addUserMessage(cred, addReq, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, retryDelaysMs = ADD_USER_MESSAGE_RETRY_DELAYS_MS } = {}) {
  const req = { ...addReq, mode: ADD_USER_MESSAGE_MODE_START_IF_IDLE }
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await callAsbUnary(RPC_METHODS.ADD_USER_MESSAGE, req, cred, { fetchImpl, signal, grpcUrl })
      const outcome = String(res?.admissionOutcome || "")
      if (outcome && !ADMISSION_STARTED.test(outcome) && !ADMISSION_DUPLICATE.test(outcome)) {
        throw new AsbRpcError(`Codex Cloud did not start a new turn (${outcome})`, {
          code: "THREAD_BUSY",
          httpStatus: 409,
          body: res,
        })
      }
      return res
    } catch (err) {
      if (isNotIdleError(err)) {
        throw new AsbRpcError("Codex Cloud thread is still running a previous turn", {
          code: "THREAD_BUSY",
          httpStatus: 409,
          body: err.body,
        })
      }
      if (signal?.aborted || attempt >= retryDelaysMs.length || !isTransientRpcError(err)) throw err
      await sleepWithSignal(retryDelaysMs[attempt], signal)
    }
  }
}

/**
 * Full end-to-end streaming execution on an aeon_child thread:
 *   - Tool-call continuation path: Attach -> ThreadService/RespondServerRequest (resumes parked turn)
 *   - Standard turn path: Prewarm/Resume -> ThreadService/Attach (application/x-ndjson) -> ThreadService/AddUserMessage
 * Yields normalized events (deltas, native dynamic tool calls, usage, turn_completed).
 */
export async function* executeAeonChildStream(cred, options) {
  const { sessionManager = defaultSessionManager, signal } = options
  // Protocol callers supply structured turns. Low-level callers may already
  // have serialized the history into text/image input items.
  const compactInputFactory = options.compactInputFactory ?? (() => {
    const items = options.inputItems ?? options.getInputItems?.()
    if (!items?.length) return null
    const turns = items.map((item) => ({ role: "user", text: item.text?.text || "", images: isImageItem(item) ? [item] : [] }))
    return buildHistoryInput(options, sessionManager.getContextWindow(cred, options.model), true, turns)
  })
  const accountId = sessionAccountId(cred)
  const startedAt = options.startTime ?? performance.now()
  const attempt = {
    threadId: null,
    emittedVisible: false,
    markVisible() {
      if (this.emittedVisible) return
      this.emittedVisible = true
      sessionManager.recordTtft(performance.now() - startedAt)
      options.onFirstVisible?.()
    },
  }
  try {
    yield* executeAttempt(cred, { ...options, compactInputFactory }, attempt)
  } catch (err) {
    if (attempt.emittedVisible || signal?.aborted || sessionManager.lifetime.signal.aborted || !isContextOverflow(err)) throw err
    const compact = compactInputFactory()
    if (!Array.isArray(compact) || !compact.length) throw err
    sessionManager.invalidateThread(attempt.threadId, accountId)
    if (options.previousResponseId) sessionManager.invalidateChain(options.previousResponseId, accountId)
    // A rejected turn has already unwound its reader and any checkout. Replay the
    // supplied history on a pristine thread, including when a tool continuation failed.
    attempt.recovering = true
    yield* executeAttempt(cred, {
      ...options, inputItems: compact, getInputItems: undefined, compactInputFactory: undefined,
      threadId: undefined, conversationPrefixHash: undefined, previousResponseId: undefined,
      toolResults: undefined, warmPool: false,
    }, attempt)
  }
}

async function* executeAttempt(
  cred,
  {
    model = "gpt-6.2-sol",
    effort = "medium",
    serviceTier,
    modelContextWindow = null,
    inputItems,
    getInputItems,
    latestInputItems,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    toolResults,
    conversationPrefixHash,
    outputSchema,
    reasoningSummary = true,
    warmPool = true,
    previousResponseId,
    threadId: explicitThreadId,
    toolCallSettleMs,
    retryDelaysMs,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
    onDebugEvent,
    onAdmissionStart,
    compactInputFactory,
  },
  attempt,
) {
  if (!getInputItems && (!Array.isArray(inputItems) || inputItems.length === 0) && (!Array.isArray(toolResults) || toolResults.length === 0)) {
    throw new Error("AddUserMessage requires at least one input item")
  }

  const startedAt = Date.now()
  const requestedServiceTier = normalizeServiceTier(serviceTier, null)
  const requestedContextWindow = normalizeModelContextWindow(modelContextWindow, null)

  const accountId = sessionAccountId(cred)
  signal = signal ? AbortSignal.any([signal, sessionManager.lifetime.signal]) : sessionManager.lifetime.signal
  let attach = null
  const takeAttach = () => {
    const reader = attach
    attach = null
    return reader
  }
  const closeAttach = () => takeAttach()?.close()
  const connect = async (threadId) => {
    closeAttach()
    attach = await openAttach(cred, threadId, { fetchImpl, grpcUrl, signal, retryDelaysMs })
    signal?.throwIfAborted()
  }

  const projectedUsage = (calls, effectiveModel, submittedItems) => {
    // A parked/live turn already owns its upstream history. Estimation must
    // not require a replay snapshot or format more than the submitted input.
    const items = submittedItems ?? inputItems ?? getInputItems?.(true) ?? latestInputItems ?? []
    const baseline = sessionManager.getCloudBaseline(cred, effectiveModel) ?? AEON_CLOUD_BASELINE_TOKENS
    const inputTokens = baseline + estimateTokens(baseInstructions || "") + estimateTokens(developerInstructions || "") +
      estimateTokens(dynamicTools?.length ? JSON.stringify(dynamicTools) : "") +
      items.reduce((sum, item) => sum + estimateTokens(item.text?.text || ""), 0)
    const outputTokens = calls.reduce((sum, call) => sum + estimateTokens(call.name + call.argumentsJson), 0)
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true }
  }

  async function* pumpAttachStream({ threadId, turnIdRef, appliedServiceTier, answeredRequestIds, reusedHot = false, submittedItems, priorUsage = null, isResumedToolTurn = false }) {
    let latestUsage = null
    let reroutedModel = null
    let completed = false
    let retryErrorCount = 0
    const collectedToolCalls = []
    const seenNewReqIds = new Set()
    const baseSettleMs = Math.max(0, Number(toolCallSettleMs ?? 250) || 0)
    let lastModerationAtMs = -Infinity
    let inFlightDynamicTools = 0
    let settleDeadline = Infinity
    const schedulePark = (delay = baseSettleMs) => {
      settleDeadline = Date.now() + (inFlightDynamicTools > 0 ? Math.max(delay, 1500) : delay)
    }

    let reattached = false
    let idleDeadline = reusedHot ? Date.now() + ASB_ATTACH_RECOVERY_IDLE_MS : Infinity
    while (!completed) {
      signal?.throwIfAborted()
      let step
      let streamErr
      try {
        step = await attach.read(Math.min(settleDeadline, idleDeadline))
      } catch (err) {
        streamErr = err
      }
      signal?.throwIfAborted()
      if (step?.value?.error) {
        const error = step.value.error
        const code = error.code
        const httpStatus = rpcErrorStatus(code, Number(error.httpStatus) || undefined)
        const rpcError = new AsbRpcError(error.message || "ASB stream error", {
          code, body: error, httpStatus, signIn: httpStatus === 401 ? "expired" : undefined,
        })
        if (!isTransientRpcError(rpcError) || attempt.emittedVisible) throw rpcError
        streamErr = rpcError
        step = null
      }
      if (step?.timeout && settleDeadline <= idleDeadline) break
      if (!step || step.done || step.timeout) {
        closeAttach()
        if (collectedToolCalls.length) break
        if (!attempt.emittedVisible && !reattached && turnIdRef.value) {
          reattached = true
          await connect(threadId)
          idleDeadline = Date.now() + ASB_ATTACH_RECOVERY_IDLE_MS
          yield { type: "reattached", threadId, turnId: turnIdRef.value }
          continue
        }
        throw new AsbRpcError(
          `Codex Cloud reply stream ended before the turn completed${streamErr?.message ? `: ${streamErr.message}` : ""}`,
          { code: "STREAM_LOST", httpStatus: step?.timeout ? 504 : 502 },
        )
      }
      if (Number.isFinite(idleDeadline)) idleDeadline = Date.now() + ASB_ATTACH_RECOVERY_IDLE_MS
      const env = step.value
      if (onDebugEvent) {
        try {
          onDebugEvent(env)
        } catch {}
      }

      // Native ServerRequest handling (dynamicTools -> itemToolCall)
      const sr = env?.result?.serverRequest
      if (sr && typeof sr === "object") {
        if (sr.itemToolCall) {
          const tc = sr.itemToolCall
          const reqId = extractServerRequestId(tc.id)
          const p = tc.params || {}
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) {
            continue
          }
          if (reqId && (answeredRequestIds.has(reqId) || seenNewReqIds.has(reqId))) {
            continue
          }
          if (reqId) seenNewReqIds.add(reqId)
          if (p.turnId && !turnIdRef.value) turnIdRef.value = p.turnId
          const callId = sanitizeToolCallId(p.callId || reqId)
          const name = String(p.tool || "")
          const rawArgs = p.arguments
          let argumentsObj = {}
          let argumentsJson = "{}"
          if (typeof rawArgs === "string") {
            argumentsJson = rawArgs
            try {
              const parsed = JSON.parse(rawArgs)
              argumentsObj = parsed && typeof parsed === "object" ? parsed : {}
            } catch {
              argumentsObj = {}
            }
          } else if (rawArgs && typeof rawArgs === "object") {
            argumentsObj = rawArgs
            argumentsJson = JSON.stringify(rawArgs)
          }
          const toolCallEv = {
            type: "tool_call",
            index: collectedToolCalls.length,
            callId,
            requestId: reqId,
            name,
            namespace: p.namespace || "",
            argumentsObj,
            argumentsJson,
            threadId,
            turnId: p.turnId || turnIdRef.value || "",
          }
          inFlightDynamicTools = Math.max(0, inFlightDynamicTools - 1)
          collectedToolCalls.push(toolCallEv)
          attempt.markVisible()
          const recentModeration = Date.now() - lastModerationAtMs <= 100
          schedulePark(toolCallSettleMs === undefined && recentModeration && !inFlightDynamicTools ? 25 : baseSettleMs)
          yield toolCallEv
          continue
        }

        // Reject unexpected non-dynamic-tool approval requests so the cloud turn never hangs.
        const otherKey = Object.keys(sr)[0]
        const otherReqId = extractServerRequestId(sr[otherKey]?.id)
        if (otherReqId && !answeredRequestIds.has(otherReqId)) {
          answeredRequestIds.add(otherReqId)
          rejectServerRequest(cred, {
            threadId,
            requestId: otherReqId,
            message: "Use the provided client dynamic tools instead of built-in cloud sandbox tools.",
            signal,
            fetchImpl,
            grpcUrl,
          }).catch(() => {})
        }
        continue
      }

      const notif = env?.result?.notification
      if (!notif || typeof notif !== "object") continue

      const started = notif.itemStarted?.params
      if (started?.item?.dynamicToolCall && (!turnIdRef.value || !started.turnId || started.turnId === turnIdRef.value)) {
        inFlightDynamicTools++
        if (collectedToolCalls.length) schedulePark()
        continue
      }
      const moderation = notif.turnModerationMetadata?.params
      if (moderation && (!moderation.turnId || moderation.turnId === turnIdRef.value)) {
        lastModerationAtMs = Date.now()
        if (collectedToolCalls.length && !inFlightDynamicTools && toolCallSettleMs === undefined) {
          settleDeadline = Math.min(settleDeadline, lastModerationAtMs + 25)
        }
        continue
      }
      const resolved = notif.serverRequestResolved?.params
      if (resolved && (!resolved.turnId || resolved.turnId === turnIdRef.value)) {
        lastModerationAtMs = -Infinity
        continue
      }

      if (notif.error?.params) {
        const ep = notif.error.params
        if (turnIdRef.value && ep.turnId && ep.turnId !== turnIdRef.value) continue
        const { msg, infoStr, httpStatus, signIn } = classifyCloudTurnError(ep)
        const shouldFailFast =
          !ep.willRetry ||
          httpStatus === 503 ||
          httpStatus === 429 ||
          httpStatus === 401 ||
          httpStatus === 400 ||
          ++retryErrorCount >= 2
        if (shouldFailFast) {
          throw new AsbRpcError(msg, {
            code: infoStr || ep.error?.code,
            httpStatus,
            body: ep,
            signIn,
          })
        }
        yield { type: "error", message: msg, code: infoStr, httpStatus, raw: ep }
        continue
      }

      if (notif.turnStarted?.params) {
        const p = notif.turnStarted.params
        const tid = p.turn?.id || turnIdRef.value
        if (!turnIdRef.value && tid) turnIdRef.value = tid
        if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
        lastModerationAtMs = -Infinity
        yield { type: "turn_started", threadId, turnId: turnIdRef.value, turn: p.turn }
        continue
      }

      if (notif.modelRerouted?.params) {
        const p = notif.modelRerouted.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        reroutedModel = p.toModel || reroutedModel
        yield {
          type: "model_rerouted",
          fromModel: p.fromModel || model,
          toModel: p.toModel || "",
          reason: p.reason || "",
        }
        continue
      }

      if (notif.itemReasoningSummaryPartAdded?.params) {
        const p = notif.itemReasoningSummaryPartAdded.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        yield {
          type: "reasoning_summary_part_added",
          itemId: p.itemId || "",
          summaryIndex: Number(p.summaryIndex || 0),
        }
        continue
      }

      if (notif.itemReasoningSummaryTextDelta?.params) {
        const p = notif.itemReasoningSummaryTextDelta.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        if (typeof p.delta === "string" && p.delta.length > 0) {
          attempt.markVisible()
          yield {
            type: "reasoning_summary_delta",
            delta: p.delta,
            itemId: p.itemId || "",
            summaryIndex: Number(p.summaryIndex || 0),
          }
        }
        continue
      }

      if (notif.itemReasoningTextDelta?.params) {
        const p = notif.itemReasoningTextDelta.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        if (typeof p.delta === "string" && p.delta.length > 0) {
          attempt.markVisible()
          yield {
            type: "reasoning_delta",
            delta: p.delta,
            itemId: p.itemId || "",
            contentIndex: Number(p.contentIndex || 0),
          }
        }
        continue
      }

      if (notif.itemAgentMessageDelta?.params) {
        const p = notif.itemAgentMessageDelta.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        lastModerationAtMs = -Infinity
        if (typeof p.delta === "string" && p.delta.length > 0) {
          attempt.markVisible()
          yield {
            type: "text_delta",
            delta: p.delta,
            itemId: p.itemId || "",
          }
        }
        continue
      }

      if (notif.itemCompleted?.params) {
        const p = notif.itemCompleted.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        if (p.item?.imageGeneration) {
          // Server-side image generation result (the cloud built-in
          // image_gen__imagegen tool). `result` is base64 image data.
          const ig = p.item.imageGeneration
          if (typeof ig.result === "string" && ig.result) {
            attempt.markVisible()
            yield {
              type: "image_generated",
              itemId: String(ig.id || ""),
              result: ig.result,
              revisedPrompt: String(ig.revisedPrompt || ig.revised_prompt || ""),
            }
          }
          continue
        }
        if (p.item?.agentMessage) {
          if (p.item.agentMessage.text) attempt.markVisible()
          yield {
            type: "agent_message_completed",
            itemId: p.item.agentMessage.id || "",
            text: p.item.agentMessage.text || "",
            phase: p.item.agentMessage.phase || null,
          }
        }
        continue
      }

      if (notif.threadTokenUsageUpdated?.params) {
        const p = notif.threadTokenUsageUpdated.params
        if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
        sessionManager.recordContextWindow(cred, reroutedModel || model, p.tokenUsage?.modelContextWindow ?? p.modelContextWindow)
        const last = p.tokenUsage?.last
        if (last) {
          const candidate = {
            inputTokens: Number(last.inputTokens || 0),
            cachedInputTokens: Number(last.cachedInputTokens || 0),
            cacheWriteInputTokens: Number(last.cacheWriteInputTokens || 0),
            outputTokens: Number(last.outputTokens || 0),
            reasoningOutputTokens: Number(last.reasoningOutputTokens || 0),
            totalTokens:
              Number(last.totalTokens || 0) ||
              Number(last.inputTokens || 0) + Number(last.outputTokens || 0),
          }
          // When Path 1 opens a fresh Attach, ASB may replay the prior step's exact usage snapshot before new output.
          const isStaleReplay =
            isResumedToolTurn &&
            !reusedHot &&
            !attempt.emittedVisible &&
            priorUsage &&
            !priorUsage.estimated &&
            candidate.inputTokens === priorUsage.inputTokens &&
            candidate.outputTokens === priorUsage.outputTokens &&
            candidate.cachedInputTokens === priorUsage.cachedInputTokens &&
            candidate.reasoningOutputTokens === priorUsage.reasoningOutputTokens
          if (!isStaleReplay) {
            latestUsage = candidate
            if (turnIdRef.baselinePromptTokens !== undefined) {
              sessionManager.recordCloudBaseline(cred, reroutedModel || model, latestUsage.inputTokens - turnIdRef.baselinePromptTokens)
              delete turnIdRef.baselinePromptTokens
            }
            yield { type: "token_usage", usage: latestUsage }
          }
        }
        continue
      }

      if (notif.turnCompleted?.params) {
        const p = notif.turnCompleted.params
        const tid = p.turn?.id
        if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
        completed = true
        turnIdRef.completed = true
        const classified = p.turn?.error ? classifyCloudTurnError({ error: p.turn.error }) : null
        if (classified && compactInputFactory && !attempt.emittedVisible) {
          const error = new AsbRpcError(classified.msg, {
            code: classified.infoStr, httpStatus: classified.httpStatus, body: p.turn.error,
          })
          if (isContextOverflow(error)) throw error
        }
        const status = p.turn?.status || "TURN_STATUS_COMPLETED"
        if (attempt.recovering && !classified && status === "TURN_STATUS_COMPLETED") sessionManager.metrics.overflowRecoveries++
        yield {
          type: "turn_completed",
          // A protocol consumer may transfer ownership while this yield is suspended.
          // Direct stream callers leave the reader to the attempt's finally block.
          takeAttach: !classified && !collectedToolCalls.length && status === "TURN_STATUS_COMPLETED" ? takeAttach : undefined,
          threadId,
          turnId: tid || turnIdRef.value,
          status,
          stopReason: collectedToolCalls.length > 0 ? "tool_calls" : "stop",
          toolCalls: collectedToolCalls,
          durationMs: Number(p.turn?.durationMs || Date.now() - startedAt),
          error: classified ? classified.msg : null,
          errorHttpStatus: classified ? classified.httpStatus : null,
          errorCode: classified ? classified.infoStr : null,
          errorSignIn: classified ? classified.signIn : undefined,
          usage: latestUsage,
          effectiveModel: reroutedModel || model,
          serviceTier: appliedServiceTier,
        }
        break
      }
    }

    if (collectedToolCalls.length && !completed) {
      const usage = latestUsage ?? projectedUsage(collectedToolCalls, reroutedModel || model, submittedItems)
      sessionManager.registerPendingToolCalls({
        cred,
        threadId,
        turnId: turnIdRef.value,
        model: reroutedModel || model,
        appliedServiceTier,
        calls: collectedToolCalls,
        answeredRequestIds,
        attach,
        lastUsage: usage,
        interrupt: () => interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl, signal: sessionManager.lifetime.signal }),
      })
      attach = null
      turnIdRef.parked = true
      if (attempt.recovering) sessionManager.metrics.overflowRecoveries++
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_IN_PROGRESS",
        stopReason: "tool_calls",
        toolCalls: collectedToolCalls,
        durationMs: Date.now() - startedAt,
        error: null,
        usage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
      return { parkedForTools: true, completed: false }
    }

    return { parkedForTools: false, completed }
  }

  signal?.throwIfAborted()
  signal?.addEventListener("abort", closeAttach, { once: true })
  let releaseChainedThread
  try {
    // --- Path 1: Resume parked cloud turn by delivering client tool results via RespondServerRequest ---
    let effectivePreviousResponseId = previousResponseId
    const matchedPending = sessionManager.matchPendingToolResults(cred, toolResults)
    if (matchedPending) {
      // This attempt owns an existing tool turn; it must never be timed out
      // by the fresh-setup watchdog and replayed on a different account.
      onAdmissionStart?.()
      attach = sessionManager.takePendingAttach(matchedPending)
      const reusedHot = Boolean(attach)
      let resumed = false
      const threadId = matchedPending.threadId
      attempt.threadId = threadId
      const turnIdRef = { value: matchedPending.turnId || null }
      try {
        if (!attach) await connect(threadId)
        signal?.throwIfAborted()
        const byCallId = new Map(toolResults.map((r) => [String(r.callId), r]))
        const toAnswer = [...matchedPending.calls.values()].filter((c) => !c.answered)
        const replies = new AbortController()
        const replySignal = signal ? AbortSignal.any([signal, replies.signal]) : replies.signal
        const sends = toAnswer.map(async (entry) => {
          const resItem = byCallId.get(entry.callId)
          await respondDynamicToolCall(cred, {
            threadId,
            requestId: entry.requestId,
            content: resItem ? resItem.content : "Tool call was not executed by the client.",
            success: resItem ? !resItem.isError : false,
            fetchImpl,
            signal: replySignal,
            grpcUrl,
            retryDelaysMs,
          })
          entry.answered = true
          matchedPending.answeredRequestIds.add(entry.requestId)
        })
        try {
          await Promise.all(sends)
        } catch (error) {
          replies.abort()
          await Promise.allSettled(sends)
          throw error
        }
        resumed = true

        yield {
          type: "thread_ready",
          threadId,
          reused: true,
          resumedToolTurn: true,
          prewarmMs: Date.now() - startedAt,
          requestedServiceTier,
          appliedServiceTier: matchedPending.appliedServiceTier,
        }
        yield { type: "attached", threadId }

        const outcome = yield* pumpAttachStream({
          threadId, turnIdRef, appliedServiceTier: matchedPending.appliedServiceTier,
          answeredRequestIds: matchedPending.answeredRequestIds, reusedHot,
          priorUsage: matchedPending.lastUsage || null, isResumedToolTurn: true,
        })
        if (!outcome.parkedForTools) sessionManager.clearPendingTurn(threadId, accountId, { completed: true })
        return
      } catch (err) {
        sessionManager.clearPendingTurn(threadId, accountId)
        sessionManager.invalidateThreadChains(threadId, accountId)
        if (effectivePreviousResponseId) sessionManager.invalidateChain(effectivePreviousResponseId, accountId)
        const status = Number(err?.httpStatus || 0)
        const canFallback =
          !resumed &&
          !signal?.aborted &&
          status !== 401 &&
          status !== 429 &&
          isThreadAccessOrMissingError(err) &&
          (getInputItems || inputItems?.length > 0)
        // If RespondServerRequest/Attach failed BEFORE streaming began (e.g. cloud turn expired),
        // fall through cleanly to Path 2 fresh-thread replay; otherwise propagate the live stream error.
        if (!canFallback) {
          throw err
        }
        effectivePreviousResponseId = ""
      } finally {
        closeAttach()
        if (matchedPending.inFlight && !turnIdRef.parked) {
          sessionManager.clearPendingTurn(threadId, accountId, { completed: turnIdRef.completed })
        }
      }
    }

    // --- Path 2: Standard turn (reuse matched multi-turn thread if safe, else Prewarm -> Attach -> AddUserMessage) ---
    let appliedServiceTier = requestedServiceTier
    let threadId = explicitThreadId
    let reused = false
    let needsResume = false
    let checkedOutConv = null
    let effectiveInputItems = inputItems

    if (!threadId && !effectivePreviousResponseId && conversationPrefixHash && Array.isArray(latestInputItems) && latestInputItems.length > 0) {
      const conv = sessionManager.checkoutConversationThread(cred, conversationPrefixHash)
      if (conv) {
        checkedOutConv = conv
        attach = conv.attach
        conv.attach = null
        threadId = conv.threadId
        reused = true
        appliedServiceTier = conv.appliedServiceTier
        effectiveInputItems = latestInputItems
        needsResume = true
      }
    }

    const runTurnOnThread = async function* ({ tid, isReused, tierApplied, itemsToSend, allowFallbackOnPreAdmitError = false }) {
      attempt.threadId = tid
      const turnIdRef = { value: null }
      let admitted = false
      try {
        signal.throwIfAborted()
        const reusedHot = Boolean(attach && !attach.closed)
        const clientUserMessageId = crypto.randomUUID()
        const addReq = {
          threadId: tid,
          clientUserMessageId,
          model,
          effort: clampEffortForModel(model, effort),
          input: { values: itemsToSend },
        }
        if (requestedServiceTier) {
          addReq.serviceTier = { string: requestedServiceTier }
        } else if (isReused) {
          // A reused thread keeps the tier it was created with; clear it explicitly (NullableString null).
          addReq.serviceTier = { null: {} }
        }
        if (reasoningSummary) {
          addReq.summary = { string: "REASONING_SUMMARY_STRING_AUTO" }
        }
        if (developerInstructions) {
          addReq.developerInstructions = String(developerInstructions)
        }
        if (outputSchema && typeof outputSchema === "object") {
          addReq.outputSchema = outputSchema
        }

        const { dropped: droppedImages } = fitImagesToMessageLimit(addReq)
        if (!reusedHot) {
          if (needsResume && isReused) await resumeThread(cred, tid, { wait: true, fetchImpl, signal, grpcUrl })
          await connect(tid)
        }
        // Calibrate only on small, text-only first prompts with no supplied
        // instructions/tools: multi-turn token counts include accumulated history.
        const text = itemsToSend?.length === 1 && itemsToSend[0].text?.text
        if (!isReused && !baseInstructions && !developerInstructions && !dynamicTools?.length &&
            typeof text === "string" && text.length <= 256) turnIdRef.baselinePromptTokens = estimateTokens(text)
        signal.throwIfAborted()
        onAdmissionStart?.()
        if (isReused) sessionManager.retireThreadChains(tid, accountId)
        const submit = () => addUserMessage(cred, addReq, { fetchImpl, signal, grpcUrl, retryDelaysMs })
        let addRes
        try {
          addRes = await submit()
        } catch (error) {
          // The subscription can outlive the active worker. A definitive
          // “resume required” rejection is recoverable on the same thread/id.
          const resumeRequired = [400, 409, 412].includes(Number(error.httpStatus)) &&
            /thread.{0,40}(?:not (?:loaded|active|resumed)|inactive)|(?:must|required to) resume|resume (?:is )?required/i.test(error.message)
          if (!reusedHot || !resumeRequired || signal.aborted) throw error
          closeAttach()
          await resumeThread(cred, tid, { wait: true, fetchImpl, signal, grpcUrl })
          await connect(tid)
          addRes = await submit()
        }
        admitted = true
        turnIdRef.value = addRes?.turn?.id || null

        yield {
          type: "thread_ready",
          threadId: tid,
          reused: isReused,
          prewarmMs: Date.now() - startedAt,
          requestedServiceTier,
          appliedServiceTier: tierApplied,
        }
        yield { type: "attached", threadId: tid }
        yield {
          type: "admitted",
          threadId: tid,
          turnId: turnIdRef.value,
          admissionOutcome: addRes?.admissionOutcome || "",
          ownerCluster: addRes?.ownerCluster || "",
          clientUserMessageId,
          droppedImages,
        }

        const outcome = yield* pumpAttachStream({
          threadId: tid, turnIdRef, appliedServiceTier: tierApplied, answeredRequestIds: new Set(), reusedHot, submittedItems: itemsToSend,
        })
        return { admitted, parkedForTools: outcome.parkedForTools }
      } catch (err) {
        const status = Number(err?.httpStatus || 0)
        if (
          allowFallbackOnPreAdmitError &&
          !admitted &&
          !signal?.aborted &&
          status !== 401 &&
          status !== 429 &&
          (status === 409 || isThreadAccessOrMissingError(err))
        ) {
          return { admitted: false, parkedForTools: false, fallbackNeeded: true, error: err }
        }
        throw err
      } finally {
        if (admitted && !turnIdRef.completed && !turnIdRef.parked && turnIdRef.value) {
          interruptTurn(cred, tid, turnIdRef.value, { fetchImpl, grpcUrl, signal: sessionManager.lifetime.signal }).catch(() => {})
        }
        closeAttach()
      }
    }

    if (checkedOutConv && threadId) {
      try {
        const gen = runTurnOnThread({
          tid: threadId,
          isReused: true,
          tierApplied: appliedServiceTier,
          itemsToSend: effectiveInputItems,
          allowFallbackOnPreAdmitError: true,
        })
        const outcome = yield* gen
        if (!outcome?.fallbackNeeded) {
          // Thread has advanced past checkedOutConvHash once admitted; always drop the old prefix hash
          // so branching/retrying from the previous turn never reuses the mutated thread.
          return
        }
        // Cached thread expired server-side: drop it and fall back cleanly to fresh Prewarm.
        sessionManager.invalidateThreadChains(threadId, accountId)
        threadId = null
        needsResume = false
        reused = false
        effectiveInputItems = inputItems
      } finally {
        sessionManager.releaseConversationThread(conversationPrefixHash, { drop: true, accountId, checkedOut: checkedOutConv })
      }
    }

    let acquiredFromCache = false
    let chainedFromPrev = false
    let relaxedSandbox = false
    if (!threadId) {
      const acquired = await sessionManager.acquireThread(cred, {
        model,
        serviceTier: requestedServiceTier,
        modelContextWindow: requestedContextWindow,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        warmPool,
        takeHotAttach: true,
        previousResponseId: effectivePreviousResponseId,
        fetchImpl,
        signal,
        grpcUrl,
      })
      attach = acquired.attach ?? null
      releaseChainedThread = acquired.release
      // If a checked-out reader closes before admission, resume like a cold chain.
      needsResume = Boolean(releaseChainedThread && !acquired.resumed)
      threadId = acquired.threadId
      reused = acquired.reused
      acquiredFromCache = Boolean(acquired.reused)
      chainedFromPrev = Boolean(acquired.chained)
      relaxedSandbox = Boolean(acquired.relaxedSandbox)
      if ("appliedServiceTier" in acquired) {
        appliedServiceTier = acquired.appliedServiceTier
      }
    } else {
      sessionManager.discardIdleConversationThread(threadId, accountId)
      needsResume = true
      reused = true
      acquiredFromCache = true
    }

    const canRetryFresh = acquiredFromCache || (!reused && !relaxedSandbox)
    const gen = runTurnOnThread({
      tid: threadId,
      isReused: reused,
      tierApplied: appliedServiceTier,
      itemsToSend: effectiveInputItems ?? getInputItems?.(chainedFromPrev),
      allowFallbackOnPreAdmitError: canRetryFresh,
    })
    const primaryOutcome = yield* gen

    if (!primaryOutcome?.fallbackNeeded) return

    const firstErr = primaryOutcome.error
    if (!acquiredFromCache && firstErr?.httpStatus !== 403) {
      throw firstErr
    }

    // Reused standby / chained / explicit thread failed before admission (or workspace 403 on permissive sandbox):
    // purge stale cache entries and retry once on a brand-new Prewarm thread.
    if (chainedFromPrev && effectivePreviousResponseId) {
      sessionManager.invalidateChain(effectivePreviousResponseId, accountId)
    }
    sessionManager.invalidateThreadChains(threadId, accountId)

    const retryRelaxed = firstErr?.httpStatus === 403
    const retryPre = retryRelaxed
      ? await prewarmAeonChild(cred, {
          model,
          serviceTier: requestedServiceTier,
          modelContextWindow: requestedContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
        })
      : await sessionManager._prewarmFresh(cred, {
          model,
          serviceTier: requestedServiceTier,
          modelContextWindow: requestedContextWindow,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          signal,
          grpcUrl,
        })
    if (retryRelaxed) sessionManager.markRelaxedPrincipal(cred)
    const retryGen = runTurnOnThread({
      tid: retryPre.threadId,
      isReused: false,
      tierApplied: retryPre.appliedServiceTier,
      itemsToSend: inputItems ?? getInputItems?.(),
      allowFallbackOnPreAdmitError: false,
    })
    yield* retryGen
  } finally {
    releaseChainedThread?.()
    signal?.removeEventListener("abort", closeAttach)
    closeAttach()
  }
}
