// Response shaping: SSE frames, usage and Responses API objects.
import crypto from "node:crypto"
import { extractCustomToolInput } from "./tools.mjs"

export function sse(eventName, payload) {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload)
  return eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`
}

function toResponsesUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    }
  }
  return {
    input_tokens: u.inputTokens || 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    output_tokens: u.outputTokens || 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

export function toChatUsage(u) {
  if (!u) {
    return {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    }
  }
  return {
    prompt_tokens: u.inputTokens || 0,
    prompt_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    completion_tokens: u.outputTokens || 0,
    completion_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

export function buildResponsesObject({ id, createdAt, model, effort, serviceTier, status, text, reasoningText, toolCalls = [], images = [], msgItemId, reasoningItemId, outputItems, usage, error }) {
  const output = Array.isArray(outputItems) ? outputItems : []
  if (!Array.isArray(outputItems)) {
    if (reasoningText) {
      output.push({
        id: reasoningItemId,
        type: "reasoning",
        status: status === "completed" ? "completed" : "in_progress",
        summary: [{ type: "summary_text", text: reasoningText }],
      })
    }
    if (text || (status === "completed" && toolCalls.length === 0 && images.length === 0)) {
      output.push({
        id: msgItemId,
        type: "message",
        status: status === "completed" ? "completed" : "in_progress",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text,
            annotations: [],
          },
        ],
      })
    }
    for (const tc of toolCalls) {
      if (tc.kind === "custom" || tc.custom) {
        output.push({
          id: tc.itemId || `ctc_${crypto.randomBytes(8).toString("hex")}`,
          type: "custom_tool_call",
          status: "completed",
          call_id: tc.callId,
          name: tc.name,
          ...(tc.namespace ? { namespace: tc.namespace } : {}),
          input: tc.customInput ?? extractCustomToolInput(tc),
        })
        continue
      }
      output.push({
        id: tc.itemId || `fc_${crypto.randomBytes(8).toString("hex")}`,
        type: "function_call",
        status: "completed",
        call_id: tc.callId,
        name: tc.name,
        ...(tc.namespace ? { namespace: tc.namespace } : {}),
        arguments: tc.argumentsJson,
      })
    }
    for (const img of images) {
      output.push({
        id: img.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`,
        type: "image_generation_call",
        status: "completed",
        result: String(img.result || ""),
        ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      })
    }
  }
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: error ? { code: "server_error", message: String(error) } : null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    reasoning: { effort, summary: reasoningText ? "auto" : null },
    service_tier: serviceTier || "default",
    usage: status === "completed" ? toResponsesUsage(usage) : null,
    metadata: {
      upstream: "codex-cloud-backend",
      ...(usage?.estimated ? { usage_estimated: true } : {}),
      thread_source: "aeon_child",
      ...(serviceTier ? { applied_service_tier: serviceTier } : {}),
    },
  }
}
