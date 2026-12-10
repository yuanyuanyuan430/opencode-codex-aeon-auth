import test from "node:test"
import assert from "node:assert/strict"
import { normalizeToolOutputItems, truncateTextHeadTail } from "../lib/aeon-client.mjs"
import { normalizeDynamicTools,
  parseResponsesRequest, parseChatRequest, parseAnthropicRequest, resolveClientToolCall, extractToolOutputText, computeHistoryCharBudget, formatConversationToInput } from "../lib/translator.mjs"

test("Responses, Chat, and Anthropic parsers map model, effort, service_tier, instructions, and input", () => {
  const r = parseResponsesRequest(
    {
      model: "codex-aeon/gpt-6.2-astra",
      instructions: "Be brief",
      reasoning: { effort: "ultra" },
      service_tier: "priority",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    },
    { defaultServiceTier: null },
  )
  assert.equal(r.model, "gpt-6.2-astra")
  assert.equal(r.effort, "ultra")
  assert.equal(r.serviceTier, "fast")
  assert.equal(r.baseInstructions, "Be brief")
  assert.equal(r.stream, true)
  assert.deepEqual(r.inputItems, [{ text: { text: "hi" } }])

  // Explicit service_tier: "default" overrides plugin default "fast"
  const rOptOut = parseResponsesRequest(
    { model: "gpt-6.2-sol", service_tier: "default", input: "hi" },
    { defaultServiceTier: "fast" },
  )
  assert.equal(rOptOut.serviceTier, null)

  // Missing service_tier inherits defaultServiceTier or headerServiceTier
  const c = parseChatRequest(
    {
      model: "gpt-6.2-sol",
      reasoning_effort: "max",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
      ],
    },
    { defaultServiceTier: "fast" },
  )
  assert.equal(c.effort, "max")
  assert.equal(c.serviceTier, "fast")
  assert.equal(c.baseInstructions, "sys")

  const a = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      system: "anthro sys",
      output_config: { effort: "ultra" },
      messages: [{ role: "user", content: "ping" }],
    },
    { headerServiceTier: "fast" },
  )
  assert.equal(a.effort, "ultra")
  assert.equal(a.serviceTier, "fast")
  assert.equal(a.baseInstructions, "anthro sys")
})

test("Chat request with image modalities tells upstream to draw and keeps the prompt", () => {
  const c = parseChatRequest({
    model: "gpt-image-2",
    messages: [{ role: "user", content: [{ type: "text", text: "a tiny blue square" }] }],
    modalities: ["image", "text"],
    stream: false,
  })
  assert.equal(c.upstreamModel, "gpt-6.2-astra")
  assert.match(c.baseInstructions, /built-in image generation tool/)
  const rendered = JSON.stringify(c.inputItems)
  assert.match(rendered, /Generate an image: a tiny blue square/)

  // A plain chat request is not turned into an image request.
  const textOnly = parseChatRequest({
    model: "gpt-6.2-astra",
    messages: [{ role: "user", content: "hello" }],
  })
  assert.doesNotMatch(textOnly.baseInstructions || "", /built-in image generation tool/)
  assert.doesNotMatch(JSON.stringify(textOnly.inputItems), /Generate an image:/)
})

test("parseResponsesRequest preserves multi-item input with previous_response_id and ignores reasoning items", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    previous_response_id: "resp_prev",
    input: [
      { type: "reasoning", id: "rs_1", content: [{ type: "output_text", text: "internal" }] },
      { type: "function_call_output", call_id: "c1", output: "out1" },
      { type: "function_call_output", call_id: "c2", output: "out2" },
    ],
  })
  assert.equal(parsed.toolResults.length, 2)
  assert.match(parsed.inputItems[0].text.text, /out1/)
  assert.match(parsed.inputItems[0].text.text, /out2/)
  assert.ok(!parsed.inputItems[0].text.text.includes("internal"))
})

test("normalizeDynamicTools preserves namespace groups and aliases reserved tool/namespace names", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "function",
        name: "exec_command",
        description: "run",
        parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      },
      {
        name: "collaboration",
        description: "Tools for spawning and managing sub-agents.",
        tools: [
          { type: "function", name: "spawn_agent", parameters: { type: "object", properties: {} } },
          { type: "function", name: "wait_agent", parameters: { type: "object", properties: {} } },
        ],
      },
      {
        type: "custom",
        name: "exec",
        description: "Run JavaScript code to orchestrate tool calls",
        format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
      },
    ],
  })

  const topNames = parsed.dynamicTools.filter((t) => t.function).map((t) => t.function.name)
  // exec_command / exec are the cloud backend's built-in names, so they are
  // registered under a client_ alias and restored on the way out.
  assert.deepEqual(topNames, ["client_exec_command", "client_exec"])
  const group = parsed.dynamicTools.find((t) => t.namespace)
  assert.equal(group.namespace.name, "client_collaboration")
  assert.deepEqual(group.namespace.tools.values.map((t) => t.function.name), ["spawn_agent", "wait_agent"])

  const exec = parsed.dynamicTools.find((t) => t.function?.name === "client_exec")
  assert.equal(exec.function.inputSchema.properties.input.type, "string")
  assert.deepEqual(exec.function.inputSchema.required, ["input"])
  assert.match(exec.function.description, /raw tool input/)
  assert.equal(parsed.customToolNames.has("client_exec"), true)
  assert.equal(parsed.toolNameMap.get("client_exec"), "exec")
  assert.equal(parsed.toolNameMap.get("client_exec_command"), "exec_command")
  assert.equal(parsed.toolAliasMap.get("exec"), "client_exec")
  assert.equal(parsed.toolAliasMap.get("exec_command"), "client_exec_command")
  assert.equal(parsed.toolAliasMap.get("ns::collaboration"), "client_collaboration")
  assert.equal(parsed.toolMetaMap.get("client_collaboration::spawn_agent").originalNamespace, "collaboration")
  const instructions = [parsed.baseInstructions, parsed.developerInstructions].filter(Boolean).join("\n")
  assert.match(instructions, /client_exec_command/)
  assert.match(instructions, /NO execution environment/)

  // Nested freeform tools inside a group are preserved as namespaced custom tools too.
  const nested = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "namespace",
        name: "functions",
        tools: [{ type: "custom", name: "exec", description: "js" }],
      },
    ],
  })
  const nestedGroup = nested.dynamicTools.find((t) => t.namespace)
  assert.equal(nestedGroup.namespace.name, "client_functions")
  assert.deepEqual(nestedGroup.namespace.tools.values.map((t) => t.function.name), ["exec"])
  assert.equal(nested.customToolNames.has("exec"), true)
  assert.equal(nested.toolMetaMap.get("client_functions::exec").kind, "custom")
})

test("resolveClientToolCall restores names, namespaces, and freeform payloads", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "namespace",
        name: "collaboration",
        tools: [{ type: "function", name: "spawn_agent", parameters: { type: "object", properties: {} } }],
      },
      { type: "custom", name: "exec", format: { type: "text" } },
    ],
  })

  const fn = resolveClientToolCall(
    { name: "spawn_agent", namespace: "client_collaboration", argumentsObj: { task: "x" }, argumentsJson: '{"task":"x"}' },
    parsed.toolMetaMap,
  )
  assert.equal(fn.name, "spawn_agent")
  assert.equal(fn.namespace, "collaboration")
  assert.equal(fn.kind, "function")

  const custom = resolveClientToolCall(
    { name: "client_exec", namespace: "", argumentsObj: { input: "console.log(1)" }, argumentsJson: '{"input":"console.log(1)"}' },
    parsed.toolMetaMap,
  )
  assert.equal(custom.name, "exec")
  assert.equal(custom.kind, "custom")
  assert.equal(custom.customInput, "console.log(1)")

  // Without metadata, only reserved names are unaliased.
  assert.equal(resolveClientToolCall({ name: "client_shell" }, null).name, "shell")
  assert.equal(resolveClientToolCall({ name: "client_my_custom" }, null).name, "client_my_custom")
})

test("tool outputs are capped head+tail and inline data URIs are stripped", () => {
  const big = "A".repeat(2000)
  const out = extractToolOutputText(big, 500)
  assert.equal(out.length, 500)
  assert.match(out, /truncated \d+ chars of 2000 total/)

  const withImage = `before data:image/png;base64,${"A".repeat(600)} after`
  assert.equal(extractToolOutputText(withImage).includes("data:image"), false)

  const parts = extractToolOutputText([{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "x" } }])
  assert.match(parts, /hello/)
  assert.match(parts, /\[image omitted\]/)

  const items = normalizeToolOutputItems("B".repeat(1000), { maxChars: 200 })
  assert.match(items[0].inputText.text, /truncated/)
  assert.equal(truncateTextHeadTail("short", 100), "short")
})

test("history stays within the model budget and oversized tool results are truncated", () => {
  const turns = []
  for (let i = 0; i < 30; i++) {
    turns.push({ role: i % 2 ? "assistant" : "user", text: `turn ${i} ${"x".repeat(1000)}`, images: [] })
  }
  const items = formatConversationToInput(turns, { maxChars: 12000 })
  const text = items[0].text.text
  assert.ok(text.length < 14000, `history should be trimmed, got ${text.length}`)
  assert.match(text, /Earlier conversation history omitted/)
  assert.match(text, /turn 29 /)

  const parsed = parseResponsesRequest({
    model: "gpt-6.2-sol",
    input: [{ type: "function_call_output", call_id: "c1", output: "Z".repeat(200000) }],
  })
  const serialized = parsed.inputItems[0].text.text
  assert.ok(serialized.length < 100000)
  assert.match(serialized, /truncated/)
})

test("computeHistoryCharBudget scales with the model context window", () => {
  const base = { baseInstructions: "", developerInstructions: "", dynamicTools: [] }
  const astra = computeHistoryCharBudget({ model: "gpt-6.2-astra", ...base })
  const sol = computeHistoryCharBudget({ model: "gpt-6.2-sol", ...base })
  assert.ok(astra > 0)
  assert.ok(sol > astra)
})

test("parseResponsesRequest extracts additional_tools -> namespace -> custom from input", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex instructions",
    input: [
      {
        type: "additional_tools",
        tools: [
          {
            type: "namespace",
            name: "codex_host",
            description: "Local host tools",
            tools: [{ type: "custom", name: "exec", description: "Execute command" }],
          },
          { type: "local_shell" },
        ],
      },
      { role: "user", content: [{ type: "input_text", text: "Read 源码位置.txt" }] },
    ],
  })

  assert.equal(parsed.dynamicTools.length, 2)
  const nsGroup = parsed.dynamicTools.find((t) => t.namespace)
  assert.equal(nsGroup.namespace.name, "codex_host")
  assert.equal(nsGroup.namespace.tools.values[0].function.name, "exec")
  assert.equal(nsGroup.namespace.tools.values[0].function.inputSchema.properties.input.type, "string")
  assert.equal(parsed.customToolNames.has("exec"), true)

  const shellFn = parsed.dynamicTools.find((t) => t.function)
  assert.equal(shellFn.function.name, "client_local_shell")

  const instructions = [parsed.baseInstructions, parsed.developerInstructions].filter(Boolean).join("\n")
  assert.match(instructions, /codex_host\.exec/)
  assert.match(nsGroup.namespace.tools.values[0].function.description, /NOT top-level exec/)

  const resolved = resolveClientToolCall(
    { name: "exec", namespace: "codex_host", argumentsObj: { input: "cat 源码位置.txt" }, argumentsJson: '{"input":"cat 源码位置.txt"}' },
    parsed.toolMetaMap,
  )
  assert.equal(resolved.name, "exec")
  assert.equal(resolved.namespace, "codex_host")
  assert.equal(resolved.kind, "custom")
  assert.equal(resolved.customInput, "cat 源码位置.txt")
})

for (const protocol of ["responses", "chat"]) {
  test(`${protocol} keeps only static instructions in the fingerprint and preserves ordered notes and call IDs`, () => {
    const chat = protocol === "chat"
    const parse = (messages) => (chat ? parseChatRequest : parseResponsesRequest)({
      instructions: "top", system: [{ type: "text", text: "global" }], [chat ? "messages" : "input"]: messages,
    })
    const prefix = [
      { role: "system", content: "static system" }, { role: "developer", content: "static dev" },
      { role: "user", content: "start" },
    ]
    const calls = chat ? [{ role: "assistant", tool_calls: [
      { id: "a", function: { name: "first", arguments: "{}" } },
      { id: "b", function: { name: "second", arguments: "{}" } },
    ] }] : [
      { type: "function_call", call_id: "a", name: "first", arguments: "{}" },
      { type: "custom_tool_call", call_id: "b", name: "second", input: "value" },
    ]
    const output = (id, value) => chat
      ? { role: "tool", tool_call_id: id, content: value }
      : { type: "function_call_output", call_id: id, output: value }
    const blocks = [{ type: "input_image", image_url: "https://example.invalid/image" }]
    const messages = [...prefix, ...calls, output("a", "first result"),
      { role: "developer", content: "note A" }, { type: "reasoning" }, output("b", blocks),
      { type: "item_reference" }, { role: "system", content: [{ type: "input_text", text: "note B" }] },
      { type: "additional_tools" }]
    const parsed = parse(messages)
    assert.equal(parsed.configFingerprint, parse(prefix).configFingerprint)
    assert.notEqual(parsed.configFingerprint, parse(prefix.slice(1)).configFingerprint)
    assert.equal(parsed.baseInstructions, "top\n\nglobal\n\nstatic system")
    assert.equal(parsed.developerInstructions, "static dev")
    assert.deepEqual(parsed.toolResults, [
      { callId: "a", content: "first result", isError: false },
      { callId: "b", content: [...blocks, { type: "text", text: "\n\nnote A\nnote B" }], isError: false },
    ])
    assert.equal(blocks.length, 1)
    assert.match(parsed.inputItems[0].text.text, /call_id=a[\s\S]*call_id=b[\s\S]*Developer:\nnote A[\s\S]*System:\nnote B/)
    assert.deepEqual(parse([...messages, { role: "user", content: "new question" }]).toolResults, [])
    const history = [...prefix, { role: "assistant", content: "done" }]
    const notes = [{ role: "developer", content: "tick" }, { role: "system", content: "context" }]
    const next = parse([...history, ...notes, { role: "user", content: "next" }])
    assert.equal(next.conversationPrefixHash, parse([...history, ...notes]).conversationPrefixHash)
    assert.ok(next.conversationPrefixHash)
    assert.equal(next.latestInputItems[0].text.text, "Developer:\ntick\n\nSystem:\ncontext\n\nUser:\nnext")
  })
}

test("client tool lists suppress cloud built-in image_gen__imagegen unless explicitly requested", () => {
  // Ganhuo Desktop / deferred tool_search case
  const deferred = parseResponsesRequest({
    model: "gpt-6.2-sol",
    instructions: "Use available tools.",
    tools: [
      { type: "function", name: "tool_search", description: "Discover tools", parameters: { type: "object", properties: { query: { type: "string" } } } },
      { type: "function", name: "bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
    ],
    input: [{ role: "user", content: "Generate an image of a cat" }],
  })
  assert.match(deferred.developerInstructions || "", /CRITICAL CLIENT IMAGE TOOL BOUNDARY/)
  assert.match(deferred.developerInstructions || "", /ALWAYS call `tool_search` FIRST/)
  assert.match(deferred.developerInstructions || "", /NEVER call built-in `image_gen__imagegen`/)

  // Explicit client image generation tool case
  const clientImg = parseResponsesRequest({
    model: "gpt-6.2-sol",
    instructions: "Use tools.",
    tools: [
      { type: "function", name: "generate_image", description: "Draw image", parameters: { type: "object", properties: { prompt: { type: "string" } } } },
    ],
    input: [{ role: "user", content: "Draw a cat" }],
  })
  assert.match(clientImg.developerInstructions || "", /ALWAYS call the client's registered tool \(`generate_image`\)/)

  // Namespaced image_gen tool is aliased cleanly
  const nsImg = normalizeDynamicTools([
    { type: "namespace", name: "image_gen", tools: [{ type: "function", name: "imagegen", parameters: { type: "object", properties: {} } }] },
  ])
  assert.equal(nsImg.dynamicTools[0].namespace.name, "client_image_gen")
  assert.match(nsImg.toolRenameHint, /client_image_gen\.imagegen/)

  // Explicit OpenAI built-in { type: "image_generation" } keeps server-side image gen enabled
  const builtinAllowed = parseResponsesRequest({
    model: "gpt-6.2-sol",
    instructions: "Draw if asked.",
    tools: [
      { type: "image_generation" },
      { type: "function", name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
    ],
    input: [{ role: "user", content: "Draw a cat" }],
  })
  assert.doesNotMatch(builtinAllowed.developerInstructions || "", /CRITICAL CLIENT IMAGE TOOL BOUNDARY/)

  // Virtual image model gpt-image-2 keeps server-side image gen enabled
  const virtualImg = parseChatRequest({
    model: "gpt-image-2",
    modalities: ["image", "text"],
    tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } }],
    messages: [{ role: "user", content: "A cat" }],
  })
  assert.doesNotMatch(virtualImg.developerInstructions || "", /CRITICAL CLIENT IMAGE TOOL BOUNDARY/)
})
