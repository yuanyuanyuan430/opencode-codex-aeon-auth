// An Attach reader can park between two lines of the same network packet. Parse
// one envelope per yield; delimiters are ASCII and cannot occur inside UTF-8.
const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024

export async function* iterNdjsonEnvelopes(body, { maxLineBytes = DEFAULT_MAX_LINE_BYTES, signal } = {}) {
  if (!body) return
  const reader = body.getReader()
  let cancelled = false
  const cancel = () => {
    if (!cancelled) {
      cancelled = true
      reader.cancel(signal?.reason).catch(() => {})
    }
  }
  signal?.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8")
  let eof = false
  // Small split records reuse storage; large ones never stay pinned on an idle Attach.
  let pending = null
  let used = 0
  const append = (buf, start, end, last) => {
    const required = used + end - start
    if (required > (pending?.length ?? 0)) {
      const capacity = last ? required : Math.min(maxLineBytes, Math.max(required, (pending?.length || 256) * 2))
      const grown = Buffer.allocUnsafe(capacity)
      if (used) pending.copy(grown, 0, 0, used)
      pending = grown
    }
    if (end > start) pending.set(start === 0 && end === buf.length ? buf : buf.subarray(start, end), used)
    used = required
  }
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value: buf, done } = await reader.read()
      signal?.throwIfAborted()
      if (done) {
        eof = true
        const tail = used ? pending.toString("utf8", 0, used).trim() : ""
        pending = null
        if (tail) yield JSON.parse(tail)
        return
      }
      let start = 0
      while (start < buf.length) {
        // Packed small envelopes: decode their complete prefix once rather than
        // calling the native UTF-8 decoder once per token. The whole prefix is
        // already within the byte limit, and JSON parsing remains pull-driven.
        const remaining = buf.length - start
        if (!used && (remaining >= 512 || buf[buf.length - 1] === 10) && remaining <= 64 * 1024 && remaining <= maxLineBytes) {
          const last = buf[buf.length - 1] === 10 ? buf.length - 1 : buf.lastIndexOf(10)
          if (last >= start) {
            const text = decoder.decode(start === 0 && last + 1 === buf.length ? buf : buf.subarray(start, last + 1))
            for (let pos = 0, end; (end = text.indexOf("\n", pos)) !== -1; pos = end + 1) {
              const line = text.slice(pos, end).trim()
              if (line) {
                yield JSON.parse(line)
                signal?.throwIfAborted()
              }
            }
            start = last + 1
          }
          if (start < buf.length) append(buf, start, buf.length, false)
          break
        }
        const nl = buf.indexOf(10, start)
        const end = nl < 0 ? buf.length : nl
        if (used + end - start > maxLineBytes) throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        if (nl < 0) {
          append(buf, start, end, false)
          break
        }
        let line
        if (!used) {
          line = decoder.decode(buf.subarray(start, end))
        } else {
          append(buf, start, end, true)
          line = pending.toString("utf8", 0, used)
          used = 0
          if (pending.length > 16 * 1024) pending = null
        }
        start = nl + 1
        line = line.trim()
        if (line) {
          yield JSON.parse(line)
          signal?.throwIfAborted()
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel)
    if (!eof) cancel()
    reader.releaseLock()
  }
}
