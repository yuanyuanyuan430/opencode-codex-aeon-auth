import test from "node:test"
import assert from "node:assert/strict"
import { AEON_CLOUD_BASELINE_TOKENS } from "../lib/constants.mjs"
import { buildHistoryInput, computeHistoryCharBudget, estimateTokens, formatConversationToInput } from "../lib/protocol/conversation.mjs"
import { parseAnthropicRequest, parseChatRequest, parseResponsesRequest } from "../lib/protocol/parse.mjs"

const wireTokens = (items) => estimateTokens(JSON.stringify({ values: items }))
const turn = (role, text) => ({ role, text, images: [] })

test("token estimates count non-ASCII code points and round once per string", () => {
  assert.equal(estimateTokens(""), 0)
  assert.equal(estimateTokens("x".repeat(100)), 28)
  assert.equal(estimateTokens("漢é한😀"), 5)
  assert.equal(estimateTokens("😀x".repeat(100)), 153)
})

test("history budgets include role labels, separators, JSON escapes and the input envelope", () => {
  const turns = Array.from({ length: 80 }, (_, i) => turn(i % 2 ? "developer" : "user", `第${i}轮😀\\\"\t\n\u0001`))
  const full = formatConversationToInput(turns)
  const exact = wireTokens(full)
  assert.deepEqual(formatConversationToInput(turns, { maxTokens: exact }), full)
  assert.ok(wireTokens(formatConversationToInput(turns, { maxTokens: exact - 1 })) <= exact - 1)
  const trimmed = formatConversationToInput(turns, { maxTokens: 250 })
  assert.ok(wireTokens(trimmed) <= 250)
  assert.match(trimmed[0].text.text, /第0轮[\s\S]*Earlier conversation history omitted[\s\S]*第79轮/)
  assert.ok(formatConversationToInput(turns, { maxChars: 200 })[0].text.text.length <= 200)
})

test("observations can lower the 475K and 272K windows and cannot raise them", () => {
  for (const [model, window] of [
    ["gpt-6.2-sol", 475000], ["gpt-6.1-sol", 475000], ["gpt-6.1-terra", 475000],
    ["gpt-6.2-astra", 258400], ["gpt-6-astra", 258400], ["gpt-6-sol", 258400], ["gpt-6-luna", 258400],
  ]) {
    const advertised = computeHistoryCharBudget({ model })
    assert.equal(advertised, computeHistoryCharBudget({ model: "gpt-6.2-sol", observedContextWindow: window }))
    assert.equal(computeHistoryCharBudget({ model, observedContextWindow: window }), advertised)
    assert.equal(computeHistoryCharBudget({ model, observedContextWindow: 2000000 }), advertised)
    assert.ok(computeHistoryCharBudget({ model, observedContextWindow: window - 10000 }) < advertised)
  }
})

test("all parsers budget a CJK replay by model while retaining the complete filtered turns", () => {
  const content = `首轮${"𠀀".repeat(200000)}结束`
  for (const [parse, key] of [[parseChatRequest, "messages"], [parseResponsesRequest, "input"], [parseAnthropicRequest, "messages"]]) {
    const body = { [key]: [{ role: "user", content }] }
    const astra = parse({ ...body, model: "gpt-6.2-astra" })
    const items = astra.inputItems
    assert.match(items[0].text.text, /^首轮[\s\S]*truncated[\s\S]*结束$/)
    assert.ok(items[0].text.text.isWellFormed())
    assert.ok(wireTokens(items) <= 258400 - AEON_CLOUD_BASELINE_TOKENS - 24000)
    assert.equal(astra.filteredTurns[0].text, content)
    for (const model of ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol"]) {
      assert.equal(parse({ ...body, model }).inputItems[0].text.text, content)
    }
  }
})

test("an observed window accounts for serialized instructions, tool definitions and output schema", () => {
  const options = {
    baseInstructions: '"说明\\n"'.repeat(120), developerInstructions: "审核".repeat(100),
    dynamicTools: [{ function: { name: "lookup", description: "文档".repeat(100) } }],
    outputSchema: { description: "结果".repeat(200) },
  }
  const fixed = AEON_CLOUD_BASELINE_TOKENS + estimateTokens(JSON.stringify({ ...options, dynamicTools: { values: options.dynamicTools } }))
  const window = 32000
  const parsed = { ...options, model: "gpt-6.2-astra", filteredTurns: [turn("user", "𠀀\n\"".repeat(40000))] }
  const normal = buildHistoryInput(parsed, window)
  const normalLimit = window - fixed - Math.floor(window * 0.1)
  assert.ok(wireTokens(normal) <= normalLimit && wireTokens(normal) >= normalLimit - 4)
  const compact = buildHistoryInput(parsed, window, true)
  assert.ok(wireTokens(compact) + fixed <= Math.floor(window * 0.68))
  assert.ok(wireTokens(compact) < wireTokens(normal))
  assert.ok(compact[0].text.text.isWellFormed())
})

test("compact replay shortens old tool output first even when ordinary history already fits", () => {
  const goal = { role: "user", content: "首轮目标" }
  const result = `工具开头${"资".repeat(5000)}旧工具中部${"料".repeat(5000)}工具结尾`
  const recent = [{ role: "assistant", content: "最近结论" }, { role: "user", content: "当前问题" }]
  const requests = [
    parseResponsesRequest({ input: [goal, { type: "function_call_output", call_id: "c", output: result }, ...recent] }),
    parseChatRequest({ messages: [goal, { role: "tool", tool_call_id: "c", content: result }, ...recent] }),
    parseAnthropicRequest({ messages: [goal, { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: result }] }, ...recent] }),
  ]
  for (const parsed of requests) {
    const normal = parsed.inputItems
    assert.match(normal[0].text.text, /旧工具中部/)
    assert.equal(parsed.latestInputItems[0].text.text, "当前问题")
    const compact = buildHistoryInput(parsed, undefined, true)
    assert.ok(wireTokens(compact) <= wireTokens(normal) * 0.68)
    assert.match(compact[0].text.text, /首轮目标[\s\S]*工具开头[\s\S]*truncated[\s\S]*工具结尾[\s\S]*最近结论[\s\S]*当前问题/)
    assert.doesNotMatch(compact[0].text.text, /旧工具中部/)
    assert.equal(parsed.filteredTurns[1].text.includes(result), true)
  }
})

test("a single under-budget long turn also compacts, preserving its head, tail and image", () => {
  const parsed = parseResponsesRequest({ input: [{ role: "user", content: [
    { type: "input_text", text: `START${"abc中文😀".repeat(2000)}END` },
    { type: "input_image", image_url: "https://example.invalid/reference.png" },
  ] }] })
  const compact = buildHistoryInput(parsed, undefined, true)
  assert.match(compact[0].text.text, /^START[\s\S]*truncated[\s\S]*END$/)
  assert.ok(compact[0].text.text.isWellFormed())
  assert.deepEqual(compact[1], parsed.inputItems[1])
  assert.ok(estimateTokens(compact[0].text.text) <= estimateTokens(parsed.inputItems[0].text.text) * 0.68)
})

test("exhausted fixed overhead cannot turn the legacy allowance into unlimited history", () => {
  const parsed = parseResponsesRequest({ instructions: "规".repeat(20000), input: "x".repeat(2000) })
  const maxChars = computeHistoryCharBudget({ model: parsed.model, baseInstructions: parsed.baseInstructions, observedContextWindow: 16000 })
  assert.ok(maxChars > 0)
  assert.ok(formatConversationToInput(parsed.filteredTurns, { maxChars })[0].text.text.length <= maxChars)
  assert.throws(() => buildHistoryInput(parsed, 16000), { code: "context_length_exceeded", httpStatus: 400 })
})

test("wire-cost caps preserve exact JSON escapes and never cut a surrogate pair", () => {
  const text = ('head\\\t\u0001漢𠀀"\n' + 'a'.repeat(249) + '😀').repeat(12) + 'tail\n'
  const turns = [turn("user", text)]
  const full = formatConversationToInput(turns)
  const exact = wireTokens(full)
  assert.deepEqual(formatConversationToInput(turns, { maxTokens: exact }), full)
  for (const maxTokens of [26, 43, 140, 521, exact - 1]) {
    const items = formatConversationToInput(turns, { maxTokens })
    assert.ok(wireTokens(items) <= maxTokens)
    assert.ok(items[0].text.text.isWellFormed())
    assert.match(items[0].text.text, /truncated/)
  }
  const lone = [turn("user", "\ud800".repeat(400) + "\udc00")]
  const items = formatConversationToInput(lone, { maxTokens: 106 })
  assert.ok(wireTokens(items) <= 106)
  assert.match(items[0].text.text, /truncated/)
})

test("conversation cache keys distinguish actual image identity, spacing and delimiter boundaries", () => {
  const opening = (url, text = "compare") => ({
    role: "user",
    content: [{ type: "input_text", text }, { type: "input_image", image_url: url }],
  })
  const initial = (item) => parseResponsesRequest({ input: [item] })
  const next = (item) => parseResponsesRequest({
    input: [item, { role: "assistant", content: "reply" }, { role: "user", content: "follow up" }],
  })
  const a = opening("https://example.invalid/a.png")
  const b = opening("https://example.invalid/b.png")
  const coldHash = initial(a).completedThreadHash("reply")
  assert.equal(coldHash, next(a).conversationPrefixHash)
  assert.notEqual(coldHash, next(b).conversationPrefixHash)
  assert.notEqual(coldHash, next(opening("https://example.invalid/a.png", "compare ")).conversationPrefixHash)
  assert.notEqual(initial(opening("x", "\ud800")).completedThreadHash("reply"),
    initial(opening("x", "\ud801")).completedThreadHash("reply"))
  const bundled = parseResponsesRequest({ input: "a:0\u001fuser:b" })
  const separate = parseResponsesRequest({ input: [{ role: "user", content: "a" }, { role: "user", content: "b" }] })
  assert.notEqual(bundled.completedThreadHash("reply"), separate.completedThreadHash("reply"))

  const incremental = parseResponsesRequest({
    input: [a, { role: "assistant", content: "reply" }, { role: "user", content: "follow up" }],
    previous_response_id: "resp_fixture",
  })
  assert.equal(incremental.conversationPrefixHash, null)
  assert.equal(incremental.latestInputItems, null)
})

test("text-window compaction preserves attachments attached to omitted older turns", () => {
  const url = "https://example.invalid/older-multimodal-fixture.png"
  const turns = [
    { role: "user", text: "goal" },
    { role: "user", text: "old text ".repeat(1500), images: [{ image: { image: { url } } }] },
    ...Array.from({ length: 5 }, (_, i) => ({ role: "assistant", text: `detail ${i} `.repeat(100) })),
    { role: "user", text: "final question" },
  ]
  const [text, image] = formatConversationToInput(turns, { maxTokens: 100 })
  assert.match(text.text.text, /Earlier conversation history omitted/)
  assert.doesNotMatch(text.text.text, /old text old text/)
  assert.equal(image.image.image.url, url)
})
