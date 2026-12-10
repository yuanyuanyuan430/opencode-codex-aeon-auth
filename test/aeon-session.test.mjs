import test from "node:test"
import assert from "node:assert/strict"
import { RPC_METHODS } from "../lib/constants.mjs"
import { executeAeonChildStream, iterNdjsonEnvelopes, prewarmAeonChild } from "../lib/aeon-client.mjs"
import { parseResponsesRequest, executeProtocolRequest } from "../lib/translator.mjs"
import { testSessions, makeMockAsbFetch } from "./helpers.mjs"

test("NDJSON envelope reader accepts multi-megabyte image lines split across chunks", async () => {
  const payload = "A".repeat(8 * 1024 * 1024)
  const line = JSON.stringify({ result: { event: { image: payload } } })
  const bytes = new TextEncoder().encode(line)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 1_000_000))
      controller.enqueue(bytes.slice(1_000_000))
      controller.close()
    },
  })
  const envs = []
  for await (const env of iterNdjsonEnvelopes(body)) envs.push(env)
  assert.equal(envs.length, 1)
  assert.equal(envs[0].result.event.image.length, payload.length)
})

test("AeonChildSessionManager isolates standby pool by serviceTier and reflects server downgrade", async (t) => {
  const { fetchImpl } = makeMockAsbFetch()
  const mgr = testSessions(t, { maxStandby: 4 })
  const cred = { accessToken: "tok", accountId: "acct-1" }

  const a = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(a.appliedServiceTier, "fast")
  // Wait for async replenish
  await new Promise((r) => setTimeout(r, 20))

  // Acquiring default tier must NOT reuse the fast standby thread
  const b = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: null, warmPool: true, fetchImpl })
  assert.equal(b.reused, false)
  assert.equal(b.appliedServiceTier, null)

  // Acquiring fast again DOES reuse the fast standby thread
  const c = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(c.reused, true)
  assert.equal(c.appliedServiceTier, "fast")

  // Server downgrade (ultrafast -> null) is reflected in appliedServiceTier
  const d = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "ultrafast", warmPool: false, fetchImpl })
  assert.equal(d.appliedServiceTier, null)

  // Standby pool also prewarms and isolates threads with baseInstructions + dynamicTools
  const toolsA = [{ function: { name: "read", description: "read", inputSchema: { type: "object" } } }]
  const toolsB = [{ function: { name: "write", description: "write", inputSchema: { type: "object" } } }]
  const t1 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsA,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t1.reused, false)
  await new Promise((r) => setTimeout(r, 20))
  const t2 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsA,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t2.reused, true)
  const t3 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsB,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t3.reused, false)
})

test("Cached threads (convThreads, standby, previousResponseId) recover from Attach HTTP 400 unknown thread", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const enc = new TextEncoder()

  const makeFetchWithDeadThreads = (deadIds) => {
    let seq = 0
    const calls = []
    const fetchImpl = async (_url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {}
      calls.push(body)
      if (body.method === RPC_METHODS.PREWARM) {
        seq += 1
        return Response.json({ serviceTier: { null: {} }, thread: { id: `th-${seq}`, model: body.request.model } })
      }
      if (body.method === RPC_METHODS.RESUME) {
        return Response.json({})
      }
      if (body.method === RPC_METHODS.ATTACH) {
        if (deadIds.has(body.request.threadId)) {
          return Response.json({ message: "unknown thread" }, { status: 400 })
        }
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode(`${JSON.stringify({ result: { notification: { turnStarted: { params: { turn: { id: "t1" } } } } } })}\n`))
            ctrl.enqueue(enc.encode(`${JSON.stringify({ result: { notification: { itemAgentMessageDelta: { params: { turnId: "t1", delta: "RECOVERED" } } } } })}\n`))
            ctrl.enqueue(enc.encode(`${JSON.stringify({ result: { notification: { turnCompleted: { params: { turn: { id: "t1", status: "TURN_STATUS_COMPLETED" } } } } } })}\n`))
            ctrl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }
      if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
        return Response.json({ turn: { id: "t1", status: "TURN_STATUS_IN_PROGRESS" } })
      }
      return Response.json({})
    }
    return { fetchImpl, calls }
  }

  // 1. Standby thread returns 400 unknown thread on Attach -> falls back to fresh Prewarm
  {
    const dead = new Set(["th-dead-standby"])
    const { fetchImpl, calls } = makeFetchWithDeadThreads(dead)
    const mgr = testSessions(t, { maxStandby: 2 })
    mgr.standby.push({
      key: mgr._key(cred, "gpt-6.2-astra", { serviceTier: "" }),
      threadId: "th-dead-standby",
      appliedServiceTier: null,
      createdAt: Date.now(),
    })
    const req = parseResponsesRequest({ model: "gpt-6.2-astra", input: "hi", stream: false })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: true })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).output_text, "RECOVERED")
    const attachments = calls.filter((c) => c.method === RPC_METHODS.ATTACH)
    assert.equal(attachments[0].request.threadId, "th-dead-standby")
    assert.equal(attachments.length, 2)
    assert.notEqual(attachments[1].request.threadId, "th-dead-standby")
  }

  // 2. previousResponseId chain returns 400 unknown thread on Attach -> retires stale chain and replays the exact history
  {
    const dead = new Set(["th-dead-chain"])
    const { fetchImpl } = makeFetchWithDeadThreads(dead)
    const mgr = testSessions(t)
    mgr.saveChain("resp_stale", "th-dead-chain", "gpt-6.2-astra", cred.accountId, [{ role: "user", text: "original question" }])
    const req = parseResponsesRequest({
      model: "gpt-6.2-astra",
      previous_response_id: "resp_stale",
      input: "follow up",
      stream: false,
    })
    const res = await executeProtocolRequest(req, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).output_text, "RECOVERED")
    assert.equal(mgr.getChain("resp_stale", cred.accountId).retired, true)
  }

  // 3. convThreads returns 400 thread not found on Attach -> drops stale entry and falls back to fresh Prewarm
  {
    const { fetchImpl } = makeFetchWithDeadThreads(new Set(["th-dead-conv"]))
    const mgr = testSessions(t)
    const turn2 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      input: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
      ],
      stream: false,
    })
    mgr.saveConversationThread(turn2.conversationPrefixHash, {
      threadId: "th-dead-conv",
      accountId: cred.accountId,
      model: "gpt-6.2-astra",
      appliedServiceTier: null,
    })
    const out = []
    for await (const ev of executeAeonChildStream(cred, {
      model: turn2.model,
      effort: turn2.effort,
      inputItems: turn2.inputItems,
      latestInputItems: turn2.latestInputItems,
      conversationPrefixHash: turn2.conversationPrefixHash,
      warmPool: false,
      sessionManager: mgr,
      fetchImpl,
    })) {
      out.push(ev)
    }
    assert.ok(out.some((e) => e.type === "text_delta" && e.delta === "RECOVERED"))
  }
})

test("prewarmAeonChild retries transient 504 HTML gateway timeouts, condenses HTML errors, and skips 4xx retries", async () => {
  const cred = { accessToken: "tok-prewarm", accountId: "acct-prewarm" }

  // 1. Transient HTTP 504 HTML page followed by 200 succeeds on retry
  {
    let attempts = 0
    const res = await prewarmAeonChild(cred, {
      model: "gpt-6.2-astra",
      serviceTier: "fast",
      retryDelaysMs: [1, 1],
      fetchImpl: async () => {
        attempts++
        if (attempts === 1) {
          return new Response("<html><head><style>body{color:red}</style></head><body>504</body></html>", { status: 504 })
        }
        return Response.json({ thread: { id: "th-retry-ok" }, serviceTier: { string: "fast" } })
      },
    })
    assert.equal(attempts, 2)
    assert.equal(res.threadId, "th-retry-ok")
    assert.equal(res.appliedServiceTier, "fast")
  }

  // 2. Exhausted 504 HTML error condenses raw HTML into a clean message
  {
    let attempts = 0
    await assert.rejects(
      () =>
        prewarmAeonChild(cred, {
          model: "gpt-6.2-astra",
          retryDelaysMs: [1],
          fetchImpl: async () => {
            attempts++
            return new Response("<html><head><style>body{font-family:Arial}</style></head></html>", { status: 504 })
          },
        }),
      (err) => {
        assert.equal(err.httpStatus, 504)
        assert.match(err.message, /upstream gateway HTML error page \(HTTP 504\)/)
        assert.ok(!err.message.includes("<style>"))
        return true
      },
    )
    assert.equal(attempts, 2)
  }

  // 3. HTTP 401 is not retried
  {
    let attempts = 0
    await assert.rejects(
      () =>
        prewarmAeonChild(cred, {
          model: "gpt-6.2-astra",
          retryDelaysMs: [1, 1],
          fetchImpl: async () => {
            attempts++
            return Response.json({ message: "unauthorized" }, { status: 401 })
          },
        }),
      (err) => err.httpStatus === 401 && err.signIn === "expired",
    )
    assert.equal(attempts, 1)
  }
})

test("pending metadata survives hot expiry and isolates identical IDs by account until cleanup", async (t) => {
  const mgr = testSessions(t, { hotAttachTtlMs: 5, pendingTtlMs: 100 })
  const closes = [], interrupts = []
  const register = (accountId) => mgr.registerPendingToolCalls({
    cred: { accountId }, threadId: "thread", turnId: "turn", calls: [{ requestId: "r", callId: "c" }],
    attach: { close: () => closes.push(accountId) }, interrupt: () => interrupts.push(accountId),
  })
  const match = (accountId) => mgr.matchPendingToolResults({ accountId }, [{ callId: "c" }])
  const a = register("a"), b = register("b")
  assert.equal(match("a"), a)
  assert.equal(match("b"), b)
  assert.equal(match(""), null)
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(closes, ["a", "b"])
  assert.deepEqual(interrupts, [])
  assert.equal(match("a"), a)
  assert.equal(mgr.takePendingAttach(a), null)
  mgr.clearPendingTurn("thread", "a", { completed: true })
  assert.equal(match("b"), b)
  await new Promise((r) => setTimeout(r, 105))
  assert.deepEqual(interrupts, ["b"])
  assert.equal(mgr.pendingByCallId.size, 0)
  assert.equal(mgr.pendingTurns.size, 0)
  for (const id of ["a", "b"]) {
    mgr.saveChain("resp", "thread", id, id)
    mgr.saveConversationThread("prefix", { accountId: id, threadId: "thread" })
  }
  mgr.deleteChainByThreadId("thread", "a")
  assert.equal(mgr.getChain("resp", "a"), null)
  assert.equal(mgr.getChain("resp", "b").model, "b")
  assert.equal(mgr.getChain("resp", ""), null)
  assert.ok(mgr.checkoutConversationThread({ accountId: "a" }, "prefix"))
  assert.ok(mgr.checkoutConversationThread({ accountId: "b" }, "prefix"))
  mgr.releaseConversationThread("prefix", { drop: true, accountId: "a" })
  mgr.releaseConversationThread("prefix", { accountId: "b" })
  assert.equal(mgr.activeThreadIds.size, 0)
  assert.equal(mgr.checkoutConversationThread({ accountId: "a" }, "prefix"), null)
})

test("standby evicts least recently used other key under concurrent refills and caps each key", async (t) => {
  const mgr = testSessions(t)
  const cred = { accountId: "pool", accessToken: "fixture" }
  let seq = 0
  const fetchImpl = async () => Response.json({ thread: { id: String(++seq) } })
  const fill = async (model) => {
    mgr._replenishAsync(cred, { model, fetchImpl })
    await new Promise((r) => setImmediate(r))
  }
  for (const key of ["a", "b", "c", "d", "e", "f"]) await fill(key)
  await mgr.acquireThread(cred, { model: "a", fetchImpl })
  await new Promise((r) => setImmediate(r))
  await fill("g")
  const keys = () => mgr.standby.map((slot) => slot.key)
  assert.ok(keys().includes(mgr._key(cred, "a")))
  assert.ok(!keys().includes(mgr._key(cred, "b")))
  assert.ok(keys().includes(mgr._key(cred, "g")))
  await Promise.all(["g", "g", "h", "i"].map(fill))
  await fill("g")
  await fill("g")
  assert.equal(mgr.standby.length, 6)
  assert.equal(keys().filter((k) => k === mgr._key(cred, "g")).length, 2)
  assert.equal(testSessions(t).pendingTtlMs, 30 * 60_000)
  assert.equal(testSessions(t).convTtlMs, 30 * 60_000)
})

test("observed modelContextWindow bounds the next replay only for that account and model", async (t) => {
  const mgr = testSessions(t)
  const mock = makeMockAsbFetch()
  const cred = { accountId: "a", accessToken: "fixture" }
  const fetchImpl = async (url, init) => {
    const response = await mock.fetchImpl(url, init)
    if (JSON.parse(init.body).method !== RPC_METHODS.ATTACH) return response
    const wire = (await response.text()).replace('"tokenUsage":{', '"tokenUsage":{"modelContextWindow":"16000",')
    return new Response(wire, { headers: response.headers })
  }
  const run = async (input) => executeProtocolRequest(parseResponsesRequest({ input, model: "gpt-6.2-sol" }), cred,
    { sessionManager: mgr, fetchImpl, warmPool: false })
  assert.equal((await run("learn window")).status, 200)
  assert.equal(mgr.getContextWindow(cred, "gpt-6.2-sol"), 16000)
  assert.equal(mgr.getContextWindow({ accountId: "b" }, "gpt-6.2-sol"), undefined)
  assert.equal(mgr.getContextWindow(cred, "another-model"), undefined)
  await run("y".repeat(100000))
  const wire = mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).at(-1).request.input.values[0].text.text
  assert.ok(wire.length < 56000)
  assert.match(wire, /truncated/)
})
