// Behaviour mirrored from openai/codex codex-rs/cloud-client: submission mode, idempotent retry,
// unary timeouts, image message limit, Attach stream recovery and explicit service tier reset.
import { testSessions } from "./helpers.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import {
  addUserMessage,
  callAsbUnary,
  executeAeonChildStream,
  fitImagesToMessageLimit,
  listLiveModels,
} from "../lib/aeon-client.mjs"
import { ADD_USER_MESSAGE_MODE_START_IF_IDLE, RPC_METHODS } from "../lib/constants.mjs"

const cred = { accessToken: "tok", accountId: "acct" }
const enc = new TextEncoder()

const ndjson = (frames, { close = true } = {}) =>
  new Response(
    new ReadableStream({
      start(ctrl) {
        for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
        if (close) ctrl.close()
      },
    }),
    { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
  )

const started = (req, turnId = "turn-1") =>
  Response.json({
    turn: { id: turnId, status: "TURN_STATUS_IN_PROGRESS" },
    admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
    clientUserMessageId: req.clientUserMessageId,
  })

const delta = (tid, d) => ({ result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: "turn-1", itemId: "m", delta: d } } } } })
const done = (tid) => ({ result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } })

async function collect(gen) {
  const out = []
  for await (const ev of gen) out.push(ev)
  return out
}

test("addUserMessage asks for StartIfIdle and retries transient failures with the same id", async () => {
  const seen = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    seen.push(body.request)
    if (seen.length === 1) return Response.json({ code: 14, message: "unavailable" }, { status: 503 })
    if (seen.length === 2) throw new TypeError("fetch failed")
    return Response.json({
      turn: { id: "turn-1" },
      admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_DUPLICATE",
      clientUserMessageId: body.request.clientUserMessageId,
    })
  }
  const res = await addUserMessage(cred, { threadId: "t", clientUserMessageId: "cum-1", input: { values: [] } }, { fetchImpl, retryDelaysMs: [1, 1] })
  assert.equal(res.turn.id, "turn-1")
  assert.equal(seen.length, 3)
  for (const r of seen) {
    assert.equal(r.mode, ADD_USER_MESSAGE_MODE_START_IF_IDLE)
    assert.equal(r.clientUserMessageId, "cum-1")
  }
})

test("addUserMessage maps a busy thread (NotIdle / steered) to HTTP 409 and does not retry 4xx", async () => {
  let n = 0
  const notIdle = async () => {
    n++
    return Response.json({ code: 9, message: "start-if-idle input was not admitted: NotIdle" }, { status: 400 })
  }
  await assert.rejects(addUserMessage(cred, { threadId: "t", clientUserMessageId: "x" }, { fetchImpl: notIdle, retryDelaysMs: [1, 1] }), (err) => {
    assert.equal(err.httpStatus, 409)
    assert.equal(err.code, "THREAD_BUSY")
    return true
  })
  assert.equal(n, 1)

  const steered = async () => Response.json({ turn: { id: "old" }, admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STEERED" })
  await assert.rejects(addUserMessage(cred, { threadId: "t", clientUserMessageId: "x" }, { fetchImpl: steered }), { httpStatus: 409 })
})

test("callAsbUnary is bounded by a timeout and listLiveModels caps the catalog size", async () => {
  const hang = (_u, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
    })
  await assert.rejects(callAsbUnary(RPC_METHODS.READ_THREAD, {}, cred, { fetchImpl: hang, timeoutMs: 20 }), (err) => {
    assert.equal(err.httpStatus, 504)
    assert.equal(err.code, "DEADLINE_EXCEEDED")
    return true
  })

  const huge = async () => new Response(JSON.stringify({ data: { values: [{ id: "x", description: "a".repeat(1024 * 1024 + 10) }] } }))
  await assert.rejects(listLiveModels(cred, { fetchImpl: huge }), /exceeded/)
})

test("fitImagesToMessageLimit drops the oldest images first and rejects a single oversized image", () => {
  const img = (n) => ({ image: { image: { url: `data:image/png;base64,${"A".repeat(n)}` } } })
  const req = { input: { values: [{ text: { text: "hi" } }, img(600), img(600), img(600)] } }
  const { dropped } = fitImagesToMessageLimit(req, 1000)
  assert.equal(dropped, 2)
  assert.ok(req.input.values[1].text.text.includes("image omitted"))
  assert.ok(req.input.values[2].text.text.includes("image omitted"))
  assert.ok(req.input.values[3].image)

  assert.throws(() => fitImagesToMessageLimit({ input: { values: [img(5000)] } }, 1500), { httpStatus: 413 })
  // Text-only messages are not subject to the image limit.
  assert.deepEqual(fitImagesToMessageLimit({ input: { values: [{ text: { text: "x".repeat(5000) } }] } }, 1500), { dropped: 0 })
})

test("a dropped Attach stream is reopened when nothing was relayed yet", async (t) => {
  let attaches = 0
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "th-r" } })
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return started(body.request)
    if (body.method === RPC_METHODS.ATTACH) {
      attaches++
      if (attaches === 1) return ndjson([]) // ends before any output
      return ndjson([delta("th-r", "po"), delta("th-r", "ng"), done("th-r")])
    }
    return Response.json({})
  }
  const events = await collect(
    executeAeonChildStream(cred, {
      inputItems: [{ text: { text: "ping" } }],
      warmPool: false,
      sessionManager: testSessions(t),
      fetchImpl,
    }),
  )
  assert.equal(attaches, 2)
  assert.ok(events.some((e) => e.type === "reattached"))
  assert.equal(events.filter((e) => e.type === "text_delta").map((e) => e.delta).join(""), "pong")
  assert.equal(events.at(-1).type, "turn_completed")
})

test("a stream that drops after output fails with 502 and interrupts the turn instead of faking success", async (t) => {
  const methods = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    methods.push(body.method)
    if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "th-d" } })
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return started(body.request)
    if (body.method === RPC_METHODS.ATTACH) return ndjson([delta("th-d", "partial")])
    return Response.json({})
  }
  await assert.rejects(
    collect(
      executeAeonChildStream(cred, {
        inputItems: [{ text: { text: "ping" } }],
        warmPool: false,
        sessionManager: testSessions(t),
        fetchImpl,
      }),
    ),
    (err) => {
      assert.equal(err.httpStatus, 502)
      assert.equal(err.code, "STREAM_LOST")
      return true
    },
  )
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(methods.includes(RPC_METHODS.INTERRUPT_TURN))
  assert.equal(methods.filter((m) => m === RPC_METHODS.ATTACH).length, 1)
})

test("a reused thread with no requested tier clears the tier explicitly", async (t) => {
  const adds = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      adds.push(body.request)
      return started(body.request)
    }
    if (body.method === RPC_METHODS.ATTACH) return ndjson([delta(body.request.threadId, "ok"), done(body.request.threadId)])
    return Response.json({})
  }
  await collect(
    executeAeonChildStream(cred, {
      threadId: "th-existing",
      inputItems: [{ text: { text: "hi" } }],
      sessionManager: testSessions(t),
      fetchImpl,
    }),
  )
  await collect(
    executeAeonChildStream(cred, {
      threadId: "th-existing",
      serviceTier: "fast",
      inputItems: [{ text: { text: "hi" } }],
      sessionManager: testSessions(t),
      fetchImpl,
    }),
  )
  assert.deepEqual(adds[0].serviceTier, { null: {} })
  assert.equal(adds[1].serviceTier.string, "fast")
})

for (const scenario of ["pending starts", "moderation", "custom settle"]) {
  test(`parallel tool collection respects ${scenario}`, async (t) => {
    const manager = testSessions(t)
    let later
    const fetchImpl = async (_url, init) => {
      const { method, request } = JSON.parse(init.body)
      if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "tools" } })
      if (method === RPC_METHODS.ADD_USER_MESSAGE) return started(request)
      if (method !== RPC_METHODS.ATTACH) return Response.json({})
      return new Response(new ReadableStream({
        start(controller) {
          const emit = (event) => controller.enqueue(enc.encode(JSON.stringify({ result: event }) + "\n"))
          const call = (id) => emit({ serverRequest: { itemToolCall: { id, params: { callId: id, turnId: "turn-1", tool: "read" } } } })
          const notify = (key, params = {}) => emit({ notification: { [key]: { params: { turnId: "turn-1", ...params } } } })
          if (scenario === "pending starts") {
            for (const id of ["1", "2"]) notify("itemStarted", { item: { dynamicToolCall: { id } } })
          }
          call("1")
          notify("turnModerationMetadata")
          // Between the fast moderation deadline and the caller's custom deadline.
          later = setTimeout(() => call("2"), 85)
        },
        cancel() { clearTimeout(later) },
      }), { headers: { "content-type": "application/x-ndjson" } })
    }
    try {
      const events = await collect(executeAeonChildStream(cred, {
        inputItems: [{ text: { text: "run" } }], fetchImpl, sessionManager: manager, warmPool: false,
        toolCallSettleMs: scenario === "pending starts" ? 5 : scenario === "custom settle" ? 180 : undefined,
      }))
      const ids = events.filter((e) => e.type === "tool_call").map((e) => e.callId)
      assert.deepEqual(ids, scenario === "moderation" ? ["1"] : ["1", "2"])
      assert.equal(events.at(-1).stopReason, "tool_calls")
    } finally {
      clearTimeout(later)
      manager.clearPendingTurn("tools", cred.accountId)
    }
  })
}

for (const method of [RPC_METHODS.ATTACH, RPC_METHODS.RESPOND_SERVER_REQUEST]) {
  test(`${method} retries transient failures with the same request and stops on auth, quota, or abort`, async (t) => {
    for (const failures of [[502, 503], [504, "deadline"], ["network"], [401], [429], ["abort"], [503, 503, 503]]) {
      const requests = []
      const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body)
        if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "retry" } })
        if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return started(body.request)
        if (body.method === method) {
          const failure = failures[requests.length]
          requests.push(body.request)
          if (failure === "abort") throw new DOMException("aborted", "AbortError")
          if (failure === "network") throw new TypeError("fetch failed")
          if (failure === "deadline") return Response.json({ code: "DEADLINE_EXCEEDED", message: "try again" })
          if (failure) return Response.json({ message: "upstream failure" }, { status: failure })
        }
        if (body.method === RPC_METHODS.ATTACH) return ndjson([done("retry")])
        return Response.json({})
      }
      const manager = testSessions(t)
      if (method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
        manager.registerPendingToolCalls({ cred, threadId: "retry", turnId: "turn-1", calls: [{ callId: "c", requestId: "r" }] })
      }
      const request = collect(executeAeonChildStream(cred, {
        inputItems: [{ text: { text: "go" } }], toolResults: [{ callId: "c", content: "done" }],
        fetchImpl, warmPool: false, sessionManager: manager, retryDelaysMs: [1, 1],
      }))
      if ([401, 429, "abort"].includes(failures[0]) || failures.length === 3) {
        await assert.rejects(request)
        assert.equal(requests.length, failures.length)
      } else {
        assert.equal((await request).at(-1).type, "turn_completed")
        assert.equal(requests.length, failures.length + 1)
      }
      assert.ok(requests.every((r) => JSON.stringify(r) === JSON.stringify(requests[0])))
    }
  })
}

for (const loss of ["idle expiry", "parked network error", "EOF during reply"]) {
  test(`pending turn reattaches exactly once on ${loss} without resubmitting any tool result`, async (t) => {
    const manager = testSessions(t, { hotAttachTtlMs: loss === "idle expiry" ? 10 : 10000 })
    const methods = []
    let hot
    const fetchImpl = async (_url, init) => {
      const { method, request } = JSON.parse(init.body)
      methods.push(method)
      if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "t" } })
      if (method === RPC_METHODS.ADD_USER_MESSAGE) return started(request)
      if (method === RPC_METHODS.ATTACH) {
        if (hot) return ndjson([delta("t", "resumed"), done("t")])
        return new Response(new ReadableStream({
          start(ctrl) {
            hot = ctrl
            ctrl.enqueue(enc.encode(JSON.stringify({ result: { serverRequest: { itemToolCall: {
              id: "r", params: { turnId: "turn-1", callId: "c", tool: "read" },
            } } } }) + "\n"))
          },
        }), { headers: { "content-type": "application/x-ndjson" } })
      }
      if (method === RPC_METHODS.RESPOND_SERVER_REQUEST && loss === "EOF during reply") hot.close()
      return Response.json({})
    }
    const opts = {
      sessionManager: manager, fetchImpl, warmPool: false, toolCallSettleMs: 5,
      inputItems: [{ text: { text: "read" } }],
    }
    // Consumers are allowed to stop as soon as they receive the completion event.
    for await (const ev of executeAeonChildStream(cred, opts)) if (ev.type === "turn_completed") break
    if (loss === "idle expiry") await new Promise((r) => setTimeout(r, 25))
    if (loss === "parked network error") hot.error(new TypeError("network connection lost"))
    const events = await collect(executeAeonChildStream(cred, { ...opts, toolResults: [{ callId: "c", content: "ok" }] }))
    assert.equal(events.find((e) => e.type === "text_delta")?.delta, "resumed")
    assert.equal(methods.filter((m) => m === RPC_METHODS.ATTACH).length, 2)
    assert.equal(methods.filter((m) => m === RPC_METHODS.RESPOND_SERVER_REQUEST).length, 1)
    assert.equal(methods.filter((m) => m === RPC_METHODS.ADD_USER_MESSAGE).length, 1)
    assert.equal(methods.filter((m) => m === RPC_METHODS.INTERRUPT_TURN).length, 0)
    assert.equal(manager.pendingTurns.size, 0)
  })
}

test("a transient NDJSON error before output recovers once and a 401 envelope fails immediately", async (t) => {
  for (const code of ["DEADLINE_EXCEEDED", "UNAUTHENTICATED"]) {
    let count = 0
    const fetchImpl = async (_url, init) => {
      const { method, request } = JSON.parse(init.body)
      if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "t" } })
      if (method === RPC_METHODS.ADD_USER_MESSAGE) return started(request)
      if (method === RPC_METHODS.ATTACH) return ndjson(++count === 1 ? [{ error: { code } }] : [done("t")])
      return Response.json({})
    }
    const request = collect(executeAeonChildStream(cred, {
      inputItems: [{ text: { text: "hello" } }], warmPool: false, fetchImpl, sessionManager: testSessions(t),
    }))
    if (code === "UNAUTHENTICATED") {
      await assert.rejects(request, { httpStatus: 401 })
      assert.equal(count, 1)
    } else {
      assert.equal((await request).at(-1).type, "turn_completed")
      assert.equal(count, 2)
    }
  }
})

test("hot Attach retains a split UTF-8 envelope and rejects a concurrent retry on the same pending turn", async (t) => {
  const manager = testSessions(t)
  const accepted = Promise.withResolvers()
  const release = Promise.withResolvers()
  const methods = []
  let hot
  const bytes = enc.encode(JSON.stringify(delta("t", "收到")) + "\n" + JSON.stringify(done("t")) + "\n")
  const split = bytes.indexOf(0xe6) + 1
  assert.ok(split > 1)
  const fetchImpl = async (_url, init) => {
    const { method, request } = JSON.parse(init.body)
    methods.push(method)
    if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "t" } })
    if (method === RPC_METHODS.ADD_USER_MESSAGE) return started(request)
    if (method === RPC_METHODS.ATTACH) return new Response(new ReadableStream({
      start(ctrl) {
        hot = ctrl
        ctrl.enqueue(enc.encode(JSON.stringify({ result: { serverRequest: { itemToolCall: {
          id: "r", params: { callId: "c", turnId: "turn-1", tool: "read" },
        } } } }) + "\n"))
        ctrl.enqueue(bytes.subarray(0, split))
      },
    }), { headers: { "content-type": "application/x-ndjson" } })
    if (method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      accepted.resolve()
      await release.promise
      hot.enqueue(bytes.subarray(split))
      hot.close()
    }
    return Response.json({})
  }
  const opts = { sessionManager: manager, fetchImpl, warmPool: false, toolCallSettleMs: 5, inputItems: [{ text: { text: "start" } }] }
  await collect(executeAeonChildStream(cred, opts))
  const continueTurn = () => collect(executeAeonChildStream(cred, { ...opts, toolResults: [{ callId: "c", content: "ok" }] }))
  const response = continueTurn()
  await accepted.promise
  try {
    await assert.rejects(continueTurn(), { httpStatus: 409 })
  } finally {
    release.resolve()
  }
  assert.equal((await response).find((ev) => ev.type === "text_delta").delta, "收到")
  for (const method of [RPC_METHODS.PREWARM, RPC_METHODS.ATTACH, RPC_METHODS.RESPOND_SERVER_REQUEST]) {
    assert.equal(methods.filter((m) => m === method).length, 1)
  }
})
