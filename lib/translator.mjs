import crypto from "node:crypto"
import { MAX_MODEL_CONTEXT_WINDOW, MODEL_CAPACITY, VISIBLE_OUTPUT, isModelCapacityError } from "./constants.mjs"
import { defaultSessionManager, executeAeonChildStream } from "./aeon-client.mjs"
import { AsbRpcError } from "./aeon/rpc.mjs"
import { sessionAccountId } from "./aeon/session.mjs"
import { snapshotResponseChain, buildHistoryInput, computeCompletedThreadHash } from "./protocol/conversation.mjs"
import { executeImageGenerationRequest, parseImageRequestPayload } from "./protocol/images.mjs"
import { streamOutcomes } from "./protocol/stream-outcome.mjs"
import { buildResponsesObject, sse, toChatUsage } from "./protocol/output.mjs"
import { appendTurnInputInstruction } from "./protocol/schema.mjs"
import { extractCustomToolInput, imageDataUrl, imageMediaType, resolveClientToolCall } from "./protocol/tools.mjs"

export { computeHistoryCharBudget, extractToolOutputText, formatConversationToInput } from "./protocol/conversation.mjs"
export { executeImageGenerationRequest, parseImageRequestPayload } from "./protocol/images.mjs"
export { parseAnthropicRequest, parseChatRequest, parseResponsesRequest } from "./protocol/parse.mjs"
export { isStrictCompatibleJsonSchema, resolveOutputSchemaConfig, validateBasicJsonSchema } from "./protocol/schema.mjs"
export { extractCustomToolInput, normalizeDynamicTools, resolveClientToolCall, restoreToolName } from "./protocol/tools.mjs"

/**
 * Executes a parsed protocol request against Codex Cloud (aeon_child) and returns a standard Web Response
 * (either text/event-stream SSE or application/json).
 */
export async function executeProtocolRequest(
  parsed,
  cred,
  {
    warmPool = true,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    onComplete,
    onDebugEvent,
    onAdmissionStart,
    explicitThreadId,
    toolCallSettleMs,
    startTime = performance.now(),
    replayHistory,
  } = {},
) {
  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
  const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
  const createdAt = Math.floor(Date.now() / 1000)

  const accountId = sessionAccountId(cred)
  const chain = sessionManager.getChain(parsed.previousResponseId, accountId)
  const prior = chain?.replayTurns ?? replayHistory
  const priorTurns = prior ?? []
  const requiresHistory = Boolean(parsed.previousResponseId && !prior)
  const missingHistory = () => new AsbRpcError(
    "Previous response history is unavailable. Resend the full conversation without previous_response_id.",
    { httpStatus: 404, code: "previous_response_not_found" },
  )
  const buildInput = (chained, compact = false) => {
    if (!chained && requiresHistory) throw missingHistory()
    const baseItems = !parsed.filteredTurns
      ? parsed.inputItems
      : buildHistoryInput(
          parsed,
          sessionManager.getContextWindow(cred, parsed.upstreamModel || parsed.model),
          compact,
          !chained && priorTurns.length ? [...priorTurns, ...parsed.filteredTurns] : parsed.filteredTurns,
        )
    return parsed.nonStrictSchemaDirective
      ? appendTurnInputInstruction(baseItems, parsed.nonStrictSchemaDirective)
      : baseItems
  }
  const latestItems = parsed.nonStrictSchemaDirective && parsed.latestInputItems
    ? appendTurnInputInstruction(parsed.latestInputItems, parsed.nonStrictSchemaDirective)
    : parsed.latestInputItems
  let replayTurns, responseId
  let emittedVisible = false
  const streamOpts = {
    model: parsed.upstreamModel || parsed.model,
    effort: parsed.effort,
    serviceTier: parsed.serviceTier,
    modelContextWindow: parsed.modelContextWindow ?? null,
    toolCallSettleMs,
    startTime,
    getInputItems: buildInput,
    compactInputFactory: parsed.filteredTurns ? () => buildInput(false, true) : undefined,
    latestInputItems: latestItems,
    baseInstructions: parsed.baseInstructions,
    developerInstructions: parsed.developerInstructions,
    dynamicTools: parsed.dynamicTools,
    toolResults: parsed.toolResults,
    conversationPrefixHash: parsed.conversationPrefixHash,
    outputSchema: parsed.outputSchema,
    reasoningSummary: parsed.reasoningSummary,
    warmPool,
    previousResponseId: parsed.previousResponseId,
    threadId: explicitThreadId,
    sessionManager,
    fetchImpl,
    signal,
    onDebugEvent,
    onAdmissionStart,
    onFirstVisible: () => { emittedVisible = true },
  }

  const saveCompletedConversation = (ev, text, toolCalls) => {
    const { threadId, effectiveModel, serviceTier: appliedServiceTier } = ev
    if (!threadId || ev.error || signal?.aborted) return
    if (parsed.protocol === "responses") responseId = respId
    let attachKey
    if (ev.takeAttach && !explicitThreadId && toolCalls.length === 0) {
      if (!parsed.previousResponseId && parsed.configFingerprint && parsed.filteredTurns?.length) {
        attachKey = parsed.completedThreadHash
          ? parsed.completedThreadHash(text)
          : computeCompletedThreadHash(parsed.configFingerprint, parsed.filteredTurns, text)
      } else {
        // An incremental response cannot identify the full conversation by hash.
        attachKey = responseId
      }
    }
    if (responseId) {
      // A live chain can continue even if its snapshot did not fit the replay
      // cache. Never publish only its new suffix as though it were all history.
      if (!requiresHistory) replayTurns = snapshotResponseChain(priorTurns, parsed.filteredTurns || [], text, toolCalls)
      sessionManager.saveChain(responseId, threadId, effectiveModel, accountId, replayTurns, attachKey)
    }
    if (attachKey) {
      sessionManager.saveConversationThread(attachKey, {
        threadId, accountId, model: effectiveModel, appliedServiceTier, attach: ev.takeAttach(),
      })
    }
  }

  const buildErrorResponse = ({ message, status = 502, code = "", param = "", signIn }) => {
    const httpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502
    const headers = {}
    if (httpStatus === 503 || httpStatus === 429) headers["Retry-After"] = "2"
    if (signIn === "expired") headers["X-Magpie-Sign-In"] = "expired"
    const msg = String(message || "Upstream Codex Cloud error")
    let response
    if (parsed.protocol === "anthropic") {
      const errType =
        httpStatus === 503
          ? "overloaded_error"
          : httpStatus === 429
            ? "rate_limit_error"
            : httpStatus === 401
              ? "authentication_error"
              : httpStatus === 404
                ? "not_found_error"
                : httpStatus === 400 || httpStatus === 413
                  ? "invalid_request_error"
                : "api_error"
      response = Response.json({ type: "error", error: { type: errType, message: msg } }, { status: httpStatus, headers })
    } else {
      const errType =
        httpStatus === 401
          ? "authentication_error"
          : httpStatus === 429
            ? "rate_limit_error"
            : httpStatus === 404
              ? "not_found_error"
              : httpStatus === 400 || httpStatus === 413
                ? "invalid_request_error"
              : "server_error"
      response = Response.json(
        { error: { message: msg, type: errType, ...(code ? { code } : {}), ...(param ? { param } : {}) } },
        { status: httpStatus, headers },
      )
    }
    if (emittedVisible) response[VISIBLE_OUTPUT] = true
    if (httpStatus === 503 && isModelCapacityError(msg, code)) response[MODEL_CAPACITY] = true
    return response
  }

  if (parsed.outputSchemaError) {
    return buildErrorResponse({
      message: parsed.outputSchemaError.message,
      status: parsed.outputSchemaError.httpStatus || 400,
      code: parsed.outputSchemaError.code || "invalid_json_schema",
      param: parsed.outputSchemaError.param || "",
    })
  }

  if (requiresHistory && (!chain || chain.retired) && !parsed.toolResults?.length) {
    const err = missingHistory()
    return buildErrorResponse({ message: err.message, status: err.httpStatus, code: err.code })
  }

  // Non-streaming mode: collect full turn before responding.
  if (!parsed.stream) {
    let text = ""
    let reasoningText = ""
    let fallbackText = ""
    let usage = null
    let effectiveModel = parsed.model
    let appliedServiceTier = parsed.serviceTier || null
    let turnError = null
    let turnErrorStatus = 502
    let turnErrorCode = ""
    let turnErrorSignIn
    let threadId = null
    const toolCalls = []
    const images = []

    try {
      for await (const ev of executeAeonChildStream(cred, streamOpts)) {
        if (ev.type === "thread_ready") {
          threadId = ev.threadId
          usage = null
          if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
        } else if (ev.type === "text_delta") {
          text += ev.delta
        } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
          reasoningText += ev.delta
        } else if (ev.type === "agent_message_completed" && ev.text) {
          fallbackText = ev.text
        } else if (ev.type === "image_generated") {
          images.push(ev)
        } else if (ev.type === "tool_call") {
          const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
          toolCalls.push({
            ...resolved,
            itemId: `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`,
          })
        } else if (ev.type === "token_usage") {
          usage = ev.usage
        } else if (ev.type === "turn_completed") {
          usage = ev.usage || usage
          effectiveModel = ev.effectiveModel || effectiveModel
          if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
          saveCompletedConversation(ev, text || fallbackText, toolCalls)
          turnError = ev.error
          if (ev.errorHttpStatus) turnErrorStatus = ev.errorHttpStatus
          if (ev.errorCode) turnErrorCode = ev.errorCode
          if (ev.errorSignIn) turnErrorSignIn = ev.errorSignIn
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      return buildErrorResponse({
        message: err?.message || String(err),
        status: err?.httpStatus || 502,
        code: err?.code || "",
        signIn: err?.signIn,
      })
    }

    if (!text && fallbackText && toolCalls.length === 0) text = fallbackText
    if (turnError) {
      return buildErrorResponse({
        message: turnError,
        status: turnErrorStatus,
        code: turnErrorCode,
        signIn: turnErrorSignIn,
      })
    }

    onComplete?.({ responseId, replayTurns, model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, images, threadId })

    if (parsed.protocol === "responses") {
      const payload = buildResponsesObject({
        id: respId,
        createdAt,
        model: effectiveModel,
        effort: parsed.effort,
        serviceTier: appliedServiceTier,
        status: "completed",
        text,
        reasoningText,
        toolCalls,
        images,
        msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
        reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
        usage,
      })
      return Response.json(payload)
    }

    if (parsed.protocol === "anthropic") {
      const content = []
      if (reasoningText) content.push({ type: "thinking", thinking: reasoningText, signature: "" })
      if (text || (toolCalls.length === 0 && images.length === 0)) content.push({ type: "text", text })
      for (const tc of toolCalls) {
        content.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: tc.argumentsObj || {},
        })
      }
      for (const img of images) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: imageMediaType(img.result), data: String(img.result || "") },
        })
      }
      return Response.json({
        id: msgId,
        type: "message",
        role: "assistant",
        model: effectiveModel,
        content,
        stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        ...(usage?.estimated ? { metadata: { usage_estimated: true } } : {}),
        usage: {
          input_tokens: usage?.inputTokens || 0,
          cache_read_input_tokens: usage?.cachedInputTokens || 0,
          output_tokens: usage?.outputTokens || 0,
        },
      })
    }

    // OpenAI Chat Completions JSON
    return Response.json({
      id: chatId,
      object: "chat.completion",
      created: createdAt,
      model: effectiveModel,
      service_tier: appliedServiceTier || "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: (toolCalls.length > 0 || images.length > 0) && !text ? null : text,
            ...(reasoningText ? { reasoning_content: reasoningText } : {}),
            ...(images.length > 0
              ? {
                  images: images.map((img) => ({
                    type: "image_url",
                    image_url: { url: imageDataUrl(img) },
                  })),
                }
              : {}),
            ...(toolCalls.length > 0
              ? {
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.callId,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: tc.argumentsJson,
                    },
                  })),
                }
              : {}),
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      ...(usage?.estimated ? { metadata: { usage_estimated: true } } : {}),
      usage: toChatUsage(usage),
    })
  }

  // Streaming SSE mode: wait for the first meaningful upstream event before committing HTTP 200 SSE
  // so pre-output errors (e.g. 503 SERVER_OVERLOADED / 429 / 401) return real HTTP status codes
  // that gateways (Magpie / OpenCode) can retry or fail over immediately.
  const encoder = new TextEncoder()
  const streamCtl = new AbortController()
  const onParentAbort = () => streamCtl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) streamCtl.abort(signal.reason)
    else signal.addEventListener("abort", onParentAbort, { once: true })
  }
  const effectiveStreamOpts = { ...streamOpts, signal: streamCtl.signal }
  const gen = executeAeonChildStream(cred, effectiveStreamOpts)

  let preflightThreadId = null
  let preflightEffectiveModel = parsed.model
  let preflightServiceTier = parsed.serviceTier || null
  let preflightUsage = null
  const preflightEvents = []
  let genExhausted = false

  try {
    while (true) {
      const step = await gen.next()
      if (step.done) {
        genExhausted = true
        break
      }
      const ev = step.value
      if (ev.type === "thread_ready") {
        preflightThreadId = ev.threadId
        preflightUsage = null
        preflightEffectiveModel = parsed.model
        if ("appliedServiceTier" in ev) preflightServiceTier = ev.appliedServiceTier
        continue
      }
      if (ev.type === "model_rerouted" && ev.toModel) {
        preflightEffectiveModel = ev.toModel
        continue
      }
      if (ev.type === "token_usage") {
        preflightUsage = ev.usage
        continue
      }
      if (
        ev.type === "reasoning_summary_delta" ||
        ev.type === "reasoning_delta" ||
        ev.type === "text_delta" ||
        ev.type === "tool_call" ||
        ev.type === "image_generated" ||
        (ev.type === "agent_message_completed" && ev.text) ||
        ev.type === "turn_completed"
      ) {
        if (ev.type === "turn_completed" && ev.error) {
          if (signal) signal.removeEventListener("abort", onParentAbort)
          await gen.return()
          return buildErrorResponse({
            message: ev.error,
            status: ev.errorHttpStatus || 502,
            code: ev.errorCode || "",
            signIn: ev.errorSignIn,
          })
        }
        preflightEvents.push(ev)
        break
      }
    }
  } catch (err) {
    if (signal) signal.removeEventListener("abort", onParentAbort)
    streamCtl.abort()
    if (signal?.aborted) throw err
    return buildErrorResponse({
      message: err?.message || String(err),
      status: err?.httpStatus || 502,
      code: err?.code || "",
      signIn: err?.signIn,
    })
  }

  let closed = false
  let keepalive = null
  const outcome = { usage: null }

  const bodyStream = new ReadableStream({
    async start(controller) {
      const emit = (chunk) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closed = true
        }
      }
      keepalive = setInterval(() => {
        emit(": keepalive\n\n")
      }, 5000)
      keepalive.unref?.()
      let seq = 0
      let text = ""
      let reasoningText = ""
      let fallbackText = ""
      let usage = preflightUsage
      let effectiveModel = preflightEffectiveModel
      let appliedServiceTier = preflightServiceTier
      let threadId = preflightThreadId
      const toolCalls = []
      const images = []
      const emittedOutputItems = []

      let msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
      let reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
      let reasoningActive = false
      let textActive = false
      let anyTextEmitted = false
      let currentReasoningText = ""
      let currentMsgText = ""
      let nextOutputIndex = 0
      let reasoningOutputIndex = 0
      let textOutputIndex = 0

      // Anthropic block indexes
      let anthropicBlockIndex = 0
      let anthropicThinkingIdx = -1
      let anthropicTextIdx = -1

      const closeTextIfOpen = () => {
        if (!textActive) return
        textActive = false
        if (parsed.protocol === "responses") {
          const itemObj = {
            id: msgItemId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: currentMsgText, annotations: [] }],
          }
          emittedOutputItems.push(itemObj)
          emit(
            sse("response.output_text.done", {
              type: "response.output_text.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              text: currentMsgText,
            }),
          )
          emit(
            sse("response.content_part.done", {
              type: "response.content_part.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: currentMsgText, annotations: [] },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: itemObj,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicTextIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicTextIdx }))
          anthropicTextIdx = -1
        }
        currentMsgText = ""
      }

      const closeReasoningIfOpen = () => {
        if (!reasoningActive) return
        reasoningActive = false
        if (parsed.protocol === "responses") {
          const itemObj = {
            id: reasoningItemId,
            type: "reasoning",
            status: "completed",
            summary: [{ type: "summary_text", text: currentReasoningText }],
          }
          emittedOutputItems.push(itemObj)
          emit(
            sse("response.reasoning_summary_text.done", {
              type: "response.reasoning_summary_text.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              text: currentReasoningText,
            }),
          )
          emit(
            sse("response.reasoning_summary_part.done", {
              type: "response.reasoning_summary_part.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: currentReasoningText },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: itemObj,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicThinkingIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicThinkingIdx }))
          anthropicThinkingIdx = -1
        }
        currentReasoningText = ""
      }

      const openReasoningIfNeeded = () => {
        if (reasoningActive) return
        closeTextIfOpen()
        reasoningActive = true
        currentReasoningText = ""
        reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
        if (parsed.protocol === "responses") {
          reasoningOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
            }),
          )
          emit(
            sse("response.reasoning_summary_part.added", {
              type: "response.reasoning_summary_part.added",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: "" },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicThinkingIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicThinkingIdx,
              content_block: { type: "thinking", thinking: "" },
            }),
          )
        }
      }

      const openTextIfNeeded = () => {
        if (textActive) return
        closeReasoningIfOpen()
        textActive = true
        anyTextEmitted = true
        currentMsgText = ""
        msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
        if (parsed.protocol === "responses") {
          textOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
            }),
          )
          emit(
            sse("response.content_part.added", {
              type: "response.content_part.added",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicTextIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicTextIdx,
              content_block: { type: "text", text: "" },
            }),
          )
        }
      }

      try {
        // Emit opening envelope with confirmed serviceTier / model now that upstream is producing output.
        if (parsed.protocol === "responses") {
          const initial = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "in_progress",
            text: "",
            reasoningText: "",
            msgItemId,
            reasoningItemId,
            usage: null,
          })
          emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }))
          emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model: effectiveModel,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            }),
          )
        }

        const remainingEvents = async function* () {
          for (const ev of preflightEvents) yield ev
          if (!genExhausted) yield* gen
        }

        for await (const ev of remainingEvents()) {
          if (closed) break
          if (ev.type === "thread_ready") {
            threadId = ev.threadId
            if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
          } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
            openReasoningIfNeeded()
            reasoningText += ev.delta
            currentReasoningText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.reasoning_summary_text.delta", {
                  type: "response.reasoning_summary_text.delta",
                  sequence_number: seq++,
                  item_id: reasoningItemId,
                  output_index: reasoningOutputIndex,
                  summary_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicThinkingIdx,
                  delta: { type: "thinking_delta", thinking: ev.delta },
                }),
              )
            }
          } else if (ev.type === "text_delta") {
            openTextIfNeeded()
            text += ev.delta
            currentMsgText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.output_text.delta", {
                  type: "response.output_text.delta",
                  sequence_number: seq++,
                  item_id: msgItemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicTextIdx,
                  delta: { type: "text_delta", text: ev.delta },
                }),
              )
            }
          } else if (ev.type === "tool_call") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
            const isCustom = resolved.kind === "custom"
            const itemId = `${isCustom ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`
            const tc = { ...resolved, itemId }
            toolCalls.push(tc)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              if (isCustom) {
                const input = tc.customInput ?? extractCustomToolInput(tc)
                const customDoneItem = {
                  id: itemId,
                  type: "custom_tool_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  ...(tc.namespace ? { namespace: tc.namespace } : {}),
                  input,
                }
                emittedOutputItems.push(customDoneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "custom_tool_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      input: "",
                    },
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.delta", {
                    type: "response.custom_tool_call_input.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: input,
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.done", {
                    type: "response.custom_tool_call_input.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    input,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: customDoneItem,
                  }),
                )
              } else {
                const fcDoneItem = {
                  id: itemId,
                  type: "function_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  ...(tc.namespace ? { namespace: tc.namespace } : {}),
                  arguments: tc.argumentsJson,
                }
                emittedOutputItems.push(fcDoneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "function_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      arguments: "",
                    },
                  }),
                )
                emit(
                  sse("response.function_call_arguments.delta", {
                    type: "response.function_call_arguments.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.function_call_arguments.done", {
                    type: "response.function_call_arguments.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    arguments: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: fcDoneItem,
                  }),
                )
              }
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: tc.index,
                            id: tc.callId,
                            type: "function",
                            function: {
                              name: tc.name,
                              arguments: tc.argumentsJson,
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "tool_use",
                    id: tc.callId,
                    name: tc.name,
                    input: {},
                  },
                }),
              )
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIdx,
                  delta: {
                    type: "input_json_delta",
                    partial_json: tc.argumentsJson,
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "image_generated") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const itemId = ev.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`
            const img = { ...ev, itemId }
            images.push(img)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              const doneItem = {
                id: itemId,
                type: "image_generation_call",
                status: "completed",
                result: String(img.result || ""),
                ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
              }
              emittedOutputItems.push(doneItem)
              emit(
                sse("response.output_item.added", {
                  type: "response.output_item.added",
                  sequence_number: seq++,
                  output_index: outIdx,
                  item: { id: itemId, type: "image_generation_call", status: "in_progress", result: "" },
                }),
              )
              emit(
                sse("response.output_item.done", {
                  type: "response.output_item.done",
                  sequence_number: seq++,
                  output_index: outIdx,
                  item: doneItem,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: { images: [{ type: "image_url", image_url: { url: imageDataUrl(img) } }] },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "image",
                    source: { type: "base64", media_type: imageMediaType(img.result), data: String(img.result || "") },
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "agent_message_completed" && ev.text) {
            fallbackText = ev.text
          } else if (ev.type === "token_usage") {
            usage = ev.usage
          } else if (ev.type === "turn_completed") {
            usage = ev.usage || usage
            effectiveModel = ev.effectiveModel || effectiveModel
            if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
            if (ev.error) throw new Error(ev.error)
            saveCompletedConversation(ev, text || fallbackText, toolCalls)
          }
        }

        if (closed) return

        // If upstream coalesced text only into itemCompleted without deltas, emit it now.
        if (!text && fallbackText && toolCalls.length === 0) {
          openTextIfNeeded()
          text = fallbackText
          currentMsgText = fallbackText
          if (parsed.protocol === "responses") {
            emit(
              sse("response.output_text.delta", {
                type: "response.output_text.delta",
                sequence_number: seq++,
                item_id: msgItemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: text,
              }),
            )
          } else if (parsed.protocol === "chat") {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                service_tier: appliedServiceTier || "default",
                choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
              }),
            )
          } else if (parsed.protocol === "anthropic") {
            emit(
              sse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicTextIdx,
                delta: { type: "text_delta", text },
              }),
            )
          }
        }

        closeReasoningIfOpen()
        if (!anyTextEmitted && toolCalls.length === 0 && images.length === 0) openTextIfNeeded()
        closeTextIfOpen()

        onComplete?.({ responseId, replayTurns, model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, images, threadId })

        if (parsed.protocol === "responses") {
          const doneResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "completed",
            text,
            reasoningText,
            toolCalls,
            msgItemId,
            reasoningItemId,
            outputItems: emittedOutputItems,
            usage,
          })
          emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
            }),
          )
          if (parsed.includeUsage && usage) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                service_tier: appliedServiceTier || "default",
                choices: [],
                ...(usage.estimated ? { metadata: { usage_estimated: true } } : {}),
                usage: toChatUsage(usage),
              }),
            )
          }
          emit(sse("", "[DONE]"))
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null },
              ...(usage?.estimated ? { metadata: { usage_estimated: true } } : {}),
              usage: {
                input_tokens: usage?.inputTokens || 0,
                cache_read_input_tokens: usage?.cachedInputTokens || 0,
                cache_creation_input_tokens: usage?.cacheWriteInputTokens || 0,
                output_tokens: usage?.outputTokens || 0,
              },
            }),
          )
          emit(sse("message_stop", { type: "message_stop" }))
        }
      } catch (err) {
        if (!closed) {
          const message = err?.message || String(err)
          const error = parsed.protocol === "responses" ? { type: "error", message, code: "server_error" }
            : { type: parsed.protocol === "anthropic" ? "api_error" : "server_error", message }
          Object.assign(outcome, { error: message, errorType: error.type, errorCode: error.code || "" })
          if (parsed.protocol === "responses") emit(sse("error", error))
          else if (parsed.protocol === "anthropic") emit(sse("error", { type: "error", error }))
          else {
            emit(sse("", { error }))
            emit(sse("", "[DONE]"))
          }
        }
      } finally {
        outcome.usage = usage?.estimated ? null : usage ?? null
        if (signal) signal.removeEventListener("abort", onParentAbort)
        if (keepalive) {
          clearInterval(keepalive)
          keepalive = null
        }
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {}
        }
      }
    },
    cancel() {
      closed = true
      if (keepalive) {
        clearInterval(keepalive)
        keepalive = null
      }
      if (signal) signal.removeEventListener("abort", onParentAbort)
      streamCtl.abort()
      return gen.return().catch(() => {})
    },
  })

  const response = new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
  streamOutcomes.set(response, outcome)
  return response
}

export function imagesFromChatCompletion(completion) {
  const images = completion?.choices?.[0]?.message?.images
  if (!Array.isArray(images)) return []
  return images
    .map((img) => String(img?.image_url?.url || img?.url || ""))
    .map((url) => {
      const m = /^data:[^;,]+;base64,([\s\S]+)$/.exec(url)
      return m ? m[1] : ""
    })
    .filter(Boolean)
}

/**
 * Serve an OpenAI Images API request (/v1/images/generations or /v1/images/edits).
 * Tries the native direct Codex Images endpoint (independent 24h imagegen_premium quota)
 * first, falling back seamlessly to Codex Cloud aeon_child native image_gen when needed.
 */
export async function executeImagesRequest(body, cred, opts = {}) {
  let reqData
  try {
    reqData = body && typeof body === "object" && "inputImages" in body
      ? body
      : await parseImageRequestPayload({
          contentType: opts.contentType || "",
          rawBody: body,
          isEdit: Boolean(opts.isEdit),
        })
  } catch (err) {
    return Response.json(
      { error: { message: err?.message || "Invalid image request", type: err?.errorType || "invalid_request_error", ...(err?.errorCode ? { code: err.errorCode } : {}) } },
      { status: err?.httpStatus || 400 },
    )
  }
  return executeImageGenerationRequest(reqData, cred, {
    sessionManager: opts.sessionManager,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
    serviceTier: opts.defaults?.headerServiceTier ?? opts.defaults?.defaultServiceTier ?? null,
    imageRoute: opts.imageRoute || opts.defaults?.imageRoute || "auto",
    onComplete: opts.onComplete,
    onAdmissionStart: opts.onAdmissionStart,
    startTime: opts.startTime,
  })
}

export function buildModelsListResponse(models, { maxContextWindow = false } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: now,
      owned_by: "codex-aeon",
      display_name: m.name || `Codex Aeon · ${m.displayName || m.id}`,
      name: m.name || `Codex Aeon · ${m.displayName || m.id}`,
      context_length: maxContextWindow ? (m.maxContext || MAX_MODEL_CONTEXT_WINDOW) : (m.context || 272000),
      max_output_tokens: m.output || 128000,
      ...(m.imageOutput
        ? {
            type: "image",
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
            supported_reasoning_efforts: [],
            supported_service_tiers: [],
          }
        : {
            supported_reasoning_efforts: m.efforts || ["low", "medium", "high", "xhigh", "max"],
            supported_service_tiers: m.serviceTiers || ["fast"],
          }),
    })),
  }
}
