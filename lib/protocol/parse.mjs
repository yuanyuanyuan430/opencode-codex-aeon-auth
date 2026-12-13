// Request parsing: OpenAI Responses, Chat Completions and Anthropic Messages into one request shape.
import {
  IMAGE_MODEL_ALIASES,
  MAX_TOOL_OUTPUT_CHARS,
  clampEffortForModel,
  getMaxModelContextWindow,
  mapThinkingBudgetToEffort,
  normalizeEffort,
  normalizeModelContextWindow,
  normalizeServiceTier,
  resolveUpstreamModel,
  stripProviderPrefix,
} from "../constants.mjs"
import { truncateTextHeadTail } from "../aeon/tool-calls.mjs"
import { buildHistoryInput, computeConfigFingerprint, computeTurnChainInfo, extractTextAndImages, extractToolOutputText, splitInstructions } from "./conversation.mjs"
import { resolveOutputSchemaConfig } from "./schema.mjs"
import { normalizeDynamicTools } from "./tools.mjs"

function resolveRequestContextWindow(model, defaults = {}) {
  const fallback = normalizeModelContextWindow(defaults.defaultContextWindow ?? defaults.modelContextWindow, null)
  const explicit = defaults.headerContextWindow !== undefined && String(defaults.headerContextWindow ?? "").trim() !== ""
    ? defaults.headerContextWindow
    : undefined
  const resolved = explicit !== undefined ? normalizeModelContextWindow(explicit, fallback) : fallback
  return resolved ? Math.min(resolved, getMaxModelContextWindow(model)) : null
}

function resolveRequestEffort(model, rawBodyEffort, defaults = {}) {
  const fallback = normalizeEffort(defaults.defaultEffort, "medium")
  const headerEff =
    defaults.headerEffort !== undefined && String(defaults.headerEffort ?? "").trim() !== ""
      ? normalizeEffort(defaults.headerEffort, fallback)
      : fallback
  return clampEffortForModel(model, normalizeEffort(rawBodyEffort, headerEff), defaults.liveModels)
}

function resolveRequestServiceTier(body, defaults = {}) {
  const fallback = normalizeServiceTier(defaults.defaultServiceTier, null)
  const explicit = body?.service_tier !== undefined
    ? body.service_tier
    : body?.serviceTier !== undefined
      ? body.serviceTier
      : body?.speed !== undefined
        ? body.speed
        : defaults.headerServiceTier
  return normalizeServiceTier(explicit, fallback)
}

const TOOL_OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "shell_call_output",
])

const METADATA_ITEMS = new Set(["reasoning", "item_reference", "additional_tools"])
const isInstruction = (role) => role === "system" || role === "developer"

function topLevelInstructions(body) {
  return [body?.instructions, body?.system].map((part) => extractTextAndImages(part).text.trim()).filter(Boolean)
}

function appendTrailingNotes(results, notes) {
  const last = results.at(-1)
  if (!last || !notes.length) return
  const suffix = `\n\n${notes.join("\n")}`
  if (Array.isArray(last.content)) last.content = [...last.content, { type: "text", text: suffix }]
  else last.content = (typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "")) + suffix
}

// Scan just the suffix: real dialogue ends the batch, metadata costs no RPC.
function trailingToolResults(items, chat = false) {
  const results = []
  const notes = []
  let trailingNoteCount = 0
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (METADATA_ITEMS.has(item?.type)) continue
    const role = String(item?.role || "").toLowerCase()
    if (chat ? role === "tool" : TOOL_OUTPUT_ITEM_TYPES.has(item?.type)) {
      results.push({
        callId: String((chat ? item.tool_call_id : item.call_id) || ""),
        content: (chat ? item.content : item.output) ?? "",
        isError: false,
      })
      trailingNoteCount = notes.length
    } else if (isInstruction(role)) {
      const note = extractTextAndImages(item.content).text.trim()
      if (note) notes.push(note)
    } else break
  }
  // Instructions older than the first tool result already belong to history.
  notes.length = trailingNoteCount
  results.reverse()
  appendTrailingNotes(results, notes.reverse())
  return results
}

function callIdLabel(id) {
  return id ? ` (call_id=${id})` : ""
}

function extractAdditionalToolsFromInput(input) {
  const out = []
  if (!Array.isArray(input)) return out
  for (const item of input) {
    if (!item || typeof item !== "object") continue
    if (item.type !== "additional_tools") continue
    if (Array.isArray(item.tools)) {
      if (typeof item.name === "string" && item.name.trim()) {
        out.push({
          type: "namespace",
          name: item.name.trim(),
          description: item.description || "",
          tools: item.tools,
        })
      } else {
        for (const t of item.tools) {
          if (t && typeof t === "object") out.push(t)
        }
      }
      continue
    }
    if (Array.isArray(item.value)) {
      for (const t of item.value) {
        if (t && typeof t === "object") out.push(t)
      }
      continue
    }
    if (item.value && typeof item.value === "object") {
      if (Array.isArray(item.value.tools) && !item.value.name) {
        for (const t of item.value.tools) {
          if (t && typeof t === "object") out.push(t)
        }
      } else {
        out.push(item.value)
      }
      continue
    }
    if (item.namespace && typeof item.namespace === "object") {
      out.push({ type: "namespace", ...item.namespace })
      continue
    }
    if (item.tool && typeof item.tool === "object") {
      out.push(item.tool)
    }
  }
  return out
}

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  const effort = resolveRequestEffort(
    model,
    body?.reasoning?.effort || body?.reasoning_effort || body?.effort,
    defaults,
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true
  const previousResponseId = typeof body?.previous_response_id === "string" ? body.previous_response_id.trim() : ""

  const rawTools = [
    ...(Array.isArray(body?.tools) ? body.tools : []),
    ...extractAdditionalToolsFromInput(body?.input),
  ]
  const isVirtualImageModel = Boolean(IMAGE_MODEL_ALIASES[model.toLowerCase()])
  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(rawTools, body?.tool_choice, { allowBuiltinImageGen: isVirtualImageModel })
  // History names must match the renamed dynamic tools, or the model will
  // replay a reserved name and hit the backend's built-in tool again.
  const aliasNamespace = (namespace) => toolAliasMap.get(`ns::${namespace}`) || namespace
  const aliasName = (name, namespace = "") => {
    const target = String(name || "")
    const ns = String(namespace || "")
    return (ns && toolAliasMap.get(`${ns}::${target}`)) || toolAliasMap.get(target) || target
  }
  const aliasQualified = (name, namespace) => {
    const ns = String(namespace || "")
    const target = aliasName(name, ns)
    if (!ns) return target
    const wireNs = aliasNamespace(ns)
    return wireNs === ns && target === String(name || "") ? target : `${wireNs}.${target}`
  }
  const sysParts = topLevelInstructions(body)
  const devParts = []
  const turns = []
  const input = body?.input
  const toolResults = Array.isArray(input) ? trailingToolResults(input) : []
  if (typeof input === "string") {
    turns.push({ role: "user", text: input, images: [] })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue
      if (typeof item === "string") {
        turns.push({ role: "user", text: item, images: [] })
        continue
      }
      if (item.type === "function_call") {
        turns.push({ role: "assistant", text: `[Function Call ${aliasQualified(item.name, item.namespace)}${callIdLabel(item.call_id)}]: ${item.arguments || "{}"}`, images: [] })
        continue
      }
      if (item.type === "function_call_output") {
        turns.push({ role: "tool", text: `[Function Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] })
        continue
      }
      if (item.type === "custom_tool_call") {
        const input = typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "")
        turns.push({ role: "assistant", text: `[Custom Tool Call ${aliasQualified(item.name, item.namespace)}${callIdLabel(item.call_id)}]: ${extractToolOutputText(input)}`, images: [] })
        continue
      }
      if (item.type === "local_shell_call" || item.type === "shell_call") {
        const callName = item.type === "shell_call" ? "shell" : "local_shell"
        const action = item.action ? JSON.stringify(item.action) : JSON.stringify(item)
        turns.push({ role: "assistant", text: `[Tool Call ${aliasQualified(callName, item.namespace)}]: ${extractToolOutputText(action)}`, images: [] })
        continue
      }
      if (TOOL_OUTPUT_ITEM_TYPES.has(item.type)) {
        turns.push({ role: "tool", text: `[Custom Tool Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] })
        continue
      }
      if (item.type === "additional_tools") {
        continue
      }
      if (item.type === "image_generation_call") {
        // Do not replay megabytes of base64 on later turns; keep a lightweight marker.
        turns.push({ role: "assistant", text: `[Generated image${item.id ? ` ${item.id}` : ""}]`, images: [] })
        continue
      }
      if (item.type === "reasoning" || item.type === "item_reference") {
        continue
      }
      if (item.type === "input_text" && typeof item.text === "string") {
        turns.push({ role: "user", text: item.text, images: [] })
        continue
      }
      if (!item.role && item.type && item.type !== "message") {
        continue
      }
      const role = String(item.role || "user").toLowerCase()
      const { text, images } = extractTextAndImages(item.content, aliasName)
      if (!turns.length && role === "system") {
        if (text.trim()) sysParts.push(text.trim())
      } else if (!turns.length && role === "developer") {
        if (text.trim()) devParts.push(text.trim())
      } else {
        turns.push({ role, text, images })
      }
    }

  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  const schemaConfig =
    body?.text?.format?.type === "json_schema"
      ? resolveOutputSchemaConfig(body.text.format, { protocol: "responses", paramPath: "text.format.schema" })
      : { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  const outputSchema = schemaConfig.outputSchema

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    skipPrefix: Boolean(previousResponseId) || toolResults.length > 0,
  })

  return {
    protocol: "responses",
    model,
    upstreamModel,
    effort,
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId,
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    get inputItems() { return buildHistoryInput(this) },
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    completedThreadHash: chainInfo.completedThreadHash,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    nonStrictSchemaDirective: schemaConfig.nonStrictSchemaDirective,
    outputSchemaError: schemaConfig.outputSchemaError,
    outputSchemaMeta: schemaConfig.schemaMeta,
    reasoningSummary:
      body?.reasoning?.summary === "none" ? false : (defaults.reasoningSummary ?? true),
    includeUsage: true,
  }
}

export function parseChatRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  const effort = resolveRequestEffort(
    model,
    body?.reasoning_effort || body?.reasoning?.effort || body?.effort,
    defaults,
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true
  const includeUsage = body?.stream_options?.include_usage !== false

  const wantsImage =
    Boolean(IMAGE_MODEL_ALIASES[model.toLowerCase()]) ||
    (Array.isArray(body?.modalities) && body.modalities.some((m) => String(m).toLowerCase().includes("image")))
  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(body?.tools, body?.tool_choice, { allowBuiltinImageGen: wantsImage })
  const aliasName = (name) => toolAliasMap.get(String(name || "")) || name
  const sysParts = topLevelInstructions(body)
  const devParts = []
  const turns = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const toolResults = trailingToolResults(messages, true)
  for (const msg of messages) {
    if (!msg || METADATA_ITEMS.has(msg.type)) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content, aliasName)
    if (!turns.length && role === "system") {
      if (text.trim()) sysParts.push(text.trim())
    } else if (!turns.length && role === "developer") {
      if (text.trim()) devParts.push(text.trim())
    } else if (role === "tool") {
      turns.push({
        role: "tool",
        text: `[Tool ${aliasName(msg.name || msg.tool_call_id || "")}${msg.name ? callIdLabel(msg.tool_call_id) : ""}]: ${truncateTextHeadTail(text, MAX_TOOL_OUTPUT_CHARS)}`,
        images,
      })
    } else {
      let combined = text
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const calls = msg.tool_calls.map((c) => `[Tool Call ${aliasName(c.function?.name)}${callIdLabel(c.id)}]: ${c.function?.arguments || "{}"}`).join("\n")
        combined = combined ? `${combined}\n${calls}` : calls
      }
      turns.push({ role, text: combined, images })
    }
  }

  let { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  // Magpie's /v1/images/generations pipeline turns an image request into a
  // Chat Completions call with `modalities: ["image", ...]` and the raw prompt
  // as the latest user message. The backend draws natively, but only when it
  // is actually told to; a bare prompt would come back as prose.
  if (wantsImage) {
    const imageInstructions =
      "This request must produce an image. Call the platform's built-in image generation tool now, " +
      "using the user's prompt verbatim — do not rewrite, expand, translate, or embellish it. " +
      "Do not answer with a description, do not use exec or the code interpreter, and do not write code that calls an image tool."
    baseInstructions = baseInstructions ? `${baseInstructions}\n\n${imageInstructions}` : imageInstructions
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "user" && String(turns[i].text || "").trim()) {
        turns[i] = { ...turns[i], text: `Generate an image: ${turns[i].text}` }
        break
      }
    }
  }

  const schemaConfig =
    body?.response_format?.type === "json_schema"
      ? resolveOutputSchemaConfig(body.response_format.json_schema, { protocol: "chat", paramPath: "response_format.json_schema.schema" })
      : { outputSchema: undefined, nonStrictSchemaDirective: null, outputSchemaError: null, schemaMeta: null }
  const outputSchema = schemaConfig.outputSchema

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    skipPrefix: toolResults.length > 0,
  })

  return {
    protocol: "chat",
    model,
    upstreamModel,
    effort,
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    get inputItems() { return buildHistoryInput(this) },
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    completedThreadHash: chainInfo.completedThreadHash,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    nonStrictSchemaDirective: schemaConfig.nonStrictSchemaDirective,
    outputSchemaError: schemaConfig.outputSchemaError,
    outputSchemaMeta: schemaConfig.schemaMeta,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage,
  }
}

export function parseAnthropicRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  const explicitEffort =
    body?.output_config?.effort || body?.reasoning?.effort || body?.reasoning_effort || body?.effort
  let effort = resolveRequestEffort(model, explicitEffort, defaults)
  if (!explicitEffort) {
    if (body?.thinking?.type === "disabled") {
      effort = "low"
    } else if (body?.thinking?.type === "enabled") {
      const budgetEffort = Number(body?.thinking?.budget_tokens || 0) > 0
        ? mapThinkingBudgetToEffort(body.thinking.budget_tokens)
        : "high"
      if (effort === "low" || effort === "medium" || Number(body?.thinking?.budget_tokens || 0) > 0) {
        effort = clampEffortForModel(model, budgetEffort, defaults.liveModels)
      }
    } else if (body?.thinking?.type === "adaptive" && (effort === "low" || effort === "medium")) {
      effort = "high"
    }
  }
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const modelContextWindow = resolveRequestContextWindow(model, defaults)
  const stream = body?.stream === true

  const isVirtualImageModel = Boolean(IMAGE_MODEL_ALIASES[model.toLowerCase()])
  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(body?.tools, body?.tool_choice, { allowBuiltinImageGen: isVirtualImageModel })
  const aliasName = (name) => toolAliasMap.get(String(name || "")) || name
  const sysParts = []
  if (typeof body?.system === "string" && body.system.trim()) {
    sysParts.push(body.system.trim())
  } else if (Array.isArray(body?.system)) {
    const sys = extractTextAndImages(body.system).text.trim()
    if (sys) sysParts.push(sys)
  }

  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content, aliasName)
    const toolResult = role === "user" && Array.isArray(msg.content) && msg.content.every((part) => part?.type === "tool_result")
    turns.push({ role, text, images, toolResult })
  }

  // Extract tool_result blocks from the final user message for live RespondServerRequest continuation.
  const lastMsg = messages[messages.length - 1]
  if (lastMsg && String(lastMsg.role || "").toLowerCase() === "user" && Array.isArray(lastMsg.content)) {
    const trailingNotes = []
    const trailingImages = []
    for (const block of lastMsg.content) {
      if (block?.type === "tool_result") {
        toolResults.push({
          callId: String(block.tool_use_id || ""),
          content: block.content ?? "",
          isError: block.is_error === true,
        })
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        trailingNotes.push(block.text.trim())
      } else if (block?.type === "image" && block.source?.type === "base64" && block.source?.data) {
        const mt = block.source.media_type || "image/png"
        trailingImages.push({ type: "input_image", image_url: `data:${mt};base64,${block.source.data}` })
      } else if (block?.type === "image_url" || block?.type === "input_image") {
        const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url
        if (url) trailingImages.push({ type: "input_image", image_url: url })
      }
    }
    if (toolResults.length > 0 && trailingImages.length > 0) {
      const lastRes = toolResults[toolResults.length - 1]
      const extraParts = []
      if (trailingNotes.length > 0) extraParts.push({ type: "text", text: `\n\n${trailingNotes.join("\n")}` })
      for (const img of trailingImages) extraParts.push(img)
      if (Array.isArray(lastRes.content)) lastRes.content = [...lastRes.content, ...extraParts]
      else {
        const baseText = typeof lastRes.content === "string" ? lastRes.content : JSON.stringify(lastRes.content ?? "")
        lastRes.content = [{ type: "text", text: baseText }, ...extraParts]
      }
    } else {
      appendTrailingNotes(toolResults, trailingNotes)
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    [],
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    modelContextWindow,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    skipPrefix: toolResults.length > 0,
  })

  return {
    protocol: "anthropic",
    model,
    upstreamModel,
    effort,
    serviceTier,
    modelContextWindow,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    get inputItems() { return buildHistoryInput(this) },
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    completedThreadHash: chainInfo.completedThreadHash,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema: undefined,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage: true,
  }
}
