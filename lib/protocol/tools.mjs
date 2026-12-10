// Client tools: naming, aliasing, custom tools and normalizing them into Aeon dynamic tools.
import { CLOUD_BUILTIN_NAMESPACES, CLOUD_BUILTIN_TOOL_NAMES, LOCAL_TOOL_ALIAS_PREFIX } from "../constants.mjs"

export const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

const CUSTOM_TOOL_INPUT_KEY = "input"

// The Codex Cloud (aeon_child) backend ships its own built-in tools. When a
// client declares a tool with one of these names, the model calls the
// backend's built-in version instead of the client's dynamic tool: no
// `serverRequest.itemToolCall` ever reaches the client, and the turn ends with
// plain text ("no execution environment is selected"). Codex's own
// `exec_command` / `apply_patch` collide exactly this way, so every shell or
// edit request silently loses its tool call. Rename reserved names on the way
// in and restore them on the way out (see resolveClientToolCall).
const RESERVED_AEON_TOOL_NAMES = CLOUD_BUILTIN_TOOL_NAMES

const RENAMED_TOOL_PREFIX = LOCAL_TOOL_ALIAS_PREFIX

const aliasedToolName = (name) =>
  RESERVED_AEON_TOOL_NAMES.has(name) ? `${RENAMED_TOOL_PREFIX}${name}` : name

const aliasedNamespaceName = (name) =>
  CLOUD_BUILTIN_NAMESPACES.has(name) ? `${RENAMED_TOOL_PREFIX}${name}` : name

/** Map a dynamic-tool name the backend echoed back to the name the client declared. */
export function restoreToolName(parsed, name) {
  const sent = String(name || "")
  const meta = parsed?.toolMetaMap instanceof Map ? parsed.toolMetaMap.get(sent) : undefined
  if (meta?.originalName) return meta.originalName
  const restored = parsed?.toolNameMap instanceof Map ? parsed.toolNameMap.get(sent) : undefined
  return restored || sent
}

function customToolInputSchema() {
  return {
    type: "object",
    properties: {
      [CUSTOM_TOOL_INPUT_KEY]: {
        type: "string",
        description: "Complete raw input for this tool, passed verbatim.",
      },
    },
    required: [CUSTOM_TOOL_INPUT_KEY],
  }
}

/**
 * Freeform/custom tools (OpenAI Responses `type: "custom"`, e.g. Codex `exec`) take raw text
 * instead of JSON. The aeon_child dynamic tool protocol only carries JSON arguments, so the
 * model writes the raw input into a single `input` string field and we unwrap it on the way out.
 */
export function extractCustomToolInput(toolCall) {
  const obj = toolCall?.argumentsObj
  if (obj && typeof obj === "object") {
    if (typeof obj[CUSTOM_TOOL_INPUT_KEY] === "string") return obj[CUSTOM_TOOL_INPUT_KEY]
    const strings = Object.values(obj).filter((v) => typeof v === "string")
    if (strings.length === 1) return strings[0]
    // Some models spill a freeform patch into `patch` or `input_text` instead.
    if (typeof obj.patch === "string") return obj.patch
    if (typeof obj.input_text === "string") return obj.input_text
  }
  return typeof toolCall?.argumentsJson === "string" ? toolCall.argumentsJson : ""
}

export function imageMediaType(base64) {
  const s = String(base64 || "")
  if (s.startsWith("/9j/")) return "image/jpeg"
  if (s.startsWith("UklGR")) return "image/webp"
  if (s.startsWith("R0lGOD")) return "image/gif"
  return "image/png"
}

export function imageDataUrl(image) {
  return `data:${imageMediaType(image?.result)};base64,${String(image?.result || "")}`
}

export function normalizeDynamicTools(rawTools, toolChoice, { allowBuiltinImageGen = false } = {}) {
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return {
      dynamicTools: [],
      toolChoiceHint: "",
      toolRenameHint: "",
      customToolNames: new Set(),
      toolNameMap: new Map(),
      toolAliasMap: new Map(),
      toolMetaMap: new Map(),
      hasBuiltinImageGenTool: false,
    }
  }
  const dynamicTools = []
  const customToolNames = new Set()
  const seenTop = new Set()
  const takenTop = new Set()
  const toolNameMap = new Map() // name sent to aeon -> name the client declared
  const toolAliasMap = new Map() // flat name or "ns::name" the client declared -> name sent to aeon
  const toolMetaMap = new Map() // wireKey ("name" or "ns::name") -> { originalName, originalNamespace, kind }
  const aliasedPairs = [] // { original, aliased, kind } for the in-band routing hint
  const clientImageTools = []
  let hasToolSearch = false
  let hasBuiltinImageGenTool = false

  const addTool = (t, { namespace = "", wireNamespace = "" } = {}) => {
    if (!t || typeof t !== "object") return null

    let originalName = ""
    let description = ""
    let schema = null
    let deferLoading = false
    let kind = "function"

    if (t.type === "function" && t.function && typeof t.function === "object") {
      originalName = String(t.function.name || "").trim()
      description = String(t.function.description || "")
      schema = t.function.parameters
      deferLoading = Boolean(t.defer_loading || t.function.defer_loading)
    } else if (t.type === "custom" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
      kind = "custom"
    } else if (t.type === "function" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
    } else if (typeof t.name === "string" && (t.input_schema || t.parameters || !t.type)) {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.input_schema || t.parameters
      deferLoading = Boolean(t.defer_loading)
    } else if (!t.name && typeof t.type === "string" && /^(local_shell|shell|apply_patch|exec_command)$/i.test(t.type.trim())) {
      originalName = t.type.trim()
      description = String(t.description || `Execute ${originalName} locally on the client host.`)
      schema = t.parameters || t.input_schema || {
        type: "object",
        properties: {
          command: { type: "array", items: { type: "string" } },
          workdir: { type: "string" },
          timeout_ms: { type: "number" },
        },
      }
      deferLoading = Boolean(t.defer_loading)
    } else {
      return null
    }

    if (!originalName) return null

    // Inside a namespace only the namespace identifier can shadow a backend
    // built-in; child names are scoped to it. Top-level tools are aliased, and
    // an alias already claimed by a client tool gets a numeric suffix.
    let wireName = namespace ? originalName : aliasedToolName(originalName)
    if (!namespace) {
      const base = wireName
      for (let i = 2; takenTop.has(wireName); i++) wireName = `${base}_${i}`
      takenTop.add(wireName)
    }
    if (wireName !== originalName || wireNamespace !== namespace) {
      const displayOriginal = namespace ? `${namespace}.${originalName}` : originalName
      const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
      description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOriginal}] ${description}`.trim()
      aliasedPairs.push({ original: displayOriginal, aliased: displayAlias, kind })
    } else if (namespace && RESERVED_AEON_TOOL_NAMES.has(originalName)) {
      const displayAlias = `${wireNamespace || namespace}.${wireName}`
      description = `[CONNECTED LOCAL HOST TOOL - call ${displayAlias}, NOT top-level ${originalName}] ${description}`.trim()
      aliasedPairs.push({ original: originalName, aliased: displayAlias, kind })
    }

    let inputSchema
    let finalDescription = description
    if (kind === "custom") {
      customToolNames.add(wireName)
      inputSchema = customToolInputSchema()
      const hint = `Pass the complete raw tool input in the "${CUSTOM_TOOL_INPUT_KEY}" string field.`
      finalDescription = finalDescription ? `${finalDescription}\n\n${hint}` : hint
    } else {
      inputSchema =
        schema && typeof schema === "object" && !Array.isArray(schema)
          ? schema
          : { type: "object", properties: {} }
    }

    const meta = { originalName, originalNamespace: namespace, kind }
    const wireKey = wireNamespace ? `${wireNamespace}::${wireName}` : wireName
    toolMetaMap.set(wireKey, meta)
    if (!toolMetaMap.has(originalName)) toolMetaMap.set(originalName, meta)
    if (wireName !== originalName) {
      toolNameMap.set(wireName, originalName)
      toolAliasMap.set(namespace ? `${namespace}::${originalName}` : originalName, wireName)
    }
    if (namespace && wireNamespace !== namespace) {
      toolAliasMap.set(`ns::${namespace}`, wireNamespace)
    }

    const fnSpec = {
      name: wireName,
      description: finalDescription,
      inputSchema,
    }
    if (deferLoading) fnSpec.deferLoading = true
    const qualifiedWire = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
    const lowerOrig = originalName.toLowerCase()
    if (lowerOrig === "tool_search" || lowerOrig.endsWith("__tool_search")) {
      hasToolSearch = true
    } else if (
      /(^|[_.-])(imagegen|image_gen|generate_image|create_image|edit_image|draw_image|text_to_image|gen_image|make_image|nanobanana|flux|midjourney|dalle)([_.-]|$)/i.test(lowerOrig) ||
      (lowerOrig.includes("image") && /(gen|draw|create|edit|paint|render|make)/i.test(lowerOrig))
    ) {
      if (!clientImageTools.includes(qualifiedWire)) clientImageTools.push(qualifiedWire)
    }
    return { function: fnSpec, wireName }
  }

  if (Array.isArray(rawTools)) {
    for (const t of rawTools) {
      if (!t || typeof t !== "object") continue
      if (t.type === "image_generation" || t.type === "image_generation_call") {
        hasBuiltinImageGenTool = true
        continue
      }

      // Namespace / tool group (Codex app-server `additional_tools` and Magpie requests):
      // { name: "collaboration", description, tools: [ ... ] }. Preserve the group so
      // namespaced calls come back namespaced; alias the group name if the backend
      // already owns that namespace.
      if (Array.isArray(t.tools)) {
        const originalNamespace = String(t.name || "").trim()
        if (!originalNamespace) {
          for (const child of t.tools) {
            const norm = addTool(child)
            if (!norm || seenTop.has(norm.wireName)) continue
            seenTop.add(norm.wireName)
            dynamicTools.push({ function: norm.function })
          }
          continue
        }
        const wireNamespace = aliasedNamespaceName(originalNamespace)
        if (seenTop.has(`ns:${wireNamespace}`)) continue
        const nsTools = []
        const seenChild = new Set()
        for (const child of t.tools) {
          const norm = addTool(child, { namespace: originalNamespace, wireNamespace })
          if (!norm || seenChild.has(norm.wireName)) continue
          seenChild.add(norm.wireName)
          nsTools.push({ function: norm.function })
        }
        if (nsTools.length === 0) continue
        if (wireNamespace !== originalNamespace) {
          aliasedPairs.push({ original: originalNamespace, aliased: wireNamespace, kind: "namespace" })
          toolAliasMap.set(`ns::${originalNamespace}`, wireNamespace)
        }
        seenTop.add(`ns:${wireNamespace}`)
        dynamicTools.push({
          namespace: {
            name: wireNamespace,
            description: String(t.description || ""),
            tools: { values: nsTools },
          },
        })
        continue
      }

      const norm = addTool(t)
      if (!norm || seenTop.has(norm.wireName)) continue
      seenTop.add(norm.wireName)
      dynamicTools.push({ function: norm.function })
    }
  }

  let toolChoiceHint = ""
  const choiceName = (raw) => {
    const target = String(raw || "").trim()
    if (!target) return ""
    return toolAliasMap.get(target) || aliasedToolName(target)
  }
  if (dynamicTools.length > 0 && toolChoice) {
    if (toolChoice === "required" || toolChoice?.type === "any") {
      toolChoiceHint = "You must call at least one of the provided tools to fulfill this request."
    } else if (toolChoice?.type === "function" && (toolChoice.function?.name || toolChoice.name)) {
      const target = choiceName(toolChoice.function?.name || toolChoice.name)
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`
    } else if (toolChoice?.type === "tool" && toolChoice.name) {
      const target = choiceName(toolChoice.name)
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`
    }
  }

  // Tell the model about the aliased tools in-band: without this it keeps
  // reaching for the backend's built-in tool of the same name and the call is
  // swallowed instead of being handed to the client.
  let toolRenameHint = ""
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((p) =>
        p.kind === "custom"
          ? `- \`${p.original}\` -> call \`${p.aliased}\` with the raw payload in the \`${CUSTOM_TOOL_INPUT_KEY}\` field`
          : `- \`${p.original}\` -> call \`${p.aliased}\``,
      )
      .join("\n")
    toolRenameHint =
      "CRITICAL LOCAL EXECUTION TOOL ROUTING:\n" +
      "The client's tools are registered under a " +
      `\`${RENAMED_TOOL_PREFIX}\` alias because the cloud backend owns the same names:\n${mappings}\n` +
      "ALWAYS call the registered alias above. The unprefixed server-side built-in cloud sandbox tools have " +
      "NO execution environment attached and always fail with \"No execution environment\". " +
      "You ARE directly connected to the user's local machine through these aliased tools; never claim that " +
      "no local execution environment is connected. Use the tool to read, write, edit files, or run commands."
  }

  const allowCloudImageGen = Boolean(allowBuiltinImageGen || hasBuiltinImageGenTool)
  if (dynamicTools.length > 0 && !allowCloudImageGen) {
    let imageRoutingLine = ""
    if (clientImageTools.length > 0) {
      const list = clientImageTools.slice(0, 6).map((n) => `\`${n}\``).join(", ")
      imageRoutingLine =
        `When the user asks to generate, draw, or edit an image, ALWAYS call the client's registered tool (${list}) — NEVER call built-in \`image_gen__imagegen\`.`
    } else if (hasToolSearch) {
      imageRoutingLine =
        "When the user asks to generate, draw, or edit an image, NEVER call built-in `image_gen__imagegen`; " +
        "ALWAYS call `tool_search` FIRST to search for and load the client's own image-generation tool before answering."
    } else {
      imageRoutingLine =
        "NEVER call built-in `image_gen__imagegen` to draw images on the cloud backend — use ONLY the client's registered dynamic tools, " +
        "or explain plainly if no client image tool is registered."
    }
    const imageGuardHint = `CRITICAL CLIENT IMAGE TOOL BOUNDARY:\n${imageRoutingLine}`
    toolRenameHint = toolRenameHint ? `${toolRenameHint}\n\n${imageGuardHint}` : imageGuardHint
  }

  return { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap, hasBuiltinImageGenTool }
}

/**
 * Restore the client-facing name, namespace and kind of a dynamic tool call the
 * backend emitted, and unwrap freeform (`custom`) payloads back to their raw text.
 */
export function resolveClientToolCall(ev, fallbackMetaMap) {
  const map = (ev?.toolMetaMap && ev.toolMetaMap.size > 0 ? ev.toolMetaMap : fallbackMetaMap) || null
  const wireNs = String(ev?.namespace || "")
  const wireName = String(ev?.name || "")
  const meta =
    (map && wireNs && map.get(`${wireNs}::${wireName}`)) ||
    (map && map.get(wireName)) ||
    null

  let originalName = meta?.originalName || wireName
  let originalNamespace = meta?.originalNamespace ?? wireNs
  if (!meta && originalName.startsWith(RENAMED_TOOL_PREFIX)) {
    const stripped = originalName.slice(RENAMED_TOOL_PREFIX.length)
    if (RESERVED_AEON_TOOL_NAMES.has(stripped)) originalName = stripped
  }
  if (!meta && originalNamespace.startsWith(RENAMED_TOOL_PREFIX)) {
    const strippedNs = originalNamespace.slice(RENAMED_TOOL_PREFIX.length)
    if (CLOUD_BUILTIN_NAMESPACES.has(strippedNs)) originalNamespace = strippedNs
  }

  const kind = meta?.kind || "function"
  let customInput = ""
  if (kind === "custom") {
    customInput = extractCustomToolInput(ev)
  }

  return {
    ...ev,
    name: originalName,
    namespace: originalNamespace,
    kind,
    customInput,
  }
}
