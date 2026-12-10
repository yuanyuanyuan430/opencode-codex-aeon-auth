// Compare with a clean checkout: node bench/stream-frames.mjs --baseline /path/to/1079d9d
// No network, model, credentials, or external packages. Both readers see identical byte chunks.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { iterNdjsonEnvelopes as current } from "../lib/aeon/threads.mjs"

const baseArg = process.argv.indexOf("--baseline")
const readers = baseArg === -1 ? [current] : [
  (await import(pathToFileURL(resolve(process.argv[baseArg + 1], "lib/aeon/threads.mjs")).href)).iterNdjsonEnvelopes, current,
]
const samples = Number(process.env.BENCH_SAMPLES || 7)
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 100)
const quantile = (sorted, fraction) => sorted[Math.ceil(sorted.length * fraction) - 1]
const mib = 1024 * 1024
const tiny = Array.from({ length: 2048 }, (_, i) => JSON.stringify({ seq: i, delta: "中文🙂/" + i }))
const tool = Buffer.from(JSON.stringify({ seq: 0, delta: ("工具结果\n").repeat(32768) }) + "\n")
const image = Buffer.from(JSON.stringify({ seq: 0, delta: "AQID".repeat(2 * mib) }) + "\n")
const results = []
for (const [name, bytes, packet] of [
  ["small deltas / one per packet", null, null],
  ["small deltas / packed", Buffer.from(tiny.join("\n") + "\n"), 16384],
  ["unicode tool output", tool, 4096],
  ["8 MiB / 64 KiB", image, 65536],
  ["8 MiB / 4 KiB", image, 4096],
]) {
  const buffers = bytes ? Array.from({ length: Math.ceil(bytes.length / packet) }, (_, i) =>
    bytes.subarray(i * packet, (i + 1) * packet)) : tiny.map((s) => Buffer.from(s + "\n"))
  const chunks = buffers.map((b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength))
  const expected = (bytes ? bytes.toString("utf8").trimEnd().split("\n") : tiny).map((s) => JSON.parse(s))
  const times = readers.map(() => [])
  // Warm all arms first; alternate order to avoid favoring the second implementation.
  const warmups = expected.length > 1 ? 5 : 1
  for (let i = -warmups; i < samples; i++) {
    const order = [...readers.keys()]
    if (i % 2) order.reverse()
    for (const j of order) {
      let pos = 0
      const stream = new ReadableStream({ pull(ctrl) {
        if (pos < chunks.length) ctrl.enqueue(chunks[pos++])
        else ctrl.close()
      } })
      const got = []
      const start = performance.now()
      for await (const row of readers[j](stream)) got.push(row)
      const ms = performance.now() - start
      assert.deepEqual(got, expected)
      if (i >= 0) times[j].push(ms)
    }
  }
  const stats = times.map((v) => {
    v.sort((a, b) => a - b)
    return { median_ms: +quantile(v, 0.5).toFixed(3), min_ms: +v[0].toFixed(3), max_ms: +v.at(-1).toFixed(3) }
  })
  results.push({ name, bytes: chunks.reduce((n, c) => n + c.length, 0), packets: chunks.length, envelopes: expected.length,
    ...(readers.length > 1 ? { baseline: stats[0], speedup: +(stats[0].median_ms / stats[1].median_ms).toFixed(2) } : {}),
    current: stats.at(-1) })
}
console.log(JSON.stringify({ runtime: process.version, samples_per_case_per_build: samples, exact_output: true, results }, null, 2))
