import test from "node:test"
import assert from "node:assert/strict"
import { RPC_METHODS } from "../lib/constants.mjs"
import { parseResponsesRequest, parseChatRequest, parseAnthropicRequest, executeProtocolRequest, executeImagesRequest, imagesFromChatCompletion } from "../lib/translator.mjs"
import { testSessions, makeMockAsbFetch, makeMockImageFetch, makeMockToolLoopFetch, makeMockCustomToolFetch } from "./helpers.mjs"

test("server-side image generation surfaces across protocols", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl } = makeMockImageFetch()
  const mgr = testSessions(t)

  const responsesReq = parseResponsesRequest({ model: "gpt-6.2-sol", input: "draw an apple", stream: false })
  const responsesBody = await (
    await executeProtocolRequest(responsesReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  assert.equal(responsesBody.output.length, 1)
  assert.equal(responsesBody.output[0].type, "image_generation_call")
  assert.equal(responsesBody.output[0].status, "completed")
  assert.match(responsesBody.output[0].result, /^iVBOR/)

  const chatReq = parseChatRequest({ model: "gpt-6.2-sol", messages: [{ role: "user", content: "draw an apple" }] })
  const chatBody = await (
    await executeProtocolRequest(chatReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  assert.equal(chatBody.choices[0].message.content, null)
  assert.match(chatBody.choices[0].message.images[0].image_url.url, /^data:image\/png;base64,/)

  const anthropicReq = parseAnthropicRequest({
    model: "gpt-6.2-sol",
    max_tokens: 100,
    messages: [{ role: "user", content: "draw an apple" }],
  })
  const anthropicBody = await (
    await executeProtocolRequest(anthropicReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  const imageBlock = anthropicBody.content.find((b) => b.type === "image")
  assert.ok(imageBlock)
  assert.equal(imageBlock.source.media_type, "image/png")
  assert.match(imageBlock.source.data, /^iVBOR/)

  const streamReq = parseResponsesRequest({ model: "gpt-6.2-sol", input: "draw an apple", stream: true })
  const streamRes = await executeProtocolRequest(streamReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const sseText = await streamRes.text()
  assert.match(sseText, /"type":"image_generation_call"/)
  assert.match(sseText, /event: response\.output_item\.done/)
  assert.equal(sseText.includes('"type":"message"'), false)
})

test("Images API requests draw through the chat pipeline and return b64_json", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl } = makeMockImageFetch()
  const mgr = testSessions(t)

  const res = await executeImagesRequest(
    { model: "gpt-image-2", prompt: "draw an apple", n: 1 },
    cred,
    { fetchImpl, sessionManager: mgr, warmPool: false },
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(Number.isFinite(body.created))
  assert.equal(body.data.length, 1)
  assert.match(body.data[0].b64_json, /^iVBOR/)

  assert.deepEqual(
    imagesFromChatCompletion({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,QUJD" } }] } }] }),
    ["QUJD"],
  )
  assert.deepEqual(imagesFromChatCompletion({ choices: [{ message: { content: "hi" } }] }), [])
})

test("executeProtocolRequest streams OpenAI Responses SSE from aeon_child Attach + AddUserMessage with serviceTier", async (t) => {
  const { fetchImpl, calls } = makeMockAsbFetch()
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    reasoning: { effort: "ultra" },
    service_tier: "priority",
    input: "Reply PONG",
    stream: true,
  })

  const res = await executeProtocolRequest(
    parsed,
    { accessToken: "tok", accountId: "acct-1" },
    { fetchImpl, warmPool: false, sessionManager: testSessions(t) },
  )
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()

  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.reasoning_summary_text\.delta/)
  assert.match(text, /event: response\.output_text\.delta/)
  assert.match(text, /"delta":"PO"/)
  assert.match(text, /"delta":"NG"/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /"output_text":"PONG"/)
  assert.match(text, /"service_tier":"fast"/)

  // Verify RPC order: Prewarm(aeon_child, fast) -> Attach(application/x-ndjson) -> AddUserMessage(gpt-6.2-astra, ultra, fast)
  assert.equal(calls[0].method, RPC_METHODS.PREWARM)
  assert.equal(calls[0].request.threadSource, "aeon_child")
  assert.deepEqual(calls[0].request.serviceTier, { string: "fast" })
  assert.equal(calls[1].method, RPC_METHODS.ATTACH)
  assert.equal(calls[1].accept, "application/x-ndjson")
  assert.equal(calls[2].method, RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(calls[2].request.model, "gpt-6.2-astra")
  assert.equal(calls[2].request.effort, "ultra")
  assert.deepEqual(calls[2].request.serviceTier, { string: "fast" })
})

test("Chat Completions, Responses, and Anthropic native dynamicTools + RespondServerRequest loop", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }

  // 1. OpenAI Chat Completions streaming parallel tool_calls -> RespondServerRequest continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = testSessions(t)
    const chatTools = [
      { type: "function", function: { name: "write", description: "write file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
      { type: "function", function: { name: "read", description: "read file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
    ]

    const req1 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "Agent system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req1.dynamicTools.length, 2)
    assert.equal(req1.baseInstructions, "Agent system prompt")

    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"name":"write"/)
    assert.match(sse1, /"id":"exec-call-2"/)
    assert.match(sse1, /"name":"read"/)
    assert.match(sse1, /"finish_reason":"tool_calls"/)

    // Verify Prewarm sent dynamicTools, sandbox=DANGER_FULL_ACCESS, apps disabled, baseInstructions
    assert.equal(calls[0].method, RPC_METHODS.PREWARM)
    assert.equal(calls[0].request.sandbox, "SANDBOX_MODE_DANGER_FULL_ACCESS")
    assert.equal(calls[0].request.config.features.flags.apps, false)
    assert.equal(calls[0].request.dynamicTools.values.length, 2)
    assert.equal(calls[0].request.baseInstructions, "Agent system prompt")

    // Step 2: client returns tool outputs -> must hit RespondServerRequest on SAME thread without second Prewarm!
    const req2 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "Agent system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "exec-call-1", type: "function", function: { name: "write", arguments: '{"file_path":"a.py"}' } },
            { id: "exec-call-2", type: "function", function: { name: "read", arguments: '{"file_path":"b.py"}' } },
          ],
        },
        { role: "tool", tool_call_id: "exec-call-1", content: "Wrote a.py" },
        { role: "tool", tool_call_id: "exec-call-2", content: "b.py contents" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req2.toolResults.length, 2)

    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse2 = await res2.text()
    assert.match(sse2, /"content":"DONE_WITH_TOOLS"/)
    assert.match(sse2, /"finish_reason":"stop"/)
    // Only 1 Prewarm total across both turns, and 2 RespondServerRequest calls!
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const responds = calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
    assert.equal(responds.length, 2)
    assert.equal(responds[0].request.requestId, "mgr:req:1")
    assert.equal(responds[1].request.requestId, "mgr:req:2")
  }

  // 2. OpenAI Responses function_call -> function_call_output continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = testSessions(t)
    const req1 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: "Write a.py",
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"function_call"/)
    assert.match(sse1, /"call_id":"exec-call-1"/)
    assert.match(sse1, /event: response\.function_call_arguments\.done/)

    const req2 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: [
        { type: "function_call_output", call_id: "exec-call-1", output: "ok" },
        { type: "function_call_output", call_id: "exec-call-2", output: "ok2" },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.output_text, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 3. Anthropic Messages tool_use -> tool_result continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = testSessions(t)
    const req1 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Write a.py" }],
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"tool_use"/)
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"type":"input_json_delta"/)
    assert.match(sse1, /"stop_reason":"tool_use"/)

    const req2 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "Write a.py" },
        { role: "assistant", content: [{ type: "tool_use", id: "exec-call-1", name: "write", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "exec-call-1", content: "ok" },
            { type: "tool_result", tool_use_id: "exec-call-2", content: "ok2" },
          ],
        },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.stop_reason, "end_turn")
    assert.ok(json2.content.some((b) => b.type === "text" && b.text === "DONE_WITH_TOOLS"))
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 4. Expired parked thread gracefully falls back to fresh Prewarm + AddUserMessage
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch({ expireRespond: true })
    const mgr = testSessions(t)
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]
    const req1 = parseChatRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "go" }], tools, stream: false })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const j1 = await res1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")

    const req2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [{ id: "exec-call-1", type: "function", function: { name: "write", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "exec-call-1", content: "wrote" },
      ],
      tools,
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res2.status, 200)
    const j2 = await res2.json()
    assert.equal(j2.choices[0].message.content, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 2)
  }

  // 5. Stateless multi-turn Chat Completions reuses warm thread across Turn 1 -> Turn 2 without re-Prewarm
  {
    const { fetchImpl, calls } = makeMockAsbFetch({ replyChunks: ["FIRST_REPLY"] })
    const mgr = testSessions(t)
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]

    const turn1 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
      ],
      tools,
      stream: false,
    })
    const r1 = await executeProtocolRequest(turn1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal((await r1.json()).choices[0].message.content, "FIRST_REPLY")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)

    const turn2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
        { role: "assistant", content: "FIRST_REPLY" },
        { role: "user", content: "Create the script" },
      ],
      tools,
      stream: false,
    })
    assert.ok(turn2.conversationPrefixHash)
    const r2 = await executeProtocolRequest(turn2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(r2.status, 200)
    // Still only 1 Prewarm! Turn 2 sent only "Create the script" via AddUserMessage on the same thread.
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const addCalls = calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
    assert.equal(addCalls.length, 2)
    assert.equal(addCalls[1].request.input.values[0].text.text, "Create the script")

    // Retrying/branching Turn 2 from Turn 1 prefix MUST NOT reuse mutated Thread 1!
    const turn2Retry = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
        { role: "assistant", content: "FIRST_REPLY" },
        { role: "user", content: "Do something else instead" },
      ],
      tools,
      stream: false,
    })
    const r2Retry = await executeProtocolRequest(turn2Retry, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(r2Retry.status, 200)
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 2)
  }
})

test("Interleaved reasoning/text SSE opens distinct items/blocks and filters stale turnId events", async (t) => {
  const enc = new TextEncoder()
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ serviceTier: { null: {} }, thread: { id: "thread-interleave", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-2", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        // Stale events from turn-1 must be ignored
        { result: { serverRequest: { itemToolCall: { id: { string: "stale:1" }, params: { turnId: "turn-1", callId: "stale-call", tool: "write", arguments: {} } } } } },
        { result: { notification: { error: { params: { turnId: "turn-1", message: "stale error", willRetry: false } } } } },
        { result: { notification: { threadTokenUsageUpdated: { params: { turnId: "turn-1", tokenUsage: { last: { inputTokens: "999", outputTokens: "999" } } } } } } },
        // Real turn-2 interleaved reasoning -> text -> reasoning -> text
        { result: { notification: { turnStarted: { params: { turn: { id: "turn-2" } } } } } },
        { result: { notification: { itemReasoningSummaryTextDelta: { params: { turnId: "turn-2", delta: "R1" } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn-2", delta: "T1" } } } } },
        { result: { notification: { itemReasoningSummaryTextDelta: { params: { turnId: "turn-2", delta: "R2" } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn-2", delta: "T2" } } } } },
        { result: { notification: { threadTokenUsageUpdated: { params: { turnId: "turn-2", tokenUsage: { last: { inputTokens: "50", cachedInputTokens: "10", outputTokens: "12" } } } } } } },
        { result: { notification: { turnCompleted: { params: { turn: { id: "turn-2", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  // OpenAI Responses interleaved SSE
  const rParsed = parseResponsesRequest({ model: "gpt-6.2-astra", input: "hi", stream: true })
  const rRes = await executeProtocolRequest(rParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: testSessions(t) })
  const rText = await rRes.text()
  assert.ok(!rText.includes("stale-call"))
  const addedMatches = [...rText.matchAll(/event: response\.output_item\.added\ndata: ([^\n]+)/g)].map((m) => JSON.parse(m[1]))
  assert.equal(addedMatches.length, 4)
  assert.deepEqual(addedMatches.map((x) => x.output_index), [0, 1, 2, 3])
  assert.deepEqual(addedMatches.map((x) => x.item.type), ["reasoning", "message", "reasoning", "message"])
  const completedMatch = rText.match(/event: response\.completed\ndata: ([^\n]+)/)
  const completedObj = JSON.parse(completedMatch[1]).response
  assert.equal(completedObj.output.length, 4)
  assert.equal(completedObj.usage.input_tokens, 50)

  // Anthropic interleaved SSE + cache_read_input_tokens
  const aParsed = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      thinking: { type: "enabled" },
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source: { type: "url", url: "https://example.com/a.png" } }] },
      ],
      stream: true,
    },
    { defaultEffort: "ultra" },
  )
  // Must NOT downgrade defaultEffort "ultra" to "high" when thinking.type === "enabled"
  assert.equal(aParsed.effort, "ultra")
  assert.equal(aParsed.inputItems.length, 2)
  assert.equal(aParsed.inputItems[1].image.image.url, "https://example.com/a.png")

  const aRes = await executeProtocolRequest(aParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: testSessions(t) })
  const aText = await aRes.text()
  const blockStarts = [...aText.matchAll(/event: content_block_start\ndata: ([^\n]+)/g)].map((m) => JSON.parse(m[1]))
  assert.deepEqual(blockStarts.map((x) => x.index), [0, 1, 2, 3])
  assert.deepEqual(blockStarts.map((x) => x.content_block.type), ["thinking", "text", "thinking", "text"])
  const msgDelta = JSON.parse(aText.match(/event: message_delta\ndata: ([^\n]+)/)[1])
  assert.equal(msgDelta.usage.cache_read_input_tokens, 10)
})

test("SERVER_OVERLOADED with willRetry=true fails fast with HTTP 503 instead of returning HTTP 200 SSE", async (t) => {
  const enc = new TextEncoder()
  let interrupted = 0
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ serviceTier: { null: {} }, thread: { id: "thread-overloaded", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-ov", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.INTERRUPT_TURN) {
      interrupted++
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        { result: { notification: { turnStarted: { params: { turn: { id: "turn-ov" } } } } } },
        {
          result: {
            notification: {
              error: {
                params: {
                  turnId: "turn-ov",
                  willRetry: true,
                  error: {
                    message: "Reconnecting... 1/5",
                    additionalDetails: "Selected model is at capacity. Please try a different model.",
                    codexErrorInfo: { string: "CODEX_ERROR_INFO_STRING_SERVER_OVERLOADED" },
                  },
                },
              },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          init.signal?.addEventListener("abort", () => {
            try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
          })
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  // OpenAI Responses streaming returns real HTTP 503 JSON before committing SSE
  const rParsed = parseResponsesRequest({ model: "gpt-6.2-astra", input: "hi", stream: true })
  const rRes = await executeProtocolRequest(rParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: testSessions(t) })
  assert.equal(rRes.status, 503)
  assert.equal(rRes.headers.get("retry-after"), "2")
  const rJson = await rRes.json()
  assert.match(rJson.error.message, /at capacity/i)
  assert.equal(rJson.error.code, "CODEX_ERROR_INFO_STRING_SERVER_OVERLOADED")
  assert.ok(interrupted >= 1)

  // Anthropic Messages streaming returns real HTTP 503 overloaded_error JSON
  const aParsed = parseAnthropicRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "hi" }], stream: true })
  const aRes = await executeProtocolRequest(aParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: testSessions(t) })
  assert.equal(aRes.status, 503)
  const aJson = await aRes.json()
  assert.equal(aJson.type, "error")
  assert.equal(aJson.error.type, "overloaded_error")
  assert.match(aJson.error.message, /at capacity/i)
})

test("freeform custom tools stream custom_tool_call events and resume from custom_tool_call_output", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl, calls } = makeMockCustomToolFetch()
  const mgr = testSessions(t)
  const tools = [
    {
      type: "custom",
      name: "exec",
      description: "Run JavaScript code to orchestrate tool calls",
      format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
    },
  ]

  const req1 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex instructions",
    tools,
    input: "run it",
    stream: true,
  })
  const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const sse1 = await res1.text()
  assert.match(sse1, /"type":"custom_tool_call"/)
  assert.match(sse1, /event: response\.custom_tool_call_input\.done/)
  assert.match(sse1, /"input":"console\.log\(1\)"/)
  assert.match(sse1, /"name":"exec"/) // client-facing name is restored
  assert.equal(sse1.includes('"type":"function_call"'), false)
  const prewarm = calls.find((c) => c.method === RPC_METHODS.PREWARM)
  assert.equal(prewarm.request.dynamicTools.values[0].function.name, "client_exec")
  assert.equal(prewarm.request.dynamicTools.values[0].function.inputSchema.properties.input.type, "string")

  const req2 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex instructions",
    tools,
    input: [{ type: "custom_tool_call_output", call_id: "custom-call-1", output: "1" }],
    stream: false,
  })
  assert.equal(req2.toolResults.length, 1)
  assert.equal(req2.toolResults[0].callId, "custom-call-1")

  const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const json2 = await res2.json()
  assert.equal(json2.output_text, "OK")
  const responds = calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
  assert.equal(responds.length, 1)
  assert.equal(responds[0].request.requestId, "custom:req:1")
  assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
})

test("additional_tools -> namespace -> custom tools stream custom_tool_call with namespace and resume cleanly", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const enc = new TextEncoder()
  const calls = []
  let attachCount = 0
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push(body)
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ serviceTier: { null: {} }, thread: { id: "thread-add-tools", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-1", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      attachCount += 1
      const frames =
        attachCount === 1
          ? [
              { result: { notification: { turnStarted: { params: { turn: { id: "turn-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "ns-custom:1" },
                      params: {
                        turnId: "turn-1",
                        callId: "call-ns-exec-1",
                        namespace: "codex_host",
                        tool: "exec",
                        arguments: { input: "cat 源码位置.txt" },
                      },
                    },
                  },
                },
              },
            ]
          : [
              { result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn-1", delta: "FILE_CONTENT" } } } } },
              { result: { notification: { turnCompleted: { params: { turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
            ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close() // EOF at the park boundary forces a new Attach on continuation.
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  const mgr = testSessions(t)
  const additionalToolsItem = {
    type: "additional_tools",
    tools: [
      {
        type: "namespace",
        name: "codex_host",
        description: "Local host tools",
        tools: [{ type: "custom", name: "exec", format: { type: "text" } }],
      },
    ],
  }

  const req1 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex CLI",
    input: [additionalToolsItem, { role: "user", content: [{ type: "input_text", text: "What is in the file?" }] }],
    stream: true,
  })
  const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false, toolCallSettleMs: 10 })
  const sse1 = await res1.text()
  assert.match(sse1, /"type":"custom_tool_call"/)
  assert.match(sse1, /"namespace":"codex_host"/)
  assert.match(sse1, /"name":"exec"/)
  assert.match(sse1, /"input":"cat 源码位置\.txt"/)

  const prewarm = calls.find((c) => c.method === RPC_METHODS.PREWARM)
  assert.equal(prewarm.request.dynamicTools.values[0].namespace.name, "codex_host")
  assert.equal(prewarm.request.dynamicTools.values[0].namespace.tools.values[0].function.name, "exec")

  const req2 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex CLI",
    input: [
      additionalToolsItem,
      { role: "user", content: [{ type: "input_text", text: "What is in the file?" }] },
      { type: "custom_tool_call", call_id: "call-ns-exec-1", namespace: "codex_host", name: "exec", input: "cat 源码位置.txt" },
      { type: "custom_tool_call_output", call_id: "call-ns-exec-1", output: "src/main.rs" },
    ],
    stream: false,
  })
  const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const json2 = await res2.json()
  assert.equal(json2.output_text, "FILE_CONTENT")
  assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
})

test("Freehand long history resumes two concurrent replies on the original Attach and sends only the next turn", async (t) => {
  const sessionManager = testSessions(t)
  const mock = makeMockToolLoopFetch()
  const cred = { accountId: "freehand", accessToken: "fixture" }
  let inFlight = 0
  const both = Promise.withResolvers()
  const fetchImpl = async (url, init) => {
    if (JSON.parse(init.body).method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      if (++inFlight === 2) both.resolve()
      let timeout
      try {
        await Promise.race([both.promise, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("parallel replies serialized")), 1000)
        })])
      } finally { clearTimeout(timeout) }
    }
    return mock.fetchImpl(url, init)
  }
  const history = Array.from({ length: 220 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user", content: `${i} ${"x".repeat(1000)}`,
  }))
  history.push({ role: "user", content: "read both files" })
  const run = async (input, fetcher = fetchImpl) => {
    const parsed = parseResponsesRequest({ instructions: "agent config", input })
    const result = await executeProtocolRequest(parsed, cred, { sessionManager, fetchImpl: fetcher, warmPool: false, toolCallSettleMs: 5 })
    assert.equal(result.status, 200)
    return result.json()
  }
  const first = await run(history)
  const outputs = first.output.filter((item) => item.type === "function_call")
  assert.equal(outputs.length, 2)
  const continuation = [...history, ...outputs,
    { type: "function_call_output", call_id: outputs[0].call_id, output: "A" },
    { role: "developer", content: "[harness] turn 1" },
    { type: "function_call_output", call_id: outputs[1].call_id, output: "B" },
    { role: "system", content: "2 min elapsed" }]
  assert.equal((await run(continuation)).output_text, "DONE_WITH_TOOLS")
  for (const method of [RPC_METHODS.PREWARM, RPC_METHODS.ATTACH, RPC_METHODS.ADD_USER_MESSAGE]) {
    assert.equal(mock.calls.filter((c) => c.method === method).length, 1)
  }
  const replies = mock.calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
  assert.equal(replies.length, 2)
  assert.equal(replies[1].request.result.dynamicToolCallResponse.contentItems.values[0].inputText.text,
    "B\n\n[harness] turn 1\n2 min elapsed")
  const next = makeMockAsbFetch({ replyChunks: ["NEXT"] })
  const final = await run([...continuation, { role: "assistant", content: "DONE_WITH_TOOLS" },
    { role: "developer", content: "turn 2" }, { role: "user", content: "continue" }], next.fetchImpl)
  assert.equal(final.output_text, "NEXT")
  assert.equal(next.calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 0)
  const add = next.calls.find((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(add.request.threadId, "thread-tool-1")
  assert.equal(add.request.input.values[0].text.text, "Developer:\nturn 2\n\nUser:\ncontinue")
})

test("cancelling a live SSE body releases its reader, interrupts once, and never saves partial output", async (t) => {
  const manager = testSessions(t)
  const methods = []
  let cancelled = 0
  let completed = 0
  const fetchImpl = async (_url, init) => {
    const { method } = JSON.parse(init.body)
    methods.push(method)
    if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "cancel" } })
    if (method === RPC_METHODS.ADD_USER_MESSAGE) return Response.json({ turn: { id: "active" } })
    if (method === RPC_METHODS.ATTACH) return new Response(new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ result: { notification: {
          itemAgentMessageDelta: { params: { turnId: "active", delta: "started" } },
        } } }) + "\n"))
      },
      cancel() { cancelled++ },
    }), { headers: { "content-type": "application/x-ndjson" } })
    return Response.json({})
  }
  const res = await executeProtocolRequest(parseResponsesRequest({ input: "hello", stream: true }), { accountId: "a", accessToken: "fixture" }, {
    fetchImpl, sessionManager: manager, warmPool: false, onComplete() { completed++ },
  })
  const reader = res.body.getReader()
  assert.ok((await reader.read()).value)
  await reader.cancel()
  assert.equal(completed, 0)
  assert.equal(manager.convThreads.size, 0)
  assert.equal(cancelled, 1)
  assert.equal(methods.filter((m) => m === RPC_METHODS.INTERRUPT_TURN).length, 1)
})
