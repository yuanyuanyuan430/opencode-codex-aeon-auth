import assert from "node:assert/strict"
import test from "node:test"
import { AeonChildSessionManager, executeAeonChildStream } from "../lib/aeon-client.mjs"
import { AEON_CLOUD_BASELINE_TOKENS, RPC_METHODS } from "../lib/constants.mjs"
import { estimateTokens } from "../lib/protocol/conversation.mjs"
import { executeProtocolRequest, parseResponsesRequest } from "../lib/translator.mjs"

const cred = { accessToken: "fixture", accountId: "account" }
const model = "gpt-6.2-astra"
const notify = (name, params) => ({ result: { notification: { [name]: { params } } } })
const tool = () => ({ result: { serverRequest: { itemToolCall: {
  id: { string: "new-request" }, params: { turnId: "turn", callId: "call", tool: "lookup", arguments: { query: "指标" } },
} } } })
const completed = (error) => notify("turnCompleted", { turn: { id: "turn", error } })
const delta = (text) => notify("itemAgentMessageDelta", { turnId: "turn", delta: text })
const usage = (inputTokens, outputTokens) => notify("threadTokenUsageUpdated", {
  turnId: "turn", tokenUsage: { last: { inputTokens, outputTokens } },
})
const ndjson = (frames) => new Response(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", {
  headers: { "Content-Type": "application/x-ndjson" },
})

function upstream({ frames, add }) {
  const calls = []
  let sequence = 0
  const fetchImpl = async (_url, init) => {
    const { method, request } = JSON.parse(init.body)
    calls.push({ method, request })
    if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: `thread-${++sequence}` } })
    if (method === RPC_METHODS.ADD_USER_MESSAGE) return add?.(request) ?? Response.json({ turn: { id: "turn" } })
    if (method === RPC_METHODS.ATTACH) return ndjson(frames(request.threadId))
    return Response.json({})
  }
  return { calls, fetchImpl }
}

function setup(t, mock) {
  const manager = new AeonChildSessionManager()
  t.after(() => manager.destroy())
  const run = (body, options = {}) => executeProtocolRequest(parseResponsesRequest({ model, ...body }), cred, {
    sessionManager: manager, fetchImpl: mock.fetchImpl, warmPool: false, ...options,
  })
  return { manager, run }
}

// Inspect the actual deadline passed to the Attach reader. No test depends on
// waking up between the fast and ordinary deadlines on a busy machine.
for (const [label, extra, settle, expected] of [
  ["moderation just before tool", [], undefined, 25],
  ["caller-specified window", [], 120, 120],
  ["message delta between moderation and tool", [delta("new step")], undefined, 250],
  ["turn start between moderation and tool", [notify("turnStarted", { turn: { id: "turn" } })], undefined, 250],
  ["resolved request between moderation and tool", [notify("serverRequestResolved", { turnId: "turn" })], undefined, 250],
  ["another dynamic tool in flight", Array.from({ length: 2 }, () => notify("itemStarted", {
    turnId: "turn", item: { dynamicToolCall: {} },
  })), undefined, 1500],
]) {
  test(`tool settle deadline with ${label}`, async (t) => {
    const { manager } = setup(t, {})
    const frames = [notify("turnModerationMetadata", { turnId: "turn" }), ...extra, tool()]
    let deadline, before, after
    manager.registerPendingToolCalls({ cred, threadId: "thread", turnId: "turn", calls: [{ callId: "old", requestId: "old-request" }], attach: {
      close() {},
      read(end) {
        if (frames.length) {
          before = Date.now()
          return { value: frames.shift() }
        }
        after = Date.now()
        deadline = end
        return { timeout: true }
      },
    } })
    const events = []
    for await (const event of executeAeonChildStream(cred, {
      model, toolResults: [{ callId: "old", content: "output" }], sessionManager: manager, toolCallSettleMs: settle,
      fetchImpl: async () => Response.json({}),
    })) events.push(event)
    assert.equal(events.at(-1).stopReason, "tool_calls")
    assert.ok(deadline >= before + expected && deadline <= after + expected, `deadline ${deadline}, expected ${expected}ms`)
  })
}

for (const stream of [false, true]) {
  test(`parked Responses usage projects CJK input and tool arguments (stream=${stream})`, async (t) => {
    const mock = upstream({ frames: () => [tool()] })
    const { run } = setup(t, mock)
    const userText = "核对窗口开销与自愈逻辑"
    const body = { input: userText, instructions: "精准测量", stream, tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] }
    const response = await run(body)
    assert.equal(response.status, 200)
    const payload = stream ? JSON.parse((await response.text()).split("\n").find((line) => line.startsWith('data: {"type":"response.completed"')).slice(6)).response : await response.json()
    const prewarm = mock.calls.find((call) => call.method === RPC_METHODS.PREWARM).request
    assert.equal(payload.metadata.usage_estimated, true)
    assert.equal(payload.usage.input_tokens, AEON_CLOUD_BASELINE_TOKENS + estimateTokens(userText) + estimateTokens(prewarm.baseInstructions) +
      estimateTokens(prewarm.developerInstructions || "") + estimateTokens(JSON.stringify(prewarm.dynamicTools.values)))
    assert.equal(payload.usage.output_tokens, estimateTokens('lookup{"query":"指标"}'))
    assert.equal(payload.usage.total_tokens, payload.usage.input_tokens + payload.usage.output_tokens)
  })
}

test("a pristine prompt calibrates the scoped baseline, and a tool continuation uses real upstream usage", async (t) => {
  let frames = [usage(11111, 1), completed()]
  const { manager, run } = setup(t, upstream({ frames: () => frames }))
  await run({ input: "ok" })
  assert.equal(manager.getCloudBaseline(cred, model), 11111 - estimateTokens("ok"))
  assert.equal(manager.getCloudBaseline({ accountId: "other" }, model), undefined)
  assert.equal(manager.getCloudBaseline(cred, "other"), undefined)
  frames = [tool()]
  const first = await (await run({ input: "查找" })).json()
  assert.equal(first.usage.input_tokens, 11111 - estimateTokens("ok") + estimateTokens("查找"))
  frames = [usage(12345, 67), delta("完成"), completed()]
  const final = await (await run({ input: [{ type: "function_call_output", call_id: "call", output: "result" }] })).json()
  assert.equal(final.output_text, "完成")
  assert.equal(final.usage.input_tokens, 12345)
  assert.equal(final.usage.output_tokens, 67)
  assert.equal(final.metadata.usage_estimated, undefined)
})

test("upstream usage delivered before a tool park takes precedence", async (t) => {
  const { run } = setup(t, upstream({ frames: () => [usage(345, 12), tool()] }))
  const payload = await (await run({ input: "工具" })).json()
  assert.equal(payload.usage.input_tokens, 345)
  assert.equal(payload.usage.output_tokens, 12)
  assert.equal(payload.metadata.usage_estimated, undefined)
})

const overflow = { message: "maximum context length exceeded", codexErrorInfo: { string: "CONTEXT_WINDOW_EXCEEDED" } }
const longHistory = [
  { role: "user", content: "首轮目标：核对性能开销" },
  ...Array.from({ length: 24 }, (_, i) => ({ type: "function_call_output", call_id: String(i), output: "旧工具资料".repeat(6000) })),
  { role: "assistant", content: "继续核对" }, { role: "user", content: "请汇总最近结果" },
]
for (const source of ["admission", "notification", "completion", "envelope"]) {
  test(`a context overflow at ${source} retries once with compact input on a fresh thread`, async (t) => {
    const mock = upstream({
      add: ({ threadId }) => source === "admission" && threadId === "stale" ? Response.json({ error: { code: "TOO_LONG", message: "input rejected" } }, { status: 400 }) : undefined,
      frames: (id) => {
        if (id !== "stale") return [delta("成功"), completed()]
        const event = source === "notification" ? notify("error", { turnId: "turn", error: overflow }) :
          source === "envelope" ? { error: { code: "CONTEXT_WINDOW", httpStatus: 400, message: "input rejected" } } : completed(overflow)
        return [usage(300000, 0), event]
      },
    })
    const { manager, run } = setup(t, mock)
    manager.saveChain("old", "stale", model, cred.accountId)
    manager.saveConversationThread("old-prefix", { threadId: "stale", model, accountId: cred.accountId })
    const stream = source === "notification" || source === "completion"
    const response = await run({ input: longHistory, stream }, { explicitThreadId: "stale" })
    assert.equal(response.status, 200)
    const wire = await response.text()
    assert.match(wire, /成功/)
    assert.doesNotMatch(wire, /CONTEXT_WINDOW|300000/)
    const adds = mock.calls.filter((entry) => entry.method === RPC_METHODS.ADD_USER_MESSAGE)
    assert.deepEqual(adds.map((entry) => entry.request.threadId), ["stale", "thread-1"])
    const replay = adds[1].request.input.values[0].text.text
    assert.ok(estimateTokens(replay) < estimateTokens(adds[0].request.input.values[0].text.text))
    assert.match(replay, /首轮目标/)
    assert.match(replay, /请汇总最近结果/)
    assert.match(replay, /omitted|truncated/)
    assert.equal(manager.getChain("old", cred.accountId), null)
    assert.equal(manager.checkoutConversationThread(cred, "old-prefix"), null)
    assert.equal(manager.metrics.overflowRecoveries, 1)
    assert.equal(manager.metrics.ttftSamples, 1)
  })
}

test("a repeated overflow ends with HTTP 400 and unrelated invalid requests are never replayed", async (t) => {
  for (const [code, count] of [["INPUT_TOO_LONG", 2], ["INVALID_ARGUMENT", 1]]) {
    const mock = upstream({ add: () => Response.json({ code, message: "rejected" }, { status: 400 }), frames: () => [] })
    const { run, manager } = setup(t, mock)
    const response = await run({ input: longHistory, stream: true })
    assert.equal(response.status, 400)
    assert.equal(mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).length, count)
    assert.equal(manager.metrics.overflowRecoveries, 0)
  }
})

test("overflow after the first delta preserves the SSE error and prevents non-streaming failover", async (t) => {
  const mock = upstream({ frames: () => [delta("已经开始"), completed(overflow)] })
  const { run, manager } = setup(t, mock)
  const sse = await run({ input: "go", stream: true })
  assert.equal(sse.status, 200)
  const frames = await sse.text()
  assert.match(frames, /已经开始/)
  assert.match(frames, /event: error/)
  const json = await run({ input: "go" })
  assert.equal(json.status, 400)
  assert.equal(json[Symbol.for("codex-aeon.visibleOutput")], true)
  assert.equal(mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).length, 2)
  assert.equal(manager.metrics.overflowRecoveries, 0)
})

test("an incremental previous_response_id retains the goal and prior answer in overflow recovery", async (t) => {
  let rejectNext = false
  const mock = upstream({ frames: (id) => rejectNext && id === "thread-1" ? [completed(overflow)] : [delta("核对完成"), completed()] })
  const { run, manager } = setup(t, mock)
  const initial = await (await run({ input: "核对首轮目标，不丢历史" })).json()
  rejectNext = true
  const followUp = await (await run({ input: "继续", previous_response_id: initial.id })).json()
  assert.equal(followUp.output_text, "核对完成")
  const messages = mock.calls.filter((call) => call.method === RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(messages[1].request.input.values[0].text.text, "继续")
  assert.match(messages[2].request.input.values[0].text.text, /核对首轮目标[\s\S]*核对完成[\s\S]*继续/)
  assert.equal(manager.getChain(initial.id, cred.accountId).retired, true)
  assert.equal(manager.metrics.overflowRecoveries, 1)
})

test("a direct streaming caller can compact preformatted input without a protocol adapter", async (t) => {
  const mock = upstream({ frames: (id) => id === "thread-1" ? [completed(overflow)] : [delta("ok"), completed()] })
  const { manager } = setup(t, mock)
  const input = "目标" + "历史".repeat(9000) + "结论"
  const events = []
  for await (const ev of executeAeonChildStream(cred, { inputItems: [{ text: { text: input } }], model,
    sessionManager: manager, fetchImpl: mock.fetchImpl, warmPool: false })) events.push(ev)
  assert.equal(events.at(-1).error, null)
  const compact = mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).at(-1).request.input.values[0].text.text
  assert.match(compact, /^目标[\s\S]*truncated[\s\S]*结论$/)
  assert.ok(estimateTokens(compact) < estimateTokens(input))
  assert.equal(manager.metrics.overflowRecoveries, 1)
})

test("an incremental response cannot seed the conversation cache under its suffix alone", async (t) => {
  const mock = upstream({ frames: () => [delta("ok"), completed()] })
  const { run } = setup(t, mock)
  const first = await (await run({ input: "private earlier context" })).json()
  await run({ input: "continue", previous_response_id: first.id })
  await run({ input: [{ role: "user", content: "continue" }, { role: "assistant", content: "ok" }, { role: "user", content: "details" }] })
  const threads = mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).map((c) => c.request.threadId)
  assert.deepEqual(threads, ["thread-1", "thread-1", "thread-2"])
})
