// Server requests from a parked turn: tool call ids, tool output and the replies that resume or reject them.
import crypto from "node:crypto"
import { ASB_GRPC_URL, MAX_TOOL_OUTPUT_CHARS, RPC_METHODS } from "../constants.mjs"
import { callAsbUnary, retryTransient } from "./rpc.mjs"

export function extractServerRequestId(idObj) {
  if (typeof idObj === "string") return idObj
  if (idObj && typeof idObj === "object") {
    if (typeof idObj.string === "string" && idObj.string) return idObj.string
    if (idObj.integer !== undefined && idObj.integer !== null) return String(idObj.integer)
  }
  return ""
}

export function sanitizeToolCallId(raw) {
  const s = String(raw || "").trim()
  if (!s) return `call_${crypto.randomBytes(12).toString("hex")}`
  const cleaned = s.replace(/[^a-zA-Z0-9_-]/g, "_")
  return cleaned.slice(0, 128) || `call_${crypto.randomBytes(12).toString("hex")}`
}

export function truncateTextHeadTail(text, maxChars) {
  const s = typeof text === "string" ? text : String(text ?? "")
  const cap = Number(maxChars || 0)
  if (!cap || cap <= 0 || s.length <= cap) return s
  const markerTpl = (omitted) => `\n...[truncated ${omitted} chars of ${s.length} total]...\n`
  const estMarkerLen = markerTpl(s.length).length
  if (cap <= estMarkerLen + 32) {
    return s.slice(0, cap)
  }
  const budget = cap - estMarkerLen
  const headLen = Math.floor(budget * 0.6)
  const tailLen = Math.max(0, budget - headLen)
  const omitted = s.length - headLen - tailLen
  return `${s.slice(0, headLen)}${markerTpl(omitted)}${tailLen > 0 ? s.slice(s.length - tailLen) : ""}`
}

export function normalizeToolOutputItems(content, { maxChars = MAX_TOOL_OUTPUT_CHARS } = {}) {
  const items = []
  if (typeof content === "string") {
    items.push({ inputText: { text: truncateTextHeadTail(content, maxChars) } })
    return items
  }
  if (Array.isArray(content)) {
    const texts = []
    for (const part of content) {
      if (!part) continue
      if (typeof part === "string") {
        texts.push(part)
      } else if (typeof part.text === "string" && (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        texts.push(part.text)
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "input_image" && part.image_url) {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
        const mt = part.source.media_type || "image/png"
        items.push({ inputImage: { imageUrl: `data:${mt};base64,${part.source.data}` } })
      } else {
        texts.push(JSON.stringify(part))
      }
    }
    if (texts.length > 0) {
      items.unshift({ inputText: { text: truncateTextHeadTail(texts.join("\n"), maxChars) } })
    }
  } else if (content !== null && content !== undefined) {
    items.push({ inputText: { text: truncateTextHeadTail(JSON.stringify(content), maxChars) } })
  }
  if (items.length === 0) {
    items.push({ inputText: { text: "" } })
  }
  return items
}

export async function respondDynamicToolCall(
  cred,
  { threadId, requestId, content, success = true, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, retryDelaysMs },
) {
  const request = {
    threadId,
    requestId: String(requestId),
    result: {
      dynamicToolCallResponse: {
        contentItems: { values: normalizeToolOutputItems(content) },
        success: Boolean(success),
      },
    },
  }
  return retryTransient(() => callAsbUnary(RPC_METHODS.RESPOND_SERVER_REQUEST, request, cred, {
    fetchImpl, signal, grpcUrl,
  }), signal, retryDelaysMs)
}

export async function rejectServerRequest(
  cred,
  { threadId, requestId, message = "Unsupported server request in stateless proxy", code = -32601, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  if (!threadId || !requestId) return
  try {
    await callAsbUnary(
      RPC_METHODS.RESPOND_SERVER_REQUEST,
      {
        threadId,
        requestId: String(requestId),
        error: { code, message },
      },
      cred,
      { fetchImpl, signal, grpcUrl, background: true },
    )
  } catch {
    // Best-effort rejection to avoid turn deadlock.
  }
}
