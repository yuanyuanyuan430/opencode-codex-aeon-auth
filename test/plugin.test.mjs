import * as opencodeV1 from "../opencode.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import {
  getModelSupportedServiceTiers,
  modelSupportsServiceTier,
  normalizeServiceTier,
  resolveDefaultServiceTier,
  resolveUpstreamModel,
  RPC_METHODS,
  VIRTUAL_IMAGE_MODELS,
  NPM_CHAT,
  NPM_RESPONSES,
} from "../lib/constants.mjs"
import { makeMockAsbFetch } from "./helpers.mjs"
import { parseResponsesRequest, parseChatRequest, parseAnthropicRequest } from "../lib/translator.mjs"
import { CodexAeonPlugin, hasUsableCredits, magpieServiceTiers, magpieUsageWindows } from "../index.mjs"
import opencodeV2 from "../opencode2.mjs"

test("virtual gpt-image-2 model is advertised and aliased to gpt-6.2-astra upstream", async () => {
  assert.equal(resolveUpstreamModel("gpt-image-2"), "gpt-6.2-astra")
  assert.equal(resolveUpstreamModel("codex-aeon/gpt-image-2"), "gpt-6.2-astra")
  assert.equal(resolveUpstreamModel("gpt-6.2-sol"), "gpt-6.2-sol")
  assert.ok(VIRTUAL_IMAGE_MODELS.some((m) => m.id === "gpt-image-2" && m.imageOutput === true))

  // The public model stays gpt-image-2 in the response; only the aeon call is rewritten.
  const r = parseResponsesRequest({ model: "gpt-image-2", input: "draw a cat", stream: false })
  assert.equal(r.model, "gpt-image-2")
  assert.equal(r.upstreamModel, "gpt-6.2-astra")

  const c = parseChatRequest({ model: "gpt-image-2", messages: [{ role: "user", content: "draw" }] })
  assert.equal(c.model, "gpt-image-2")
  assert.equal(c.upstreamModel, "gpt-6.2-astra")

  const a = parseAnthropicRequest({ model: "gpt-image-2", messages: [{ role: "user", content: "draw" }] })
  assert.equal(a.model, "gpt-image-2")
  assert.equal(a.upstreamModel, "gpt-6.2-astra")

  // Provider hook keeps the virtual model even when no account is signed in.
  const hooks = await CodexAeonPlugin({ magpie: { option: () => true } })
  const models = await hooks.provider.models({ models: [{ id: "gpt-6.2-astra", name: "Codex Aeon · GPT-6.2-Astra" }] }, {})
  assert.equal(models["gpt-image-2"].id, "gpt-image-2")
  assert.equal(models["gpt-image-2"].capabilities.output.image, true)
  // Magpie only lists a plugin's image models in Settings → Models → Images
  // when the model itself speaks an OpenAI-compatible SDK.
  assert.equal(models["gpt-image-2"].api.npm, NPM_CHAT)
  assert.equal(models["gpt-6.2-astra"].api.npm, NPM_RESPONSES)
})

test("Package entries match OpenCode 1.x, OpenCode 2.x, and Magpie pure provider plugin shape", async () => {
  // OpenCode 1.x requires opencode.mjs to export only plugin functions (no non-function default object)
  const v1Exports = Object.entries(opencodeV1)
  assert.equal(v1Exports.length, 1)
  assert.equal(v1Exports[0][0], "CodexAeonPlugin")
  assert.equal(typeof v1Exports[0][1], "function")

  // OpenCode 2.x expects default export { id, setup }
  assert.equal(opencodeV2.id, "opencode-codex-aeon-auth")
  assert.equal(typeof opencodeV2.setup, "function")

  const hooks = await CodexAeonPlugin({ magpie: { option: () => true } })
  assert.equal(hooks.auth.provider, "codex-aeon")
  assert.equal(hooks.auth.rotating, true)
  assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 2)
  assert.ok(Array.isArray(hooks.auth.options) && hooks.auth.options.length === 6)
  assert.ok(hooks.auth.options.some((o) => o.key === "ultrafast_mode" && o.placement === "top" && o.default === false))
  assert.ok(hooks.auth.options.some((o) => o.key === "fast_mode" && o.placement === "top"))
  assert.ok(hooks.auth.options.some((o) => o.key === "max_context_window" && o.placement === "top" && o.default === true))
  // Verify every plugin option adheres strictly to Magpie plugin-host schema limits.
  for (const o of hooks.auth.options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(typeof o.label === "string" && o.label.length > 0 && o.label.length <= 60, `label too long: ${o.key}`)
    if (o.labels) {
      for (const [lang, text] of Object.entries(o.labels)) {
        assert.ok(text.length > 0 && text.length <= 60, `labels.${lang} too long: ${o.key}`)
      }
    }
    if (o.description) assert.ok(o.description.length <= 300, `description too long: ${o.key}`)
    if (o.descriptions) {
      for (const [lang, text] of Object.entries(o.descriptions)) {
        assert.ok(text.length <= 300, `descriptions.${lang} too long: ${o.key}`)
      }
    }
  }
  assert.ok(!hooks.auth.options.some((o) => o.key === "local_proxy"))

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].npm, "@ai-sdk/openai")
  assert.equal(Object.keys(cfg.provider["codex-aeon"].models).length, 10)
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.3-astra"].name, "Codex Aeon · GPT-6.3-Astra")
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-6.3-astra"].variants.persistent, { reasoningEffort: "persistent" })
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].name, "Codex Aeon · GPT-6.2-Astra")
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-image-2"].modalities.output, ["image"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-image-2"].provider.npm, NPM_CHAT)
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].provider.npm, NPM_RESPONSES)
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-6.2-sol"].serviceTiers, ["priority", "ultrafast"])
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].serviceTiers, ["priority"])
})

test("Magpie sees Codex speed tiers, credits, and site like its built-in subscription", async () => {
  // Fast is "priority" to Magpie; flex and unknown tiers are not offered; image models get none.
  assert.deepEqual(magpieServiceTiers({ serviceTiers: ["fast", "ultrafast", "flex", "priority"] }), ["priority", "ultrafast"])
  assert.deepEqual(magpieServiceTiers({ serviceTiers: ["fast"], imageOutput: true }), [])
  assert.deepEqual(magpieServiceTiers({}), [])
  // The gateway's "priority" maps back to aeon's fast tier.
  assert.equal(normalizeServiceTier("priority"), "fast")

  const hooks = await CodexAeonPlugin({ magpie: { option: () => false } })
  const models = await hooks.provider.models({ models: [{ id: "gpt-6.2-astra", name: "Codex Aeon · GPT-6.2-Astra", serviceTiers: ["fast", "ultrafast"] }] }, {})
  assert.deepEqual(models["gpt-6.2-astra"].serviceTiers, ["priority", "ultrafast"])
  assert.deepEqual(models["gpt-image-2"].serviceTiers, [])

  assert.equal(hasUsableCredits({ hasCredits: true, balance: "12.5" }), true)
  assert.equal(hasUsableCredits({ hasCredits: true, unlimited: true, balance: "0" }), true)
  assert.equal(hasUsableCredits({ hasCredits: true, balance: "0" }), false)
  assert.equal(hasUsableCredits({ hasCredits: false, balance: "50" }), false)
  assert.equal(hasUsableCredits(undefined), false)

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].website, "https://chatgpt.com/codex")
  const plain = {}
  await (await CodexAeonPlugin({})).config(plain)
  assert.equal(plain.provider["codex-aeon"].website, undefined)
})

test("usage windows are display-only: a used-up Codex window doesn't bench the Aeon account", () => {
  // Shape of a live ReadAccountRateLimits reply on a Pro account whose weekly
  // Codex quota is used up while Aeon turns still answer.
  const rl = {
    credits: { balance: "0", hasCredits: false, unlimited: false },
    limitId: "codex",
    planType: "PLAN_TYPE_PRO",
    primary: { resetsAt: "1797066014", usedPercent: "100", windowDurationMins: "10080" },
    rateLimitReachedType: "RATE_LIMIT_REACHED_TYPE_RATE_LIMIT_REACHED",
  }
  assert.deepEqual(magpieUsageWindows(rl), [
    { name: "7d", used: 100, resetsAt: 1797066014, span: 604800, aside: true },
  ])
  const both = magpieUsageWindows({
    primary: { usedPercent: "12", windowDurationMins: "300" },
    secondary: { usedPercent: "40", windowDurationMins: "10080", resetsAt: "1797066014" },
  })
  assert.deepEqual(both.map((w) => [w.name, w.used, w.aside, w.credits]), [["5h", 12, true, undefined], ["7d", 40, true, undefined]])
  assert.deepEqual(magpieUsageWindows(null), [])
})

test("resolveDefaultServiceTier applies ultrafast only to supported models and falls back cleanly", () => {
  assert.deepEqual(getModelSupportedServiceTiers("gpt-6.2-sol"), ["fast", "ultrafast"])
  assert.deepEqual(getModelSupportedServiceTiers("codex-aeon/gpt-6.2-sol"), ["fast", "ultrafast"])
  assert.deepEqual(getModelSupportedServiceTiers("gpt-6.2-astra"), ["fast"])
  assert.deepEqual(getModelSupportedServiceTiers("gpt-image-2"), ["fast"])
  assert.equal(modelSupportsServiceTier("gpt-6.2-sol", "ultrafast"), true)
  assert.equal(modelSupportsServiceTier("gpt-6.2-astra", "ultrafast"), false)
  assert.equal(modelSupportsServiceTier("gpt-future-unknown", "ultrafast"), false)
  assert.equal(modelSupportsServiceTier("gpt-future-unknown", "fast"), true)

  // Exhaustive 8-state truth table (ultrafastMode x fastMode x supported/unsupported model)
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-sol", ultrafastMode: true, fastMode: true }), "ultrafast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-astra", ultrafastMode: true, fastMode: true }), "fast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-sol", ultrafastMode: true, fastMode: false }), "ultrafast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-astra", ultrafastMode: true, fastMode: false }), null)
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-sol", ultrafastMode: false, fastMode: true }), "fast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-astra", ultrafastMode: false, fastMode: true }), "fast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-sol", ultrafastMode: false, fastMode: false }), null)
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-6.2-astra", ultrafastMode: false, fastMode: false }), null)

  // Live catalog overrides static defaults for newly introduced ultrafast-capable models
  const live = [{ id: "gpt-7-nova", serviceTiers: ["fast", "ultrafast"] }]
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-7-nova", ultrafastMode: true, fastMode: false, liveModels: live }), "ultrafast")
  assert.equal(resolveDefaultServiceTier({ modelId: "gpt-7-nova", ultrafastMode: true, fastMode: false }), null)
})

test("CodexAeonPlugin loader.fetch routes ultrafast_mode per model capability and respects explicit caller overrides", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["OK"] })
  const optionState = { ultrafast_mode: true, fast_mode: false, warm_thread_pool: false, reasoning_summary: false }
  const hooks = await CodexAeonPlugin({
    fetchImpl: mock.fetchImpl,
    magpie: { option: (_p, k) => optionState[k] },
  })
  t.after(() => hooks.dispose())
  const fakeAuth = { type: "api", key: "tok-test", access: "tok-test", accountId: "acct-uf-test", expires: Date.now() + 3600_000 }
  const loaded = await hooks.auth.loader(async () => fakeAuth)

  const prewarmTiers = () =>
    mock.calls.filter((c) => c.method === RPC_METHODS.PREWARM).map((c) => ({ model: c.request?.model, tier: c.request?.serviceTier?.string ?? null }))

  // 1. ultrafast_mode=true, fast_mode=false -> gpt-6.2-sol gets ultrafast; gpt-6.2-astra gets default (null)
  const rSol = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi-sol-1", stream: false }),
  })
  assert.equal(rSol.status, 200)
  const rAstra1 = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi-astra-1", stream: false }),
  })
  assert.equal(rAstra1.status, 200)

  // 2. ultrafast_mode=true, fast_mode=true -> gpt-6.2-astra falls back to fast (not downgraded)
  optionState.fast_mode = true
  const rAstra2 = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi-astra-2", stream: false }),
  })
  assert.equal(rAstra2.status, 200)

  // 3. Explicit service_tier="default" and header override beat ultrafast_mode
  const rOptOut = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-sol", service_tier: "default", input: "hi-optout", stream: false }),
  })
  assert.equal(rOptOut.status, 200)
  const rHeaderFast = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    headers: { "X-Codex-Service-Tier": "fast" },
    body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi-hdr-fast", stream: false }),
  })
  assert.equal(rHeaderFast.status, 200)

  assert.deepEqual(prewarmTiers(), [
    { model: "gpt-6.2-sol", tier: "ultrafast" },
    { model: "gpt-6.2-astra", tier: null },
    { model: "gpt-6.2-astra", tier: "fast" },
    { model: "gpt-6.2-sol", tier: null },
    { model: "gpt-6.2-sol", tier: "fast" },
  ])
})
