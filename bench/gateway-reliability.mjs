// Local comparison only: no real credentials, network upstream or generation.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createGatewayServer } from "../gateway.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"
import { makeMockAsbFetch } from "../test/helpers.mjs"

const apiKey = "local-benchmark-admin"
const model = "gpt-6.2-astra"
const answer = "fixture answer: exactly unchanged"
const effort = "high"
const body = JSON.stringify({ model, input: "fixed benchmark question", reasoning: { effort }, service_tier: "fast" })
const summarize = (values) => {
  const sorted = values.toSorted((a, b) => a - b)
  return { p50_ms: Math.round(sorted[Math.floor(sorted.length / 2)]),
    p95_ms: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]) }
}

async function run(settings, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aeon-bench-"))
  const mock = makeMockAsbFetch({ replyChunks: [answer] })
  const admissions = []
  const { server, store } = await createGatewayServer({
    apiKey, statePath: path.join(dir, "state.json"), allowLocalFallback: false,
    statsFlushMs: settings.flush, setupTimeoutMs: settings.deadline,
    async fetchImpl(url, init) {
      const { method, request } = JSON.parse(init.body)
      const account = new Headers(init.headers).get("chatgpt-account-id")
      if (settings.stall && method === RPC_METHODS.ATTACH && account === "primary") {
        await delay(settings.stall, undefined, { signal: init.signal })
      }
      if (method === RPC_METHODS.ADD_USER_MESSAGE) {
        assert.equal(request.model, model)
        assert.equal(request.effort, effort)
        assert.equal(request.serviceTier?.string, "fast")
        admissions.push(account)
      }
      return mock.fetchImpl(url, init)
    },
  })
  try {
    store.upsertAccount({ label: "primary", auth: { access: "fixture-1", metadata: { accountId: "primary" } } })
    store.upsertAccount({ label: "backup", auth: { access: "fixture-2", metadata: { accountId: "backup" } } })
    store.updateOptions({ warm_thread_pool: false })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${server.address().port}/v1/responses`
    const send = async () => {
      const start = performance.now()
      const res = await fetch(url, { method: "POST", headers: {
        "content-type": "application/json", "x-api-key": apiKey,
      }, body, signal: AbortSignal.timeout(5000) })
      const data = await res.json()
      assert.equal(res.status, 200, JSON.stringify(data.error))
      assert.equal(data.output_text, answer)
      return performance.now() - start
    }
    return await fn({ send, store, admissions })
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections() })
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const log = console.log
console.log = (...args) => { if (!String(args[0]).startsWith("[gateway-meta]")) log(...args) }
const stalls = [[], []]
const bursts = [[], []]
const writes = [[], []]
for (let i = 0; i < 12; i++) {
  // Alternate the order so process/cache warming does not favor either arm.
  for (const mode of i % 2 ? [1, 0] : [0, 1]) {
    stalls[mode].push(await run({ deadline: mode ? 85 : 0, flush: 0, stall: 600 }, async ({ send, admissions }) => {
      const time = await send()
      assert.deepEqual(admissions, [mode ? "backup" : "primary"])
      return time
    }))
    if (i < 6) {
      const result = await run({ deadline: 0, flush: mode ? 250 : 0 }, async ({ send, store, admissions }) => {
        const seed = { path: "/v1/responses", model, status: 200, latencyMs: 1000, usage: { input_tokens: 100 } }
        for (let n = 0; n < 100; n++) store.recordRequestStats(seed)
        store.flushStats()
        let diskWrites = 0
        const save = store._save.bind(store)
        store._save = () => { diskWrites++; save() }
        await send() // warm up the local HTTP client in both arms
        store.flushStats()
        diskWrites = 0
        const start = performance.now()
        await Promise.all(Array.from({ length: 48 }, send))
        const complete = performance.now() - start
        store.flushStats()
        assert.equal(admissions.length, 49)
        assert.equal(store.state.stats.successRequests, 149)
        return { complete, diskWrites }
      })
      bursts[mode].push(result.complete)
      writes[mode].push(result.diskWrites)
    }
  }
}
console.log = log
log(JSON.stringify({
  config: { model, effort, tier: "fast", same_output: true },
  stalled_attach: {
    samples_per_arm: stalls[0].length, stall_ms: 600, guarded_setup_ms: 85,
    baseline: summarize(stalls[0]), guarded: summarize(stalls[1]),
  },
  bursts_48_requests: {
    samples_per_arm: bursts[0].length, batched_flush_ms: 250,
    baseline: { ...summarize(bursts[0]), state_writes: writes[0] },
    batched: { ...summarize(bursts[1]), state_writes: writes[1] },
  },
}, null, 2))
