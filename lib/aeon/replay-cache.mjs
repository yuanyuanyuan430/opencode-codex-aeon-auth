// Approximate retained JS memory, charging shared immutable turns only once
// per cache. A snapshot is either complete or absent, never silently shortened.
const turnWeights = new WeakMap()
function weight(turn) {
  let bytes = turnWeights.get(turn)
  if (bytes === undefined) {
    bytes = 128 + 2 * ((turn.text?.length || 0) + (turn.role?.length || 0))
    for (const image of turn.images || []) bytes += 160 + 2 * (image?.image?.image?.url?.length || 0)
    turnWeights.set(turn, bytes)
  }
  return bytes
}

export class ReplayCache extends Map {
  constructor(maxEntries, maxBytes = 48 * 1024 * 1024) {
    super()
    this.maxEntries = maxEntries
    this.maxBytes = maxBytes
    this.bytes = 0
    this.refs = new Map()
  }

  set(key, entry) {
    this.delete(key)
    let turns = entry.replayTurns
    // An individually oversized snapshot cannot fit even in an empty cache.
    const base = (items) => 256 + 8 * (items?.length || 0)
    if (turns && base(turns) + turns.reduce((sum, turn) => sum + weight(turn), 0) > this.maxBytes) {
      entry = { ...entry, replayTurns: undefined }
      turns = undefined
    }
    this.bytes += base(turns)
    for (const turn of turns || []) {
      const refs = this.refs.get(turn) || 0
      if (!refs) this.bytes += weight(turn)
      this.refs.set(turn, refs + 1)
    }
    super.set(key, entry)
    while (this.size > this.maxEntries || (this.size && this.bytes > this.maxBytes)) this.delete(this.keys().next().value)
    return this
  }

  delete(key) {
    const entry = this.get(key)
    if (!entry) return false
    const turns = entry.replayTurns
    this.bytes -= 256 + 8 * (turns?.length || 0)
    for (const turn of turns || []) {
      const refs = this.refs.get(turn) - 1
      if (refs) this.refs.set(turn, refs)
      else {
        this.refs.delete(turn)
        this.bytes -= weight(turn)
      }
    }
    return super.delete(key)
  }

  clear() {
    super.clear()
    this.refs.clear()
    this.bytes = 0
  }
}
