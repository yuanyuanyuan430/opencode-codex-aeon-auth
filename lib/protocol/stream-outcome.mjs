// Translator and gateway share a process. Use object identity, never an HTTP
// header, to avoid parsing our own emitted SSE a second time just for metrics.
// Cloned or third-party Response objects correctly fall back to wire observation.
export const streamOutcomes = new WeakMap()
