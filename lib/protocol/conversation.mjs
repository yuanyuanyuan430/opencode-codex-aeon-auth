// Conversation history: instructions, chain hashing, tool output text and Aeon input items.
import crypto from "node:crypto"
import { AEON_CLOUD_BASELINE_TOKENS, MAX_TOOL_OUTPUT_CHARS, getModelContextWindow } from "../constants.mjs"
import { truncateTextHeadTail } from "../aeon/tool-calls.mjs"
import { DEFAULT_TOOL_BASE_INSTRUCTIONS } from "./tools.mjs"

export function splitInstructions(sysParts, devParts, hasTools, toolChoiceHint, toolRenameHint) {
  const sysText = sysParts.filter(Boolean).join("\n\n").trim()
  const devList = [...devParts.filter(Boolean)]
  if (toolRenameHint) devList.push(toolRenameHint)
  if (toolChoiceHint) devList.push(toolChoiceHint)
  const devText = devList.join("\n\n").trim()

  let baseInstructions = sysText || undefined
  let developerInstructions = devText || undefined
  if (!baseInstructions && hasTools) {
    baseInstructions = developerInstructions || DEFAULT_TOOL_BASE_INSTRUCTIONS
    if (baseInstructions === developerInstructions) {
      developerInstructions = undefined
    }
  }
  return { baseInstructions, developerInstructions }
}

function hashText(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 20)
}

export function computeConfigFingerprint({ model, serviceTier, baseInstructions, developerInstructions, dynamicTools }) {
  const toolSig =
    Array.isArray(dynamicTools) && dynamicTools.length > 0 ? hashText(JSON.stringify(dynamicTools)) : ""
  return hashText(`${model}\0${serviceTier || ""}\0${baseInstructions || ""}\0${developerInstructions || ""}\0${toolSig}`)
}

function serializeTurnForHash(t) {
  return `${t.role}:${String(t.text || "").trim()}:${(t.images || []).length}`
}

export function computeTurnChainInfo({ turns, configFingerprint, hasTrailingToolResults }) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  const fullFingerprint = hashText(`${configFingerprint}\0${filtered.map(serializeTurnForHash).join("\u001f")}`)

  if (hasTrailingToolResults || filtered.length < 2) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  let lastAssistantIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i].role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === filtered.length - 1) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const trailing = filtered.slice(lastAssistantIdx + 1)
  if (!trailing.every((t) => ["user", "system", "developer"].includes(t.role))) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const prior = filtered.slice(0, lastAssistantIdx + 1)
  const conversationPrefixHash = hashText(`${configFingerprint}\0${prior.map(serializeTurnForHash).join("\u001f")}`)
  const latestInputItems = formatConversationToInput(trailing)

  return {
    conversationPrefixHash,
    latestInputItems: latestInputItems.length ? latestInputItems : null,
    configFingerprint,
    filteredTurns: filtered,
    fullFingerprint,
  }
}

export function computeCompletedThreadHash(configFingerprint, filteredTurns, assistantText) {
  const withAssistant = [...(filteredTurns || []), { role: "assistant", text: assistantText || "", images: [] }]
  return hashText(`${configFingerprint}\0${withAssistant.map(serializeTurnForHash).join("\u001f")}`)
}

// A Responses client may send only previous_response_id and a delta. Keep a
// bounded, account-scoped text snapshot for rebuilding an overflowed chain.
export function snapshotResponseChain(prior, turns, text, calls) {
  const history = [...prior, ...turns]
  if (text) history.push({ role: "assistant", text })
  for (const call of calls) history.push({ role: "assistant", text: `[Tool Call ${call.name} (call_id=${call.callId})]: ${call.argumentsJson}` })
  const recent = 6
  const kept = history.length <= recent + 1 ? history : [
    history.slice(0, -recent).find((turn) => turn.role === "user" && !turn.toolResult) || history[0],
    { role: "user", text: HISTORY_OMITTED },
    ...history.slice(-recent),
  ]
  return kept.map((turn) => {
    const raw = turn.text || ""
    // Copy long excerpts so a substring cannot retain a multi-megabyte source buffer.
    const excerpt = raw.length > 4096 ? Buffer.from(truncateTextHeadTail(raw, 4096)).toString() : raw
    return { role: turn.role, text: excerpt + (turn.images?.length ? " [earlier image omitted]" : ""), toolResult: turn.toolResult }
  })
}

const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{512,}/g

function stripDataImageUris(str) {
  if (typeof str !== "string" || !str.includes("data:image/")) return String(str ?? "")
  return str.replace(DATA_IMAGE_URI_RE, "[image omitted]")
}

function sanitizeToolObjectForText(val, depth = 0) {
  if (val === null || val === undefined) return val
  if (typeof val === "string") return stripDataImageUris(val)
  if (typeof val !== "object") return val
  if (depth >= 6) return "[nested object]"
  if (Array.isArray(val)) return val.map((item) => sanitizeToolObjectForText(item, depth + 1))
  if (val.type === "image" && val.source?.type === "base64") return "[image omitted]"
  if (val.type === "image_url" || val.type === "input_image") return "[image omitted]"
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    if (
      typeof v === "string" &&
      v.length > 1024 &&
      /^(data|base64|image_base64|b64_json|image_data)$/i.test(k) &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))
    ) {
      out[k] = "[base64 image omitted]"
    } else {
      out[k] = sanitizeToolObjectForText(v, depth + 1)
    }
  }
  return out
}

/** Flatten a client tool result to text, dropping inline images and capping size. */
export function extractToolOutputText(raw, maxChars = MAX_TOOL_OUTPUT_CHARS) {
  if (raw === null || raw === undefined) return ""
  if (typeof raw === "string") {
    return truncateTextHeadTail(stripDataImageUris(raw), maxChars)
  }
  if (Array.isArray(raw)) {
    const parts = []
    for (const part of raw) {
      if (part === null || part === undefined) continue
      if (typeof part === "string") {
        parts.push(stripDataImageUris(part))
      } else if (
        typeof part.text === "string" &&
        (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")
      ) {
        parts.push(stripDataImageUris(part.text))
      } else if (
        part.type === "image_url" ||
        part.type === "input_image" ||
        (part.type === "image" && (part.source?.type === "base64" || part.source?.data || part.image_url))
      ) {
        parts.push("[image omitted]")
      } else {
        parts.push(JSON.stringify(sanitizeToolObjectForText(part)))
      }
    }
    return truncateTextHeadTail(parts.join("\n"), maxChars)
  }
  if (typeof raw === "object") {
    if (
      raw.type === "image_url" ||
      raw.type === "input_image" ||
      (raw.type === "image" && (raw.source?.type === "base64" || raw.source?.data || raw.image_url))
    ) {
      return "[image omitted]"
    }
    return truncateTextHeadTail(JSON.stringify(sanitizeToolObjectForText(raw)), maxChars)
  }
  return truncateTextHeadTail(String(raw), maxChars)
}

// Integer hundredths keep rounding independent of how the text is split into turns.
function tokenUnits(text) {
  let units = 0
  for (let i = 0; i < text.length; i++) {
    const point = text.codePointAt(i)
    units += point < 128 ? 28 : 125
    if (point > 0xffff) i++
  }
  return units
}

export function estimateTokens(text) {
  return Math.ceil(tokenUnits(String(text ?? "")) / 100)
}

const COMPACT_FRACTION = 0.68

function historyWindow({ model, upstreamModel, baseInstructions, developerInstructions, dynamicTools, outputSchema }, observed) {
  const modelWindow = Math.min(getModelContextWindow(upstreamModel || model), 475000)
  const observation = Number(observed)
  const window = Number.isSafeInteger(observation) && observation > 0 ? Math.min(observation, modelWindow) : modelWindow
  const fixedTokens = AEON_CLOUD_BASELINE_TOKENS + estimateTokens(JSON.stringify({
    baseInstructions: baseInstructions || undefined,
    developerInstructions: developerInstructions || undefined,
    dynamicTools: dynamicTools?.length ? { values: dynamicTools } : undefined,
    outputSchema,
  }))
  const outputReserve = Math.min(24000, Math.floor(window * 0.1))
  return { window, fixedTokens, maxTokens: Math.max(0, window - fixedTokens - outputReserve) }
}

/** Legacy ASCII character allowance. Protocol requests use the token budget directly. */
export function computeHistoryCharBudget(options) {
  const { maxTokens } = historyWindow(options, options.observedContextWindow)
  // A zero maxChars has always meant unlimited to callers of the legacy interface.
  return Math.max(1, Math.floor(maxTokens * 3.5))
}

export function extractTextAndImages(content, aliasName = (name) => name) {
  const texts = []
  const images = []
  if (typeof content === "string") {
    if (content) texts.push(content)
    return { text: texts.join("\n"), images }
  }
  if (!Array.isArray(content)) return { text: "", images }
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      texts.push(part)
      continue
    }
    if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || !part.type)) {
      texts.push(part.text)
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "input_image" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
      const mt = part.source.media_type || "image/png"
      images.push({ image: { image: { url: `data:${mt};base64,${part.source.data}` } } })
    } else if (part.type === "image" && part.source?.type === "url" && part.source?.url) {
      images.push({ image: { image: { url: part.source.url } } })
    } else if (part.type === "tool_use") {
      const ns = String(part.namespace || "")
      const label = `${ns ? `${ns}.` : ""}${aliasName(part.name || "tool", ns)}`
      texts.push(`[Tool Call ${label}]: ${JSON.stringify(part.input ?? {})}`)
    } else if (part.type === "tool_result") {
      const inner = extractToolOutputText(part.content ?? "")
      texts.push(`[Tool Result ${part.tool_use_id || ""}]: ${inner}`)
    }
  }
  return { text: texts.join("\n"), images }
}

const LABELS = { assistant: "Assistant", developer: "Developer", system: "System", tool: "Tool" }
const HISTORY_OMITTED = "[Earlier conversation history omitted to fit model context window]"
const TEXT_TRUNCATED = "\n...[truncated]...\n"
const QUOTE_UNITS = tokenUnits('""')
const INPUT_ENVELOPE = tokenUnits(JSON.stringify({ values: [{ text: { text: "" } }] }))

function rolePrefix(turn, mixed) {
  return mixed ? `${LABELS[turn.role] || "User"}:\n` : ""
}

// JSON escapes quotes, backslashes, controls and lone surrogates on the wire.
function serializedTextUnits(text) {
  return tokenUnits(JSON.stringify(text)) - QUOTE_UNITS
}

function headTail(text, limit, measure) {
  if (measure(text) <= limit) return text
  if (measure(TEXT_TRUNCATED) > limit) return measure("…") <= limit ? "…" : ""
  let low = 0
  let high = text.length
  let best = TEXT_TRUNCATED
  while (low <= high) {
    const count = Math.floor((low + high) / 2)
    let head = Math.ceil(count * 0.6)
    let tail = text.length - (count - head)
    // Move both cuts outside surrogate pairs before measuring the candidate.
    if (head && /[\uDC00-\uDFFF]/.test(text.charAt(head))) head--
    if (/[\uDC00-\uDFFF]/.test(text.charAt(tail))) tail++
    const excerpt = text.slice(0, head) + TEXT_TRUNCATED + text.slice(tail)
    if (measure(excerpt) <= limit) {
      best = excerpt
      low = count + 1
    } else high = count - 1
  }
  return best
}

function fitHistory(turns, limit, measure) {
  const mixed = turns.some((t) => t.role !== "user")
  const separator = measure("\n\n")
  // Charge one separator per line, then credit the nonexistent final separator.
  const capacity = limit + separator
  const overhead = (t) => measure(rolePrefix(t, mixed)) + separator
  const cost = (t) => t.text ? measure(t.text) + overhead(t) : 0
  const fit = (t, allowance) => ({ ...t, text: headTail(t.text || "", allowance - overhead(t), measure) })
  const costs = turns.map(cost)
  let total = costs.reduce((sum, n) => sum + n, 0)
  if (total <= capacity) return turns

  const working = turns.slice()
  const latestUser = turns.findLastIndex((t) => t.role === "user" && !t.toolResult)
  const protectedStart = Math.max(turns.length - 6, latestUser)
  const toolLimit = 1500 * measure("x")
  for (let i = 0; i < protectedStart && total > capacity; i++) {
    const t = working[i]
    if ((t.role === "tool" || t.toolResult) && costs[i] > toolLimit + overhead(t)) {
      const allowance = Math.max(toolLimit + overhead(t), costs[i] - (total - capacity))
      working[i] = fit(t, allowance)
      const updated = cost(working[i])
      total -= costs[i] - updated
      costs[i] = updated
    }
  }
  if (total <= capacity) return working
  if (working.length === 1) return [fit(working[0], capacity)]

  const marker = { role: "user", text: HISTORY_OMITTED, images: [] }
  const firstUser = working.findIndex((t) => t.role === "user" && !t.toolResult)
  const firstIndex = firstUser >= 0 && firstUser < working.length - 1 ? firstUser : 0
  const first = fit(working[firstIndex], Math.floor(capacity * 0.25))
  let remaining = capacity - cost(first)
  if (cost(marker) > remaining / 2) marker.text = "[omitted]"
  const reserveMarker = working.length > 2 && cost(marker) <= remaining / 2
  if (reserveMarker) remaining -= cost(marker)
  const tail = []
  for (let i = working.length - 1; i > firstIndex; i--) {
    if (costs[i] <= remaining) {
      tail.push(working[i])
      remaining -= costs[i]
    } else {
      const partial = fit(working[i], remaining)
      if (partial.text || partial.images?.length) tail.push(partial)
      break
    }
  }
  const skipped = working.length - 1 - tail.length
  return [first, ...(skipped && reserveMarker ? [marker] : []), ...tail.reverse()]
}

export function formatConversationToInput(turns, opts = {}) {
  const { maxChars = 0, maxTokens } = opts || {}
  let filtered = turns.filter((t) => t.text || t.images?.length)
  if (!filtered.length) filtered = [{ role: "user", text: "Hello" }]
  if (maxChars > 0) filtered = fitHistory(filtered, Number(maxChars), (text) => text.length)
  if (Number.isFinite(maxTokens)) {
    const limit = Math.floor(maxTokens) * 100 - INPUT_ENVELOPE
    if (limit < tokenUnits(" ")) {
      throw Object.assign(new RangeError("Model context window has no room for conversation input"), {
        httpStatus: 400, code: "context_length_exceeded",
      })
    }
    filtered = fitHistory(filtered, limit, serializedTextUnits)
  }

  const mixed = filtered.some((t) => t.role !== "user")
  const lines = filtered.filter((t) => t.text).map((t) => rolePrefix(t, mixed) + t.text)
  const items = lines.length ? [{ text: { text: lines.join("\n\n") } }] : []
  for (const t of filtered) for (const image of t.images || []) items.push(image)
  return items.length ? items : [{ text: { text: " " } }]
}

/** Rebuild a fresh-thread replay from the original turns, including on a compact retry. */
export function buildHistoryInput(parsed, observedContextWindow, compact = false, turns = parsed.filteredTurns) {
  const { window, fixedTokens, maxTokens } = historyWindow(parsed, observedContextWindow)
  const normal = formatConversationToInput(turns, { maxTokens })
  if (!compact) return normal
  // Image payloads are multimodal attachments. Their wire-size limit is enforced by AddUserMessage.
  const normalTokens = estimateTokens(JSON.stringify({ values: normal.filter((item) => item.text) }))
  const windowTarget = Math.floor(window * COMPACT_FRACTION) - fixedTokens
  // With a small observed window, fixed instructions alone may exceed 68% of the window.
  // In that case reduce the replayable text itself by the same fraction.
  const target = windowTarget > Math.ceil(INPUT_ENVELOPE / 100)
    ? Math.min(maxTokens, windowTarget) : maxTokens
  const compactTokens = normalTokens >= 128 ? Math.min(target, Math.floor(normalTokens * COMPACT_FRACTION)) : target
  return normalTokens <= compactTokens ? normal : formatConversationToInput(turns, { maxTokens: compactTokens })
}
