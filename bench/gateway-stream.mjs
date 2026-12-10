// Run against localhost with a synthetic upstream. No sign-in, accounts or network
// access outside loopback. Optional --baseline <checkout> exercises the old server.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createGatewayServer } from "../gateway.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"
import { makeMockAsbFetch } from "../test/helpers.mjs"

const arg = process.argv.indexOf("--baseline")
const apis = arg === -1 ? [createGatewayServer] : [
  (await import(pathToFileURL(path.resolve(process.argv[arg + 1], "gateway.mjs")).href)).createGatewayServer, createGatewayServer,
]
const samples = Number(process.env.BENCH_SAMPLES || 5)
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 100)
const model = "gpt-6.2-astra", effort = "high", tier = "fast", key = "local-only-synthetic"
const body = JSON.stringify({ model, reasoning: { effort }, service_tier: tier, stream: true,
  stream_options: { include_usage: true }, messages: [{ role: "user", content: "fixed fixture" }] })
const summary = (v) => {
  const a = [...v].sort((x, y) => x - y)
  return { median_ms: +a[Math.ceil(a.length / 2) - 1].toFixed(3),
    min_ms: +a[0].toFixed(3), max_ms: +a.at(-1).toFixed(3) }
}
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aeon-http-stream-"))
const original = console.log
const servers = []
console.log = (...s) => { if (!String(s[0]).startsWith("[gateway-meta]")) original(...s) }
let packetBytes, expected
const makePackets = (delta) => {
  const params = { turnId: "turn-1" }
  return Buffer.from([
    { itemAgentMessageDelta: { params: { ...params, delta } } },
    { threadTokenUsageUpdated: { params: { ...params, tokenUsage: { last: { inputTokens: "50", outputTokens: "9" } } } } },
    { turnCompleted: { params: { turn: { id: params.turnId, status: "TURN_STATUS_COMPLETED" } } } },
  ].map((notification) => JSON.stringify({ result: { notification } }) + "\n").join(""))
}
const result = []
try {
  for (const [j, create] of apis.entries()) {
    const mock = makeMockAsbFetch()
    let submits = 0
    const { server, store } = await create({ statePath: path.join(dir, j + ".json"), apiKey: key,
      allowLocalFallback: false, statsFlushMs: 250, setupTimeoutMs: 0, fetchImpl: async (url, init) => {
        const { method, request } = JSON.parse(init.body)
        if (method === RPC_METHODS.ADD_USER_MESSAGE) {
          assert.equal(request.model, model)
          assert.equal(request.effort, effort)
          assert.equal(request.serviceTier?.string, tier)
          submits++
        }
        if (method !== RPC_METHODS.ATTACH) return mock.fetchImpl(url, init)
        let i = 0
        const bytes = packetBytes
        return new Response(new ReadableStream({ pull(ctrl) {
          if (i === bytes.length) return ctrl.close()
          const end = Math.min(i + 4096, bytes.length)
          ctrl.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset + i, end - i))
          i = end
        } }), { headers: { "content-type": "application/x-ndjson" } })
      },
    })
    servers.push({ server, store, submits: () => submits })
    store.upsertAccount({ label: "fixture", auth: { access: "fixture", metadata: { accountId: "fixture" } } })
    store.updateOptions({ warm_thread_pool: false })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
  }
  for (const size of [128, 1024 * 1024, 8 * 1024 * 1024]) {
    expected = "Z".repeat(size - 16) + "-完整🙂-END"
    packetBytes = makePackets(expected)
    const ms = apis.map(() => [])
    const runs = size < 1024 ? Math.max(31, samples) : samples
    const warmups = size < 1024 ? 7 : 1
    for (let i = -warmups; i < runs; i++) {
      const order = [...apis.keys()]
      if (i % 2) order.reverse()
      for (const j of order) {
        const { server, submits, store } = servers[j]
        const from = submits()
        const start = performance.now()
        const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
          method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body,
          signal: AbortSignal.timeout(30000),
        })
        const wire = await res.text()
        const elapsed = performance.now() - start
        assert.equal(res.status, 200)
        assert.ok(wire.trimEnd().endsWith("data: [DONE]"))
        const entries = wire.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)))
        assert.equal(entries.map((e) => e.choices[0]?.delta?.content || "").join(""), expected)
        assert.equal(entries.at(-1).usage.prompt_tokens, 50)
        assert.equal(submits(), from + 1)
        assert.equal(store.state.stats.errorRequests, 0)
        if (i >= 0) ms[j].push(elapsed)
      }
    }
    const stats = ms.map(summary)
    result.push({ input_frame_bytes: packetBytes.length, chunk_bytes: 4096, samples_per_build: runs,
      ...(apis.length === 2 ? { baseline: stats[0], speedup: +(stats[0].median_ms / stats[1].median_ms).toFixed(2) } : {}),
      current: stats.at(-1) })
  }
} finally {
  for (const { server } of servers) await new Promise((r) => { server.close(r); server.closeAllConnections() })
  await fs.rm(dir, { recursive: true, force: true })
  console.log = original
}
console.log(JSON.stringify({ runtime: process.version, minimum_samples_per_case_per_build: samples,
  model, effort, tier, mock_upstream: true, exact_output: true, results: result }, null, 2))
