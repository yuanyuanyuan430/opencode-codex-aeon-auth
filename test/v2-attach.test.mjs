import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { AeonChildSessionManager } from "../lib/aeon/session.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"
import { executeProtocolRequest, parseChatRequest, parseResponsesRequest } from "../lib/translator.mjs"

const { PREWARM, ATTACH, ADD_USER_MESSAGE, RESUME, INTERRUPT_TURN } = RPC_METHODS
const cred = { accountId: "a", accessToken: "test" }
const encoder = new TextEncoder()
const first = [{ role: "user", content: "first question" }]
const next = [...first, { role: "assistant", content: "answer 1" }, { role: "user", content: "second question" }]

async function until(predicate) {
  const deadline = performance.now() + 2000
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "timed out waiting for idle Attach state")
    await delay(2)
  }
}

// The server only emits a reply on admission. Its Attach stays open between turns.
function fixture(t, config) {
  const manager = new AeonChildSessionManager(config)
  t.after(() => manager.destroy())
  const calls = []
  const streams = new Map()
  const hooks = {}
  let threadCount = 0
  let turnCount = 0
  const fetchImpl = async (_url, init) => {
    const { method, request } = JSON.parse(init.body)
    const { threadId } = request
    calls.push({ method, request })
    if (method === PREWARM) return Response.json({ thread: { id: `th-${++threadCount}` } })
    if (method === ATTACH) {
      const reader = { signal: init.signal, cancels: 0 }
      const body = new ReadableStream({
        start(ctrl) { reader.controller = ctrl },
        cancel() { reader.cancels++ },
      })
      reader.emit = (notification) => reader.controller.enqueue(encoder.encode(JSON.stringify({ result: { notification } }) + "\n"))
      streams.set(threadId, reader)
      const response = new Response(body, { headers: { "content-type": "application/x-ndjson" } })
      return await hooks.attach?.(threadId, reader, response) ?? response
    }
    if (method === ADD_USER_MESSAGE) {
      const turnId = `turn-${++turnCount}`
      const reader = streams.get(threadId)
      const intercepted = await hooks.add?.(threadId, reader, turnId)
      if (intercepted) return intercepted
      reply(reader, turnId, `answer ${turnCount}`)
      return Response.json({ turn: { id: turnId } })
    }
    return Response.json({})
  }
  const run = (messages, { stream = false, warmPool = false, signal } = {}) => executeProtocolRequest(
    parseChatRequest({ model: "gpt-6.2-sol", messages, stream }), cred, { sessionManager: manager, fetchImpl, warmPool, signal },
  )
  const methods = (threadId) => calls.filter((c) => !threadId || c.request.threadId === threadId).map((c) => c.method)
  return { manager, streams, hooks, calls, run, methods, fetchImpl }
}

function reply(reader, turnId, text) {
  reader.emit({ itemAgentMessageDelta: { params: { turnId, delta: text } } })
  reader.emit({ turnCompleted: { params: { turn: { id: turnId, status: "TURN_STATUS_COMPLETED" } } } })
}

async function content(response) {
  const json = await response.json()
  assert.equal(response.status, 200, JSON.stringify(json.error))
  return json.choices[0].message.content
}

test("completed JSON and SSE turns transfer the same Attach and submit only the new input", async (t) => {
  const { manager, streams, run, methods, calls } = fixture(t)
  const origin = new AbortController()
  assert.equal(await content(await run(first, { signal: origin.signal })), "answer 1")
  origin.abort()
  const reader = streams.get("th-1")
  assert.equal(reader.signal.aborted, false)
  // Stale envelopes arriving between requests must not appear in the next answer.
  reply(reader, "turn-1", "old text")
  const sse = await (await run(next, { stream: true })).text()
  assert.match(sse, /answer 2/)
  assert.doesNotMatch(sse, /old text/)
  assert.equal(await content(await run([...next, { role: "assistant", content: "answer 2" }, { role: "user", content: "third question" }])), "answer 3")
  assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, ADD_USER_MESSAGE])
  assert.deepEqual(calls.slice(-2).map((c) => c.request.input.values[0].text.text), ["second question", "third question"])
  assert.equal(manager.metrics.convReuseHits, 2)
  assert.equal(manager.metrics.convHotAttachHits, 2)
  assert.equal(manager.metrics.hotAttachHits, 2)
  assert.equal(manager.convThreads.size, 1)
  manager.destroy()
  assert.equal(reader.cancels, 1)
})

for (const loss of ["EOF", "network error", "idle TTL", "queued frames then EOF"]) {
  test(`conversation keeps its thread ID and resumes before submitting after ${loss}`, async (t) => {
    const { manager, streams, run, methods } = fixture(t, { hotAttachTtlMs: loss === "idle TTL" ? 20 : 100_000 })
    await content(await run(first))
    const reader = streams.get("th-1")
    if (loss === "queued frames then EOF") {
      reply(reader, "turn-1", "already completed")
      reader.controller.close()
    }
    if (loss === "EOF") reader.controller.close()
    if (loss === "network error") reader.controller.error(new TypeError("connection lost"))
    await until(() => reader.signal.aborted)
    assert.equal(manager.convThreads.size, 1)
    assert.equal(await content(await run(next)), "answer 2")
    assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, RESUME, ATTACH, ADD_USER_MESSAGE])
    assert.equal(manager.metrics.convReuseHits, 1)
    assert.equal(manager.metrics.convHotAttachHits, 0)
  })
}

for (const loss of ["healthy", "idle TTL", "header error", "RPC error envelope"]) {
  test(`standby checkout retains the prewarmed thread after pre-attach (${loss})`, async (t) => {
    const { manager, streams, hooks, run, methods } = fixture(t, { standbyHotAttachTtlMs: loss === "idle TTL" ? 20 : 75_000 })
    hooks.attach = (threadId, reader) => {
      if (threadId !== "th-2") return
      if (loss === "header error") return Response.json({ message: "unavailable" }, { status: 503 })
      if (loss === "RPC error envelope") reader.controller.enqueue(encoder.encode('{"error":{"code":"UNAVAILABLE"}}\n'))
    }
    await content(await run(first, { warmPool: true }))
    await until(() => streams.has("th-2") && !manager.standby[0].openController)
    if (loss === "idle TTL" || loss === "RPC error envelope") await until(() => streams.get("th-2").signal.aborted)
    delete hooks.attach
    assert.equal(await content(await run([{ role: "user", content: "unrelated" }], { warmPool: true })), "answer 2")
    const expected = loss === "healthy" ? [ATTACH, ADD_USER_MESSAGE] : [ATTACH, ATTACH, ADD_USER_MESSAGE]
    assert.deepEqual(methods("th-2"), expected)
    assert.equal(manager.metrics.standbyHits, 1)
    assert.equal(manager.metrics.standbyHotAttachHits, Number(loss === "healthy"))
    assert.equal(manager.metrics.hotAttachHits, Number(loss === "healthy"))
  })
}

for (const recover of [true, false]) {
  test(`hot stream lost during admission reattaches once, recovery ${recover ? "succeeds" : "fails"} without a second submit`, async (t) => {
    const { manager, hooks, run, methods } = fixture(t)
    await content(await run(first))
    hooks.add = (_tid, reader, turnId) => {
      reader.controller.close()
      return Response.json({ turn: { id: turnId } })
    }
    hooks.attach = (_tid, reader) => {
      if (recover) reply(reader, "turn-2", "recovered answer")
      else reader.controller.close()
    }
    const response = await run(next)
    if (recover) assert.equal(await content(response), "recovered answer")
    else {
      assert.equal(response.status, 502)
      assert.equal((await response.json()).error.code, "STREAM_LOST")
      assert.equal(manager.convThreads.size, 0)
    }
    const expected = [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, ATTACH]
    if (!recover) expected.push(INTERRUPT_TURN)
    assert.deepEqual(methods(), expected)
  })
}

test("a definitively rejected hot admission falls back with the full conversation", async (t) => {
  const { manager, streams, hooks, run, methods, calls } = fixture(t)
  await content(await run(first))
  hooks.add = (tid) => tid === "th-1" ? Response.json({ message: "unknown thread" }, { status: 400 }) : null
  assert.equal(await content(await run(next)), "answer 3")
  assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, PREWARM, ATTACH, ADD_USER_MESSAGE])
  assert.equal(streams.get("th-1").cancels, 1)
  assert.match(calls.at(-1).request.input.values[0].text.text, /first question/)
  assert.equal([...manager.convThreads.values()][0].threadId, "th-2")
})

test("destroy aborts outstanding opens, releases idle readers and timers, and blocks late refills", async (t) => {
  const { manager, streams, hooks, run, fetchImpl } = fixture(t, { maxStandby: 3 })
  await content(await run(first, { warmPool: true }))
  await until(() => manager.standby[0]?.attach)
  let pendingClosed = 0, interrupts = 0
  const parked = manager.registerPendingToolCalls({
    cred, threadId: "tool-thread", turnId: "p", calls: [{ callId: "c", requestId: "r" }],
    attach: { close() { pendingClosed++ } }, interrupt() { interrupts++ },
  })
  const opening = Promise.withResolvers()
  hooks.attach = (_tid, _reader, response) => opening.promise.then(() => response)
  manager._replenishAsync(cred, { model: "other-model", fetchImpl })
  await until(() => streams.has("th-3"))
  const refill = Promise.withResolvers()
  manager._replenishAsync(cred, { model: "late-model", fetchImpl: () => refill.promise })
  const slots = [...manager.standby, ...manager.convThreads.values(), parked]
  manager.destroy()
  manager.destroy()
  opening.resolve()
  refill.resolve(Response.json({ thread: { id: "too-late" } }))
  await until(() => streams.get("th-3").cancels === 1)
  assert.deepEqual([...streams.values()].map((reader) => reader.cancels), [1, 1, 1])
  assert.equal(pendingClosed, 1)
  assert.equal(interrupts, 1)
  for (const slot of slots) {
    assert.equal(slot.hotTimer, null)
    assert.equal(slot.attach, null)
  }
  assert.equal(manager.standby.length, 0)
  for (const map of [manager.convThreads, manager.chains, manager.pendingTurns, manager.pendingByCallId, manager.replenishing, manager.activeThreadIds]) {
    assert.equal(map.size, 0)
  }
})

test("replacement, eviction, release and pending checkout observe single ownership", () => {
  const manager = new AeonChildSessionManager({ maxConvThreads: 1 })
  const closed = []
  const save = (prefix, threadId) => manager.saveConversationThread(prefix, {
    accountId: cred.accountId, threadId, attach: { close() { closed.push(threadId) } },
  })
  try {
    save("prefix", "first")
    save("prefix", "second")
    save("updated", "second")
    save("new", "third")
    assert.deepEqual(closed, ["first", "second", "second"])
    const checkout = manager.checkoutConversationThread(cred, "new")
    assert.ok(checkout.attach)
    assert.equal(manager.checkoutConversationThread(cred, "new"), null)
    manager.releaseConversationThread("new", { checkedOut: checkout, accountId: cred.accountId, drop: true })
    const attach = { close() { closed.push("pending") } }
    const pending = manager.registerPendingToolCalls({ cred, threadId: "p", calls: [{ requestId: "r", callId: "c" }], attach })
    assert.equal(manager.takePendingAttach(pending), attach)
    attach.close()
    manager.clearPendingTurn("p", cred.accountId, { completed: true })
    assert.equal(manager.metrics.hotAttachHits, 2)
    assert.equal(manager.metrics.convHotAttachHits, 1)
  } finally {
    manager.destroy()
  }
  assert.deepEqual(closed, ["first", "second", "second", "third", "pending"])
})

test("standby checkout cancels a pending background open and immediately attaches in the foreground", async (t) => {
  const { manager, streams, hooks, run, methods } = fixture(t)
  const open = Promise.withResolvers()
  let backgroundReader
  hooks.attach = (tid, reader, response) => {
    if (tid === "th-2" && !backgroundReader) {
      backgroundReader = reader
      return open.promise.then(() => response)
    }
  }
  await content(await run(first, { warmPool: true }))
  await until(() => backgroundReader)
  try {
    assert.equal(await content(await run([{ role: "user", content: "independent" }], { warmPool: true })), "answer 2")
    assert.equal(backgroundReader.signal.aborted, true)
    assert.equal(manager.metrics.standbyHotAttachHits, 0)
    assert.deepEqual(methods("th-2"), [ATTACH, ATTACH, ADD_USER_MESSAGE])
  } finally {
    open.resolve()
  }
  await until(() => backgroundReader.cancels === 1)
  assert.equal(streams.get("th-2").signal.aborted, false)
})

test("cancelling an SSE response checked out from the hot conversation interrupts only its admitted turn", async (t) => {
  const { manager, streams, hooks, run, methods } = fixture(t)
  await content(await run(first))
  hooks.add = (_tid, reader, turnId) => {
    reader.emit({ itemAgentMessageDelta: { params: { turnId, delta: "partial" } } })
    return Response.json({ turn: { id: turnId } })
  }
  const response = await run(next, { stream: true })
  const reader = response.body.getReader()
  assert.ok((await reader.read()).value)
  await reader.cancel()
  assert.equal(streams.get("th-1").cancels, 1)
  assert.equal(manager.convThreads.size, 0)
  assert.equal(manager.activeThreadIds.size, 0)
  assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, INTERRUPT_TURN])
})

test("admitted standby turn recovers from a dropped pre-attach without replaying the user message", async (t) => {
  const { manager, hooks, run, methods } = fixture(t)
  await content(await run(first, { warmPool: true }))
  await until(() => manager.standby[0]?.attach)
  hooks.add = (_tid, reader, turnId) => {
    reader.controller.error(new TypeError("disconnected after submit"))
    return Response.json({ turn: { id: turnId } })
  }
  hooks.attach = (tid, reader) => {
    if (tid === "th-2") reply(reader, "turn-2", "recovered standby")
  }
  assert.equal(await content(await run([{ role: "user", content: "independent" }], { warmPool: true })), "recovered standby")
  assert.deepEqual(methods("th-2"), [ATTACH, ADD_USER_MESSAGE, ATTACH])
  assert.equal(manager.metrics.standbyHotAttachHits, 1)
})

test("session managers initialize shared counters once and preserve accumulated hits", () => {
  const shared = {}
  const first = new AeonChildSessionManager({ metrics: shared })
  for (const key of ["hotAttachHits", "convHotAttachHits", "standbyHits", "standbyHotAttachHits", "convReuseHits", "overflowRecoveries"]) {
    assert.equal(first.metrics[key], 0)
  }
  shared.overflowRecoveries = 3
  const second = new AeonChildSessionManager({ metrics: shared })
  first.destroy()
  second.destroy()
  assert.equal(second.metrics, shared)
  assert.equal(shared.overflowRecoveries, 3)
})

test("a hot subscription whose worker needs resume retries the identical admission on that thread", async (t) => {
  const { hooks, run, methods, calls } = fixture(t)
  await content(await run(first))
  hooks.add = () => {
    delete hooks.add
    return Response.json({ message: "thread is not loaded; resume required" }, { status: 400 })
  }
  assert.equal(await content(await run(next)), "answer 3")
  assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, RESUME, ATTACH, ADD_USER_MESSAGE])
  const submitted = calls.filter((c) => c.method === ADD_USER_MESSAGE)
  assert.deepEqual(submitted[1].request, submitted[2].request)
})

test("incremental Responses follow-ups reuse one reader and send only each new turn", async (t) => {
  const { manager, streams, methods, calls, fetchImpl } = fixture(t)
  const run = async (input, previous_response_id) => {
    const res = await executeProtocolRequest(parseResponsesRequest({ input, previous_response_id }), cred, {
      sessionManager: manager, fetchImpl, warmPool: false,
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body.error))
    assert.equal(body.status, "completed")
    return body
  }
  const first = await run("one")
  const second = await run("two", first.id)
  const third = await run("three", second.id)
  assert.equal(third.output_text, "answer 3")
  assert.deepEqual(methods(), [PREWARM, ATTACH, ADD_USER_MESSAGE, ADD_USER_MESSAGE, ADD_USER_MESSAGE])
  assert.deepEqual(calls.filter((c) => c.method === ADD_USER_MESSAGE).map((c) => c.request.input.values[0].text.text),
    ["one", "two", "three"])
  assert.equal(manager.metrics.chainHotAttachHits, 2)
  assert.equal(manager.activeThreadIds.size, 0)
  assert.equal(manager.convThreads.size, 1)
  streams.get("th-1").controller.close()
  await until(() => streams.get("th-1").signal.aborted)
  assert.equal((await run("four", third.id)).output_text, "answer 4")
  assert.deepEqual(methods().slice(-3), [RESUME, ATTACH, ADD_USER_MESSAGE])
})

test("an incremental chain cannot borrow a different thread's content-matched reader", async (t) => {
  const { manager, methods, streams, fetchImpl, hooks } = fixture(t)
  hooks.add = (_threadId, reader, turnId) => {
    reply(reader, turnId, "same reply")
    return Response.json({ turn: { id: turnId } })
  }
  const run = async (input, previous_response_id) => {
    const res = await executeProtocolRequest(parseResponsesRequest({ input, previous_response_id }), cred, {
      sessionManager: manager, fetchImpl, warmPool: false,
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const a = await run("same")
  const b = await run("same")
  // Identical inputs and output replace the indexed reader with a different thread.
  assert.equal(manager.getChain(a.id, cred.accountId).attachKey, manager.getChain(b.id, cred.accountId).attachKey)
  const secondReader = streams.get("th-2")
  await run("continue first", a.id)
  assert.deepEqual(methods("th-1"), [ATTACH, ADD_USER_MESSAGE, RESUME, ATTACH, ADD_USER_MESSAGE])
  assert.deepEqual(methods("th-2"), [ATTACH, ADD_USER_MESSAGE])
  assert.equal(secondReader.signal.aborted, false)
})

test("simultaneous branches fork from the same reply without importing the other branch", async (t) => {
  const { manager, fetchImpl, calls, hooks } = fixture(t)
  const run = async (input, previous_response_id) => {
    const res = await executeProtocolRequest(parseResponsesRequest({ input, previous_response_id }), cred, {
      sessionManager: manager, fetchImpl, warmPool: false,
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    return body
  }
  const a = await run("original")
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  hooks.add = async (threadId, reader, turnId) => {
    if (threadId !== "th-1") return
    entered.resolve()
    await release.promise
    reply(reader, turnId, "first branch only")
    return Response.json({ turn: { id: turnId } })
  }
  const branch = run("first branch question", a.id)
  try {
    await entered.promise
    await run("second branch question", a.id)
  } finally {
    release.resolve()
  }
  await branch
  await run("third branch question", a.id)
  const submissions = calls.filter((c) => c.method === ADD_USER_MESSAGE)
  assert.deepEqual(submissions.map((c) => c.request.threadId), ["th-1", "th-1", "th-2", "th-3"])
  for (const [index, label] of [[2, "second"], [3, "third"]]) {
    const replay = submissions[index].request.input.values[0].text.text
    assert.match(replay, /original[\s\S]*answer 1/)
    assert.match(replay, new RegExp(label + " branch question"))
    assert.doesNotMatch(replay, /first branch/)
  }
  assert.equal(manager.activeThreadIds.size, 0)
})

test("forked Responses preserve all in-window turns and the original image", async (t) => {
  const { manager, fetchImpl, calls } = fixture(t)
  const run = async (input, previous_response_id) => {
    const res = await executeProtocolRequest(parseResponsesRequest({ input, previous_response_id }), cred, {
      sessionManager: manager, fetchImpl, warmPool: false,
    })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body.error))
    return body
  }
  const url = "https://example.invalid/original-fixture.png"
  const fullDetail = "x".repeat(5300) + " exact-detail-at-the-end"
  let previous = await run([{ role: "user", content: [{ type: "input_text", text: fullDetail },
    { type: "input_image", image_url: url }] }])
  for (let i = 2; i <= 9; i++) previous = await run(`message-${i}-marker`, previous.id)
  const latestId = previous.id
  await run("original branch follow-up", latestId)
  await run("independent branch", latestId)
  const add = calls.filter((c) => c.method === ADD_USER_MESSAGE).at(-1).request
  const wire = JSON.stringify(add.input.values)
  assert.equal(add.threadId, "th-2")
  assert.ok(wire.includes(fullDetail))
  assert.ok(wire.includes(url))
  for (let i = 2; i <= 9; i++) assert.ok(wire.includes(`message-${i}-marker`))
  assert.doesNotMatch(wire, /original branch follow-up/)
  assert.match(wire, /independent branch/)
})

test("an uncached history may continue live but never creates a partial replay snapshot", async (t) => {
  const { manager, fetchImpl, streams, calls } = fixture(t, { maxReplayBytes: 1024 })
  const run = async (input, previous_response_id) => {
    const res = await executeProtocolRequest(parseResponsesRequest({ input, previous_response_id }), cred, {
      sessionManager: manager, fetchImpl, warmPool: false,
    })
    return { status: res.status, body: await res.json() }
  }
  const initial = await run("x".repeat(1500))
  assert.equal(initial.status, 200)
  assert.equal(manager.getChain(initial.body.id, cred.accountId).replayTurns, undefined)
  const next = await run("live suffix", initial.body.id)
  assert.equal(next.status, 200)
  assert.equal(manager.getChain(next.body.id, cred.accountId).replayTurns, undefined)
  // Even while a different branch may be live, the original prefix is gone.
  const branch = await run("old branch", initial.body.id)
  assert.equal(branch.status, 404)
  assert.equal(branch.body.error.code, "previous_response_not_found")
  // A stale latest chain without replay must also fail instead of sending just the suffix.
  manager.invalidateThreadChains("th-1", cred.accountId)
  streams.get("th-1").controller.close()
  const stale = await run("stale suffix", next.body.id)
  assert.equal(stale.status, 404)
  assert.equal(calls.filter((c) => c.method === ADD_USER_MESSAGE).length, 2)
})
