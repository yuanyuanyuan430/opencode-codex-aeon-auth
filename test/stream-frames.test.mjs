import test from "node:test"
import assert from "node:assert/strict"
import { iterNdjsonEnvelopes } from "../lib/aeon/threads.mjs"

const rows = async (body, options) => {
  const got = []
  for await (const value of iterNdjsonEnvelopes(body, options)) got.push(value)
  return got
}
function bytesStream(chunks) {
  let index = 0
  return new ReadableStream({ pull(ctrl) {
    if (index < chunks.length) ctrl.enqueue(chunks[index++])
    else ctrl.close()
  } })
}

test("NDJSON boundaries are independent of packet size, UTF-8 splits, CRLF and a missing final newline", async () => {
  const expected = Array.from({ length: 97 }, (_, i) => ({ index: i, text: `中\n文🙂\\🥭 é ${i}` }))
  const wire = Buffer.from("\ufeff  \r\n" + expected.map((e) => JSON.stringify(e)).join("\r\n \t\n"))
  for (const width of [1, 2, 7, 36, 127, 512, 513, 2048, wire.length]) {
    const chunks = []
    for (let p = 0; p < wire.length; p += width) {
      // Non-Buffer views with nonzero byte offsets. Empty reads carry no data.
      chunks.push(new Uint8Array(wire.buffer, wire.byteOffset + p, Math.min(width, wire.length - p)))
      if (p % 7 === 0) chunks.push(new Uint8Array())
    }
    assert.deepEqual(await rows(bytesStream(chunks)), expected, "width " + width)
  }
  assert.deepEqual(await rows(bytesStream([Buffer.from("0\nfalse\nnull\r\n\n")])), [0, false, null])
})

test("the limit counts raw UTF-8 bytes, not UTF-16 or trimmed characters, even at EOF", async () => {
  const line = Buffer.from(JSON.stringify("一🙂"))
  for (const ending of ["", "\n"]) {
    const all = Buffer.concat([line, Buffer.from(ending)])
    for (const chunks of [[all], [...all].map((b) => Uint8Array.of(b))]) {
      assert.deepEqual(await rows(bytesStream(chunks), { maxLineBytes: line.length }), ["一🙂"])
      await assert.rejects(rows(bytesStream(chunks), { maxLineBytes: line.length - 1 }), /exceeded 8 bytes/)
    }
  }
  await assert.rejects(rows(bytesStream([Buffer.from("    1\n")]), { maxLineBytes: 4 }), /exceeded 4 bytes/)
  assert.deepEqual(await rows(bytesStream([Buffer.from("\n\n")]), { maxLineBytes: 0 }), [])
  assert.deepEqual(await rows(bytesStream([Buffer.from("10\n20\n30\n")]), { maxLineBytes: 2 }), [10, 20, 30])
})

test("breaking or rejecting a live NDJSON stream stops its producer exactly once and releases its reader", async () => {
  for (const mode of ["break", "malformed", "oversize"]) {
    let cancellations = 0
    const body = new ReadableStream({
      start(ctrl) {
        const suffix = mode === "oversize" ? "a".repeat(600) : "<not JSON>\n"
        // The first frame is consumable even if a later frame in the same packet is invalid.
        ctrl.enqueue(Buffer.from('{"ok":true}\n' + suffix))
      },
      cancel() { cancellations++ },
    })
    const iter = iterNdjsonEnvelopes(body, { maxLineBytes: mode === "oversize" ? 32 : 4096 })
    assert.deepEqual((await iter.next()).value, { ok: true })
    if (mode === "break") await iter.return()
    else await assert.rejects(iter.next(), mode === "malformed" ? SyntaxError : /exceeded 32 bytes/)
    assert.equal(cancellations, 1)
    assert.equal(body.locked, false)
  }
})

test("abort stops a pending read or a parked packet without silently returning an incomplete success", async () => {
  for (const parked of [false, true]) {
    const ac = new AbortController()
    const reason = new Error("test cancellation")
    let cancellations = 0
    const body = new ReadableStream({
      start(ctrl) { if (parked) ctrl.enqueue(Buffer.from("1\n2\n" + " ".repeat(600))) },
      cancel(received) { assert.equal(received, reason); cancellations++ },
    })
    const iter = iterNdjsonEnvelopes(body, { signal: ac.signal })
    if (parked) assert.equal((await iter.next()).value, 1)
    const next = parked ? null : iter.next()
    ac.abort(reason)
    await assert.rejects(next || iter.next(), (err) => err === reason)
    assert.equal(cancellations, 1)
    assert.equal(body.locked, false)
  }
})
