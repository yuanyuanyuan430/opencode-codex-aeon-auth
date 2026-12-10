import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createGatewayServer, GatewayStateStore } from "../gateway.mjs"
import { CodexAeonPlugin } from "../index.mjs"
import { executeProtocolRequest, parseChatRequest } from "../lib/translator.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"
import { makeMockAsbFetch } from "./helpers.mjs"

const adminKey = "fixture-admin-key"
const payload = { model: "gpt-6.2-astra", input: "hello" }
const failure = (status) => Response.json({ error: { message: `fixture ${status}` } }, { status })

async function gateway(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeon-v2-gateway-"))
  const statePath = path.join(dir, "state.json")
  const { server, store } = await createGatewayServer({ statePath, apiKey: adminKey, allowLocalFallback: false, ...options })
  const close = async () => {
    if (!server.listening) return
    await new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections?.()
    })
  }
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }) })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = (url, key = adminKey) => fetch(base + url, { headers: key ? { "x-api-key": key } : {} })
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: "POST", headers: { "x-api-key": adminKey, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  })
  const add = (label) => store.upsertAccount({ label, auth: { access: `fixture-${label}`, metadata: { accountId: label } } })
  return { add, base, close, get, post, statePath, store, stats: () => get("/api/stats").then((r) => r.json()) }
}

function plugin(respond) {
  return async () => ({ auth: { loader: async (getAuth) => ({
    fetch: async (url, init) => respond((await getAuth())?.metadata?.accountId, init, url),
  }) } })
}

test("default routing tries healthy accounts once, records each handoff and counts one client request", async (t) => {
  const codes = { a: 401, b: 429, c: 502, d: 503, e: 504 }
  const calls = [], cancelled = []
  const gw = await gateway(t, { pluginFactory: plugin((id, init) => {
    calls.push(id)
    assert.deepEqual(JSON.parse(init.body), payload)
    assert.equal(init.headers.get("x-codex-service-tier"), "fast")
    assert.equal(init.headers.get("x-api-key"), null)
    assert.equal(init.headers.get("authorization"), null)
    if (id === "d") throw Object.assign(new Error("overloaded"), { httpStatus: 503 })
    if (codes[id]) return new Response(new ReadableStream({ cancel() { cancelled.push(id) } }), {
      status: codes[id], headers: { "x-failed": "unused" },
    })
    return Response.json({ usage: { input_tokens: 80, input_tokens_details: { cached_tokens: 20 }, output_tokens: 3 } })
  }) })
  const disabled = gw.add("disabled")
  gw.store.updateAccount(disabled.id, { enabled: false })
  // Ensure configured default (a) runs first even when it was imported after b.
  const entries = Object.fromEntries(["b", "a", "c", "d", "e", "f"].map((id) => [id, gw.add(id)]))
  gw.store.updateAccount(entries.a.id, { isDefault: true })
  const started = Date.now()
  const send = () => gw.post("/responses", payload, { "x-codex-service-tier": "fast" })
  const res = await send()
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-failed"), null)
  assert.equal((await res.json()).usage.input_tokens, 80)
  assert.deepEqual(calls, ["a", "b", "c", "d", "e", "f"])
  assert.deepEqual(cancelled, ["a", "b", "c", "e"])
  const { stats, accounts } = await gw.stats()
  assert.equal(stats.totalRequests, 1)
  assert.equal(stats.successRequests, 1)
  assert.equal(stats.errorRequests, 0)
  assert.equal(stats.byModel[payload.model].requests, 1)
  assert.equal(stats.failoverCount, 5)
  assert.equal(stats.recent[0].accountId, entries.f.id)
  assert.equal(stats.recent[0].failoverCount, 5)
  assert.ok(stats.recent[0].requestId)
  assert.ok(stats.errorLogs.every((entry) => entry.requestId === stats.recent[0].requestId))
  assert.equal(stats.cacheHitRate, 0.25)
  assert.deepEqual(stats.errorLogs.map((e) => [e.accountLabel, e.status, e.failoverToAccountLabel]), [
    ["e", 504, "f"], ["d", 503, "e"], ["c", 502, "d"], ["b", 429, "c"], ["a", 401, "b"],
  ])
  for (const [label, status] of Object.entries(codes)) {
    const a = accounts.find((acct) => acct.label === label)
    assert.equal(a.stats.totalRequests, 1)
    assert.equal(a.stats.errorRequests, 1)
    assert.equal(a.cooldown.status, status)
    const duration = status === 401 ? 300_000 : status === 429 ? 60_000 : 30_000
    assert.ok(a.cooldown.until >= started + duration && a.cooldown.until <= Date.now() + duration)
  }
  assert.equal(accounts.find((a) => a.label === "f").stats.inputTokens, 80)
  assert.equal(accounts.find((a) => a.id === disabled.id).stats.totalRequests, 0)
  assert.equal(new GatewayStateStore(gw.statePath).state.stats.failoverCount, 5)
  calls.length = 0
  await (await send()).json()
  assert.deepEqual(calls, ["f"])
  assert.equal((await gw.stats()).stats.failoverCount, 5)
})

test("exhaustion preserves the last upstream error, observes cooldown and restores default priority after expiry", async (t) => {
  const calls = []
  let recovered = false
  const gw = await gateway(t, { pluginFactory: plugin((id) => {
    calls.push(id)
    if (recovered) return Response.json({ id })
    return id === "first" ? failure(503) : Response.json({ error: { code: "quota", message: "last account limited" } }, {
      status: 429, headers: { "Retry-After": "11" },
    })
  }) })
  gw.add("first")
  const second = gw.add("second")
  const request = () => gw.post("/v1/responses", payload)
  const last = await request()
  assert.equal(last.status, 429)
  assert.equal(last.headers.get("retry-after"), "11")
  assert.equal((await last.json()).error.code, "quota")
  const waiting = await request()
  assert.equal(waiting.status, 503)
  assert.ok(Number(waiting.headers.get("retry-after")) > 0)
  assert.equal((await waiting.json()).error.code, "accounts_cooling_down")
  assert.deepEqual(calls, ["first", "second"])
  const { stats } = await gw.stats()
  assert.equal(stats.totalRequests, 2)
  assert.equal(stats.errorRequests, 2)
  assert.equal(stats.failoverCount, 1)
  assert.equal(stats.errorLogs.find((e) => e.errorCode === "quota").accountId, second.id)
  recovered = true
  // Exercise the exact expiry boundary without waiting 30 seconds or creating a cooldown timer.
  const now = Date.now
  const first = (await gw.stats()).accounts.find((a) => a.label === "first")
  try {
    Date.now = () => first.cooldown.until
    assert.deepEqual(await (await request()).json(), { id: "first" })
  } finally { Date.now = now }
  assert.deepEqual(calls, ["first", "second", "first"])
})

test("dedicated keys and explicit selectors keep their single account even during cooldown or a spoofed selector", async (t) => {
  const calls = []
  const gw = await gateway(t, { pluginFactory: plugin((id) => {
    calls.push(id)
    return id === "first" ? failure(401) : Response.json({ id })
  }) })
  const first = gw.add("first"), second = gw.add("second")
  assert.equal((await (await gw.post("/responses", payload)).json()).id, "second")
  for (const headers of [
    { "x-api-key": first.callerKey, "x-account-id": second.id },
    { "x-account-id": first.id },
  ]) {
    const failed = await gw.post("/responses", payload, headers)
    assert.equal(failed.status, 401)
    assert.equal((await failed.json()).error.message, "fixture 401")
  }
  assert.equal((await gw.post("/responses", payload, { "x-account-id": "missing" })).status, 404)
  gw.store.updateAccount(first.id, { enabled: false })
  assert.equal((await gw.post("/responses", payload, { "x-api-key": first.callerKey })).status, 403)
  assert.deepEqual(calls, ["first", "second", "first", "first"])
  assert.equal((await gw.stats()).stats.failoverCount, 1)
})

test("other HTTP errors bypass failover and leave default route eligible", async (t) => {
  const calls = []
  let status
  const gw = await gateway(t, { pluginFactory: plugin((id) => { calls.push(id); return failure(status) }) })
  gw.add("primary"); gw.add("secondary")
  for (status of [400, 403, 404, 409, 500]) {
    const res = await gw.post("/responses", payload)
    assert.equal(res.status, status)
    await res.json()
  }
  const { stats, accounts } = await gw.stats()
  assert.deepEqual(calls, Array(5).fill("primary"))
  assert.equal(stats.failoverCount, 0)
  assert.equal(stats.errorRequests, 5)
  assert.ok(accounts.every((a) => a.cooldown === null))
})

test("non-streaming errors after visible output and committed SSE errors never replay on another account", async (t) => {
  const calls = []
  const mock = makeMockAsbFetch()
  const gw = await gateway(t, { fetchImpl: async (url, init) => {
    const { method } = JSON.parse(init.body)
    const account = new Headers(init.headers).get("chatgpt-account-id")
    if (method === RPC_METHODS.ADD_USER_MESSAGE) calls.push(account)
    if (method !== RPC_METHODS.ATTACH) return mock.fetchImpl(url, init)
    const frames = [
      { itemAgentMessageDelta: { params: { turnId: "turn-1", delta: "visible reply" } } },
      { turnCompleted: { params: { turn: { id: "turn-1", error: { message: "overloaded", code: "SERVER_OVERLOADED" } } } } },
    ]
    return new Response(frames.map((notification) => JSON.stringify({ result: { notification } }) + "\n").join(""), {
      headers: { "content-type": "application/x-ndjson" },
    })
  } })
  gw.add("first"); gw.add("second")
  gw.store.updateOptions({ warm_thread_pool: false })
  const jsonRes = await gw.post("/v1/responses", payload)
  assert.equal(jsonRes.status, 503)
  assert.match((await jsonRes.json()).error.message, /overloaded/)
  const streamRes = await gw.post("/v1/responses", { ...payload, stream: true })
  assert.equal(streamRes.status, 200)
  const stream = await streamRes.text()
  assert.match(stream, /visible reply/)
  assert.match(stream, /overloaded/)
  assert.deepEqual(calls, ["first", "first"])
  const { stats, accounts } = await gw.stats()
  assert.equal(stats.failoverCount, 0)
  assert.equal(stats.ttftSamples, 2)
  assert.equal(stats.errorRequests, 2)
  assert.ok(accounts.every((a) => a.cooldown === null))
})

test("both stats endpoints require admin credentials, report the same live counters and support reset", async (t) => {
  let manager
  const gw = await gateway(t, { pluginFactory: async ({ sessionManager }) => {
    manager = sessionManager
    return { auth: {} }
  } })
  const a = gw.add("primary")
  const metrics = { hotAttachHits: 7, convHotAttachHits: 3, standbyHits: 6, standbyHotAttachHits: 2, convReuseHits: 5,
    overflowRecoveries: 4, ttftTotalMs: 90, ttftSamples: 2 }
  Object.assign(manager.metrics, metrics)
  const login = await gw.post("/ui/login", { apiKey: adminKey })
  const cookie = login.headers.get("set-cookie").split(";")[0]
  await login.json()
  for (const url of ["/admin/stats", "/api/stats"]) {
    assert.equal((await gw.get(url, "")).status, 401)
    assert.equal((await gw.get(url, a.callerKey)).status, 403)
    const session = await fetch(gw.base + url, { headers: { cookie } })
    assert.equal(session.status, 200)
    const data = await session.json()
    for (const [k, v] of Object.entries(metrics)) assert.equal(data.stats[k], v)
    assert.equal(data.stats.avgTtftMs, 45)
    assert.equal(data.stats.cacheHitRate, 0)
    assert.deepEqual(data, await (await gw.get(url)).json())
  }
  assert.equal((await gw.post("/admin/stats/reset", {})).status, 200)
  const { stats } = await gw.stats()
  for (const key of [...Object.keys(metrics), "avgTtftMs", "cacheHitRate"]) assert.equal(stats[key], 0)
})

test("real plugin fails over on preflight, counts measured usage on large replies, and scopes sessions to each server", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["x".repeat(1024 * 1024 + 128)] })
  const contexts = [], calls = []
  const opts = {
    pluginFactory: async (params) => { contexts.push(params.sessionManager); return CodexAeonPlugin(params) },
    fetchImpl: async (url, init) => {
      const id = new Headers(init.headers).get("chatgpt-account-id")
      if (JSON.parse(init.body).method === RPC_METHODS.PREWARM) {
        calls.push(id)
        if (id === "bad") return failure(401)
      }
      return mock.fetchImpl(url, init)
    },
  }
  const gw = await gateway(t, opts)
  gw.add("bad"); gw.add("good")
  gw.store.updateOptions({ warm_thread_pool: false })
  const res = await gw.post("/v1/responses", payload)
  assert.equal(res.status, 200)
  assert.ok((await res.json()).output_text.length > 1024 * 1024)
  assert.deepEqual(calls, ["bad", "good"])
  const manager = contexts[0]
  assert.equal(new Set(contexts).size, 3)
  assert.ok(contexts.every((m) => m.metrics === manager.metrics))
  const { stats } = await gw.stats()
  assert.equal(stats.inputTokens, 100)
  assert.equal(stats.cacheHitRate, 0.2)
  assert.equal(stats.ttftSamples, 1)
  assert.equal(stats.avgTtftMs, stats.ttftTotalMs)
  assert.equal(stats.failoverCount, 1)
  const other = await gateway(t, opts)
  const otherManager = contexts.at(-1)
  assert.notEqual(otherManager, manager)
  assert.equal((await other.stats()).stats.ttftSamples, 0)
  await gw.close()
  assert.ok(contexts.slice(0, 3).every((m) => m.lifetime.signal.aborted))
  assert.equal(otherManager.lifetime.signal.aborted, false)
})

test("cache hit rate excludes projected usage from both JSON and SSE replies", async (t) => {
  const estimates = { metadata: { usage_estimated: true }, usage: { input_tokens: 900, output_tokens: 100 } }
  const gw = await gateway(t, { pluginFactory: plugin((_id, init) => {
    const { stream, input } = JSON.parse(init.body)
    if (stream) return new Response(`data: ${JSON.stringify({ response: estimates })}\n\n`, { headers: { "content-type": "text/event-stream" } })
    if (input === "estimated") return Response.json(estimates)
    return Response.json({ usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 6 } } })
  }) })
  gw.add("account")
  for (const opts of [{}, { input: "estimated" }, { stream: true }]) await (await gw.post("/responses", { ...payload, ...opts })).text()
  const { stats } = await gw.stats()
  assert.equal(stats.successRequests, 3)
  assert.equal(stats.inputTokens, 10)
  assert.equal(stats.cachedInputTokens, 6)
  assert.equal(stats.cacheHitRate, 0.6)
})


test("dedicated keys with the same upstream account cannot check out each other's conversation", async (t) => {
  const mock = makeMockAsbFetch()
  const gw = await gateway(t, { fetchImpl: mock.fetchImpl })
  const first = gw.add("same"), second = gw.add("same")
  gw.store.updateOptions({ warm_thread_pool: false })
  const ask = (key, input) => gw.post("/v1/responses", { input }, { "x-api-key": key }).then((r) => r.json())
  const firstReply = await ask(first.callerKey, "private question")
  assert.equal(firstReply.output_text, "PONG")
  const history = [{ role: "user", content: "private question" }, { role: "assistant", content: "PONG" }, { role: "user", content: "again" }]
  assert.equal((await ask(second.callerKey, history)).output_text, "PONG")
  assert.equal((await gw.stats()).stats.convReuseHits, 0)
  assert.equal((await ask(first.callerKey, history)).output_text, "PONG")
  assert.equal((await gw.stats()).stats.convReuseHits, 1)
  const threads = mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).map((c) => c.request.threadId)
  assert.deepEqual(threads, ["thread-aeon-child-1", "thread-aeon-child-2", "thread-aeon-child-1"])
})

test("a UI session may fail over on its default route while an explicit selection stays pinned", async (t) => {
  const calls = []
  const gw = await gateway(t, { pluginFactory: plugin((id) => {
    calls.push(id)
    return id === "primary" ? failure(503) : Response.json({ id })
  }) })
  const primary = gw.add("primary")
  gw.add("secondary")
  const login = await gw.post("/ui/login", { apiKey: adminKey })
  const cookie = login.headers.get("set-cookie").split(";")[0]
  const { csrfToken } = await login.json()
  const request = (headers) => fetch(gw.base + "/v1/responses", {
    method: "POST", headers: { cookie, "x-csrf-token": csrfToken, ...headers }, body: JSON.stringify(payload),
  })
  assert.equal((await (await request({})).json()).id, "secondary")
  const pinned = await request({ "x-account-id": primary.id })
  assert.equal(pinned.status, 503)
  await pinned.json()
  const { stats } = await gw.stats()
  assert.deepEqual(calls, ["primary", "secondary", "primary"])
  assert.ok(stats.errorLogs.every((entry) => entry.keySource === "ui-session"))
  assert.equal(stats.failoverCount, 1)
})

test("late failures neither shorten a longer cooldown nor penalize replacement credentials", async (t) => {
  const gates = new Map()
  const gw = await gateway(t, { pluginFactory: async () => ({ auth: {
    import: async () => [{ type: "success", access: "new", metadata: { accountId: "primary" } }],
    loader: async (getAuth) => ({ fetch: async (_url, init) => {
      const auth = await getAuth()
      const id = auth.metadata.accountId
      if (auth.access === "new" || id === "backup") return Response.json({ id })
      const { input } = JSON.parse(init.body)
      const gate = gates.get(input)
      gate.started.resolve()
      return failure(await gate.release.promise)
    } }),
  } }) })
  const primary = gw.add("primary")
  gw.add("backup")
  const launch = async (input) => {
    const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() }
    gates.set(input, gate)
    const response = gw.post("/responses", { ...payload, input }).then((r) => r.json())
    await Promise.race([
      gate.started.promise,
      response.then(() => { throw new Error(`Request ${input} finished before reaching its upstream account`) }),
    ])
    return { release: async (status) => { gate.release.resolve(status); assert.equal((await response).id, "backup") } }
  }
  const expired = await launch("expired"), busy = await launch("busy"), stale = await launch("stale")
  await expired.release(401)
  await busy.release(503)
  const health = async () => (await gw.stats()).accounts.find((a) => a.id === primary.id).cooldown
  assert.equal((await health()).status, 401)
  const updated = await gw.post("/admin/accounts/import", { accountId: primary.id, authJson: { access_token: "new" } })
  assert.equal(updated.status, 200)
  await updated.json()
  await stale.release(401)
  assert.equal(await health(), null)
  assert.equal((await (await gw.post("/responses", payload)).json()).id, "primary")
})

test("default-route failover replays an incremental Responses chain only for default callers", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["first answer"] })
  let reject = false
  const gw = await gateway(t, { fetchImpl: (url, init) => {
    const { method } = JSON.parse(init.body)
    if (reject && method === RPC_METHODS.ATTACH && new Headers(init.headers).get("chatgpt-account-id") === "a") return failure(401)
    return mock.fetchImpl(url, init)
  } })
  gw.add("a"); const b = gw.add("b")
  gw.store.updateOptions({ warm_thread_pool: false })
  const first = await (await gw.post("/responses", { input: "initial goal" })).json()
  const body = { previous_response_id: first.id, input: "continue" }
  const asks = () => mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE).at(-1).request.input.values[0].text.text
  const scoped = await gw.post("/responses", body, { "x-api-key": b.callerKey })
  assert.equal(scoped.status, 404)
  assert.equal((await scoped.json()).error.code, "previous_response_not_found")
  assert.equal(asks(), "initial goal")
  reject = true
  const continued = await (await gw.post("/responses", body)).json()
  assert.equal(continued.output_text, "first answer")
  assert.match(asks(), /initial goal[\s\S]*first answer[\s\S]*continue/)
  assert.equal((await gw.stats()).stats.failoverCount, 1)
})

test("stalled pre-admission setup fails over without submitting to the first account", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["same-model answer"] })
  const admissions = []
  let stallSignal
  const release = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  t.after(() => release.resolve())
  const gw = await gateway(t, { setupTimeoutMs: 70, fetchImpl: async (url, init) => {
    const { method, request } = JSON.parse(init.body)
    const account = new Headers(init.headers).get("chatgpt-account-id")
    if (method === RPC_METHODS.ATTACH && account === "primary") {
      stallSignal = init.signal
      // Deliberately ignore abort to exercise the hard deadline and late body cleanup.
      await release.promise
      return new Response(new ReadableStream({ cancel() { cancelled.resolve() } }), {
        headers: { "content-type": "application/x-ndjson" },
      })
    }
    if (method === RPC_METHODS.ADD_USER_MESSAGE) admissions.push([account, request.model, request.effort])
    return mock.fetchImpl(url, init)
  } })
  gw.add("primary")
  gw.add("backup")
  gw.store.updateOptions({ warm_thread_pool: false })
  const res = await gw.post("/responses", { ...payload, stream: true, reasoning: { effort: "high" } })
  assert.equal(res.status, 200)
  const stream = await res.text()
  assert.match(stream, /same-model answer/)
  assert.match(stream, /response\.completed/)
  assert.deepEqual(admissions, [["backup", payload.model, "high"]])
  assert.ok(stallSignal.aborted)
  release.resolve()
  await cancelled.promise
  const { stats } = await gw.stats()
  assert.equal(stats.failoverCount, 1)
  assert.equal(stats.setupTimeouts, 1)
  assert.equal(stats.successRequests, 1)
  assert.ok(stats.errorLogs.some((x) => x.errorCode === "upstream_setup_timeout" && x.status === 504))
})

test("an already submitted request keeps its model and account beyond the setup deadline", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["unchanged"] })
  const admissions = []
  const gw = await gateway(t, { setupTimeoutMs: 90, fetchImpl: async (url, init) => {
    const { method, request } = JSON.parse(init.body)
    if (method === RPC_METHODS.ADD_USER_MESSAGE) {
      admissions.push([new Headers(init.headers).get("chatgpt-account-id"), request.model, request.effort])
      await new Promise((resolve) => setTimeout(resolve, 130))
      assert.equal(init.signal.aborted, false)
    }
    return mock.fetchImpl(url, init)
  } })
  gw.add("primary")
  gw.add("backup")
  gw.store.updateOptions({ warm_thread_pool: false })
  const res = await gw.post("/responses", { ...payload, reasoning: { effort: "high" } })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).output_text, "unchanged")
  assert.deepEqual(admissions, [["primary", payload.model, "high"]])
  const { stats } = await gw.stats()
  assert.equal(stats.failoverCount, 0)
  assert.equal(stats.setupTimeouts, 0)
})

test("batched stats stay immediately visible and flush on graceful close", async (t) => {
  const gw = await gateway(t, {
    statsFlushMs: 60_000,
    pluginFactory: plugin(() => Response.json({ output_text: "OK" })),
  })
  gw.add("primary")
  const storeStats = () => JSON.parse(fs.readFileSync(gw.statePath, "utf8")).stats.totalRequests
  assert.equal(storeStats(), 0)
  for (let i = 0; i < 3; i++) {
    const res = await gw.post("/responses", payload)
    assert.equal((await res.json()).output_text, "OK")
  }
  assert.equal((await gw.stats()).stats.successRequests, 3)
  assert.equal(storeStats(), 0)
  await gw.close()
  assert.equal(storeStats(), 3)
})

test("a multimodal request above the cloud limit returns 413 without admission or dropping attachments", async (t) => {
  const mock = makeMockAsbFetch()
  const gw = await gateway(t, { fetchImpl: mock.fetchImpl })
  gw.add("primary")
  gw.add("backup")
  gw.store.updateOptions({ warm_thread_pool: false })
  const images = Array.from({ length: 3 }, (_, i) => ({
    type: "input_image", image_url: `data:image/png;base64,${"ABC"[i].repeat(1_450_000)}`,
  }))
  const res = await gw.post("/v1/responses", {
    ...payload, stream: true,
    input: [{ role: "user", content: [{ type: "input_text", text: "compare all three" }, ...images] }],
  })
  assert.equal(res.status, 413)
  const { error } = await res.json()
  assert.equal(error.code, "IMAGE_TOO_LARGE")
  assert.match(error.message, /split the batch/)
  assert.ok(!mock.calls.some((c) => [RPC_METHODS.ATTACH, RPC_METHODS.ADD_USER_MESSAGE].includes(c.method)))
  const { stats } = await gw.stats()
  assert.equal(stats.failoverCount, 0)
})

test("native Chat SSE forwards text and measures upstream usage without adding a wire usage event", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["保留🙂<usage>"] })
  // Deliberately use no gateway completion callback. The Response itself
  // carries measured metadata in-process; a client cannot see or forge it.
  const gw = await gateway(t, { pluginFactory: async ({ sessionManager }) => ({
    auth: { loader: async () => ({ fetch: (_url, init) => executeProtocolRequest(
      parseChatRequest(JSON.parse(init.body)), { accountId: "sse", accessToken: "test" },
      { fetchImpl: mock.fetchImpl, sessionManager, warmPool: false },
    ) }) },
  }) })
  gw.add("fixture")
  const result = await gw.post("/v1/chat/completions", {
    model: payload.model, messages: [{ role: "user", content: "hi" }], stream: true, stream_options: { include_usage: false },
  })
  const wire = await result.text()
  assert.equal(result.status, 200)
  assert.match(wire, /保留🙂<usage>/)
  assert.match(wire, /data: \[DONE\]/)
  assert.doesNotMatch(wire, /"usage":/)
  const { stats } = await gw.stats()
  assert.equal(stats.inputTokens, 100)
  assert.equal(stats.outputTokens, 8)
  assert.equal(stats.cachedInputTokens, 20)
  assert.equal(stats.successRequests, 1)
})

test("third-party SSE forwards the exact bytes and recovers stats after an oversized split line", async (t) => {
  const ignored = "data: " + JSON.stringify({ delta: "A".repeat(1100 * 1024) }) + "\r\n\r\n"
  const summary = 'data: {"usage":{"input_tokens":15,"output_tokens":3}}\n\n'
  const fault = 'data: {"type":"error","error":{"type":"api_error","code":"fixture_end","message":"断流🙂"}}'
  const source = Buffer.from(ignored + summary + fault)
  const chunks = []
  const prefixBytes = Buffer.byteLength(ignored)
  for (let i = 0; i < prefixBytes; i += 4096) chunks.push(source.subarray(i, Math.min(prefixBytes, i + 4096)))
  for (let i = prefixBytes; i < source.length; i++) chunks.push(source.subarray(i, i + 1))
  const gw = await gateway(t, { pluginFactory: plugin(() => {
    let i = 0
    return new Response(new ReadableStream({ pull(ctrl) {
      if (i < chunks.length) ctrl.enqueue(chunks[i++])
      else ctrl.close()
    } }), { headers: { "content-type": "text/event-stream", "x-native-outcome": "ignore-this-header" } })
  }) })
  gw.add("fixture")
  const response = await gw.post("/responses", { ...payload, stream: true })
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(source))
  const { stats } = await gw.stats()
  assert.equal(stats.inputTokens, 15)
  assert.equal(stats.outputTokens, 3)
  assert.equal(stats.errorRequests, 1)
  assert.equal(stats.errorLogs[0].message, "断流🙂")
  assert.equal(stats.errorLogs[0].errorCode, "fixture_end")
})

test("native streamed failures preserve the protocol-specific error and the successful HTTP status in metrics", async (t) => {
  const mock = makeMockAsbFetch()
  const fault = "流式传输失败"
  const gw = await gateway(t, { fetchImpl: async (url, init) => {
    if (JSON.parse(init.body).method !== RPC_METHODS.ATTACH) return mock.fetchImpl(url, init)
    const frames = [
      { itemAgentMessageDelta: { params: { turnId: "turn-1", delta: "partial-text" } } },
      { turnCompleted: { params: { turn: { id: "turn-1", error: { message: fault, code: "INTERNAL" } } } } },
    ]
    return new Response(frames.map((notification) => JSON.stringify({ result: { notification } })).join("\n") + "\n", {
      headers: { "content-type": "application/x-ndjson" },
    })
  } })
  gw.add("fixture")
  gw.store.updateOptions({ warm_thread_pool: false })
  for (const [route, type, code] of [["responses", "error", "server_error"], ["chat/completions", "server_error", ""], ["messages", "api_error", ""]]) {
    const input = route === "responses" ? { input: "test" } : { messages: [{ role: "user", content: "test" }], max_tokens: 32 }
    const response = await gw.post("/v1/" + route, { model: payload.model, stream: true, ...input })
    assert.equal(response.status, 200)
    const wire = await response.text()
    assert.match(wire, /partial-text/)
    assert.ok(wire.includes(fault))
    const { stats } = await gw.stats()
    const entry = stats.errorLogs[0]
    assert.equal(entry.status, 200)
    assert.equal(entry.errorType, type)
    assert.equal(entry.errorCode || "", code)
    assert.ok(entry.message.includes(fault))
  }
  assert.equal((await gw.stats()).stats.errorRequests, 3)
})
