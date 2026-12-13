import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  CHATGPT_CODEX_IMAGES_EDIT_URL,
  CHATGPT_CODEX_IMAGES_GEN_URL,
  MAX_MODEL_CONTEXT_WINDOW,
  RPC_METHODS,
  clampEffortForModel,
  isImageGenerationModel,
  mapThinkingBudgetToEffort,
  normalizeEffort,
  normalizeModelContextWindow,
  stripProviderPrefix,
} from "../lib/constants.mjs"
import { extractTokenMeta, sanitizeUpstreamAccountId } from "../lib/auth.mjs"
import { buildAsbHeaders, executeAeonChildStream } from "../lib/aeon-client.mjs"
import {
  executeImagesRequest,
  executeProtocolRequest,
  isStrictCompatibleJsonSchema,
  parseAnthropicRequest,
  parseChatRequest,
  parseImageRequestPayload,
  parseResponsesRequest,
  resolveOutputSchemaConfig,
  validateBasicJsonSchema,
} from "../lib/translator.mjs"
import { CodexAeonPlugin } from "../index.mjs"
import { createGatewayServer } from "../gateway.mjs"
import { makeFakeJwt, makeMockAsbFetch, makeMockImageFetch, testSessions } from "./helpers.mjs"

test("gpt-6.3-astra, persistent effort, clampEffortForModel, and 872K context helpers", () => {
  assert.equal(normalizeEffort("persistent"), "persistent")
  assert.equal(normalizeEffort("standard"), "medium")
  assert.equal(normalizeEffort("extended"), "high")
  assert.equal(normalizeEffort("maximum"), "max")

  assert.equal(clampEffortForModel("gpt-6.3-astra", "persistent"), "persistent")
  assert.equal(clampEffortForModel("gpt-6.3-astra", "ultra"), "ultra")
  assert.equal(clampEffortForModel("gpt-6.2-sol", "ultra"), "ultra")
  assert.equal(clampEffortForModel("gpt-6.2-sol", "persistent"), "ultra")
  assert.equal(clampEffortForModel("gpt-6-luna", "persistent"), "max")
  assert.equal(clampEffortForModel("gpt-6-luna", "ultra"), "max")

  assert.equal(mapThinkingBudgetToEffort(2048), "low")
  assert.equal(mapThinkingBudgetToEffort(10000), "medium")
  assert.equal(mapThinkingBudgetToEffort(20000), "high")
  assert.equal(mapThinkingBudgetToEffort(40000), "xhigh")
  assert.equal(mapThinkingBudgetToEffort(64000), "max")

  assert.equal(normalizeModelContextWindow(true), MAX_MODEL_CONTEXT_WINDOW)
  assert.equal(normalizeModelContextWindow("872k"), MAX_MODEL_CONTEXT_WINDOW)
  assert.equal(normalizeModelContextWindow("default"), null)
  assert.equal(normalizeModelContextWindow(500000), 500000)
  assert.equal(normalizeModelContextWindow(9999999), MAX_MODEL_CONTEXT_WINDOW)

  assert.equal(stripProviderPrefix("ChatGPT Dot · GPT-6.3-Astra"), "gpt-6.3-astra")
  assert.equal(isImageGenerationModel("gpt-image-2-codex"), true)
  assert.equal(isImageGenerationModel("gpt-6.3-astra"), false)
})

test("FedRAMP header extraction and upstream accountId sanitization", () => {
  assert.equal(sanitizeUpstreamAccountId("user@example.com"), "")
  assert.equal(sanitizeUpstreamAccountId("codex-local"), "")
  assert.equal(sanitizeUpstreamAccountId("acct_valid_123"), "acct_valid_123")

  const jwt = makeFakeJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "acct_fed_42",
      chatgpt_account_is_fedramp: true,
    },
  })
  const meta = extractTokenMeta(jwt, "", "bad@email.com")
  assert.equal(meta.accountId, "acct_fed_42")
  assert.equal(meta.isFedramp, true)

  const headers = buildAsbHeaders({ accessToken: jwt, accountId: "bad@email.com" })
  assert.equal(headers["ChatGPT-Account-Id"], "acct_fed_42")
  assert.equal(headers["X-OpenAI-Fedramp"], "true")
})

test("JSON Schema validation: strict passthrough, non-strict directive fallback, and invalid 400", async (t) => {
  const strictSchema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  }
  const nonStrictSchema = {
    type: "object",
    properties: { answer: { type: "string" }, note: { type: "string" } },
    required: ["answer"],
  }
  const invalidSchema = { type: "bogus_type" }

  assert.equal(validateBasicJsonSchema(strictSchema).valid, true)
  assert.equal(isStrictCompatibleJsonSchema(strictSchema), true)
  assert.equal(isStrictCompatibleJsonSchema(nonStrictSchema), false)
  assert.equal(validateBasicJsonSchema(invalidSchema).valid, false)

  const cfgNonStrict = resolveOutputSchemaConfig({ name: "my_out", schema: nonStrictSchema })
  assert.equal(cfgNonStrict.outputSchema, undefined)
  assert.match(cfgNonStrict.nonStrictSchemaDirective, /Output Format Requirement/)

  const mock = makeMockAsbFetch({ replyChunks: ['{"answer":"ok"}'] })
  const mgr = testSessions(t)
  const cred = { accessToken: "tok", accountId: "acct-schema" }

  // 1. Invalid schema returns HTTP 400 immediately without hitting ASB
  const badParsed = parseResponsesRequest({
    model: "gpt-6.2-sol",
    input: "hi",
    text: { format: { type: "json_schema", name: "bad", schema: invalidSchema } },
  })
  const badRes = await executeProtocolRequest(badParsed, cred, { fetchImpl: mock.fetchImpl, sessionManager: mgr, warmPool: false })
  assert.equal(badRes.status, 400)
  const badJson = await badRes.json()
  assert.equal(badJson.error.code, "invalid_json_schema")
  assert.equal(badJson.error.param, "text.format.schema")
  assert.equal(mock.calls.length, 0)

  // 2. Non-strict schema omits AddUserMessage.outputSchema and appends per-turn directive
  const nsParsed = parseChatRequest({
    model: "gpt-6.2-sol",
    messages: [{ role: "user", content: "hi" }],
    response_format: { type: "json_schema", json_schema: { name: "opt", schema: nonStrictSchema } },
  })
  const nsRes = await executeProtocolRequest(nsParsed, cred, { fetchImpl: mock.fetchImpl, sessionManager: mgr, warmPool: false })
  assert.equal(nsRes.status, 200)
  const addCall = mock.calls.find((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(addCall.request.outputSchema, undefined)
  assert.match(addCall.request.input.values[0].text.text, /Output Format Requirement/)

  // 3. Strict-compatible schema passes natively to AddUserMessage.outputSchema
  const stParsed = parseResponsesRequest({
    model: "gpt-6.2-sol",
    input: "hi strict",
    text: { format: { type: "json_schema", name: "strict_out", strict: true, schema: strictSchema } },
  })
  const stRes = await executeProtocolRequest(stParsed, cred, { fetchImpl: mock.fetchImpl, sessionManager: mgr, warmPool: false })
  assert.equal(stRes.status, 200)
  const stAdd = mock.calls.findLast((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
  assert.deepEqual(stAdd.request.outputSchema, strictSchema)
})

test("Prewarm injects config.model_context_window=872000 and isolates standby pool by window", async (t) => {
  const mock = makeMockAsbFetch({ replyChunks: ["OK"] })
  const mgr = testSessions(t)
  const cred = { accessToken: "tok", accountId: "acct-872k" }

  const p872 = parseResponsesRequest(
    { model: "gpt-6.3-astra", reasoning: { effort: "persistent" }, input: "hello 872k" },
    { defaultContextWindow: MAX_MODEL_CONTEXT_WINDOW },
  )
  const r1 = await executeProtocolRequest(p872, cred, { fetchImpl: mock.fetchImpl, sessionManager: mgr, warmPool: false })
  assert.equal(r1.status, 200)
  const pre1 = mock.calls.find((c) => c.method === RPC_METHODS.PREWARM)
  assert.equal(pre1.request.config.model_context_window, 872000)
  const add1 = mock.calls.find((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(add1.request.effort, "persistent")

  // Header override "default" disables model_context_window
  const pDef = parseResponsesRequest(
    { model: "gpt-6.3-astra", input: "hello default" },
    { defaultContextWindow: MAX_MODEL_CONTEXT_WINDOW, headerContextWindow: "default" },
  )
  const r2 = await executeProtocolRequest(pDef, cred, { fetchImpl: mock.fetchImpl, sessionManager: mgr, warmPool: false })
  assert.equal(r2.status, 200)
  const pre2 = mock.calls.findLast((c) => c.method === RPC_METHODS.PREWARM)
  assert.equal(pre2.request.config.model_context_window, undefined)
})

test("Prewarm HTTP 403 auto-falls back to relaxedSandbox and caches principal", async (t) => {
  const baseMock = makeMockAsbFetch({ replyChunks: ["RELAXED_OK"] })
  const prewarmPayloads = []
  const fetchImpl = async (url, init) => {
    const parsed = JSON.parse(String(init?.body || "{}"))
    if (parsed.method === RPC_METHODS.PREWARM) {
      prewarmPayloads.push(parsed.request)
      if (parsed.request.sandbox || parsed.request.approvalPolicy) {
        return Response.json({ message: "workspace policy denies sandbox override" }, { status: 403 })
      }
    }
    return baseMock.fetchImpl(url, init)
  }

  const mgr = testSessions(t)
  const cred = { accessToken: "tok", accountId: "acct-ws-403" }
  const events1 = []
  for await (const ev of executeAeonChildStream(cred, {
    model: "gpt-6.2-sol",
    inputItems: [{ text: { text: "hi" } }],
    sessionManager: mgr,
    warmPool: false,
    fetchImpl,
  })) {
    events1.push(ev)
  }
  assert.ok(events1.some((e) => e.type === "text_delta" && e.delta === "RELAXED_OK"))
  assert.equal(prewarmPayloads.length, 2)
  assert.ok(prewarmPayloads[0].sandbox)
  assert.equal(prewarmPayloads[1].sandbox, undefined)
  assert.equal(prewarmPayloads[1].approvalPolicy, undefined)
  assert.equal(mgr.isRelaxedPrincipal(cred), true)

  // Second turn skips straight to relaxed prewarm without another 403
  for await (const _ev of executeAeonChildStream(cred, {
    model: "gpt-6.2-sol",
    inputItems: [{ text: { text: "hi again" } }],
    sessionManager: mgr,
    warmPool: false,
    fetchImpl,
  })) {
    // consume
  }
  assert.equal(prewarmPayloads.length, 3)
  assert.equal(prewarmPayloads[2].sandbox, undefined)
})

test("Direct Codex Images API primary + fallback to aeon_child + multipart edit parsing", async (t) => {
  const cred = { accessToken: "tok", accountId: "acct-img" }
  const mgr = testSessions(t)
  const seenUrls = []
  const imgBase = makeMockImageFetch()

  // 1. Direct endpoint succeeds on first try
  const directFetch = async (url, init) => {
    seenUrls.push(String(url))
    if (String(url) === CHATGPT_CODEX_IMAGES_GEN_URL) {
      const body = JSON.parse(String(init.body))
      assert.equal(body.prompt, "a red cube")
      return Response.json({
        created: 1700000000,
        model: "gpt-image-2-codex",
        output_format: "png",
        data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg==", revised_prompt: "a sharp red cube" }],
      })
    }
    return imgBase.fetchImpl(url, init)
  }

  let completedMeta = null
  const rDirect = await executeImagesRequest(
    { model: "gpt-image-2", prompt: "a red cube", background: "transparent" },
    cred,
    { fetchImpl: directFetch, sessionManager: mgr, onComplete: (m) => { completedMeta = m } },
  )
  assert.equal(rDirect.status, 200)
  const jDirect = await rDirect.json()
  assert.equal(jDirect.model, "gpt-image-2-codex")
  assert.equal(jDirect.data[0].b64_json, "iVBORw0KGgoAAAANSUhEUg==")
  assert.equal(completedMeta.route, "direct")
  assert.equal(seenUrls[0], CHATGPT_CODEX_IMAGES_GEN_URL)

  // 2. Direct endpoint Cloudflare 403 falls back cleanly to aeon_child
  let fallbackMeta = null
  const cf403Fetch = async (url, init) => {
    if (String(url) === CHATGPT_CODEX_IMAGES_GEN_URL) {
      return new Response("<html>Cloudflare 403</html>", { status: 403, headers: { "content-type": "text/html" } })
    }
    return imgBase.fetchImpl(url, init)
  }
  const rFallback = await executeImagesRequest(
    { model: "gpt-image-2", prompt: "a blue cube" },
    cred,
    { fetchImpl: cf403Fetch, sessionManager: mgr, onComplete: (m) => { fallbackMeta = m } },
  )
  assert.equal(rFallback.status, 200)
  const jFallback = await rFallback.json()
  assert.match(jFallback.data[0].b64_json, /^iVBOR/)
  assert.equal(fallbackMeta.route, "aeon_child")

  // 3. Multipart /v1/images/edits parsing & direct edit routing
  const fd = new FormData()
  fd.set("prompt", "make it golden")
  fd.set("model", "gpt-image-2")
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  fd.set("image", new Blob([pngBytes], { type: "image/png" }), "in.png")
  const parsedEdit = await parseImageRequestPayload({ formData: fd, isEdit: true })
  assert.equal(parsedEdit.isEdit, true)
  assert.equal(parsedEdit.inputImages.length, 1)
  assert.match(parsedEdit.inputImages[0], /^data:image\/png;base64,/)

  let editPayload = null
  const editFetch = async (url, init) => {
    if (String(url) === CHATGPT_CODEX_IMAGES_EDIT_URL) {
      editPayload = JSON.parse(String(init.body))
      return Response.json({
        created: 1700000001,
        model: "gpt-image-2-codex",
        data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg==" }],
      })
    }
    return imgBase.fetchImpl(url, init)
  }
  const rEdit = await executeImagesRequest(parsedEdit, cred, { fetchImpl: editFetch, sessionManager: mgr })
  assert.equal(rEdit.status, 200)
  assert.equal(editPayload.images.length, 1)
})

test("Anthropic thinking.budget_tokens and trailing images on tool_result", () => {
  const p = parseAnthropicRequest({
    model: "gpt-6.2-sol",
    thinking: { type: "enabled", budget_tokens: 30000 },
    messages: [
      { role: "user", content: "inspect image" },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "snap", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "captured" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
          { type: "text", text: "note after image" },
        ],
      },
    ],
  })
  assert.equal(p.effort, "xhigh")
  assert.equal(p.toolResults.length, 1)
  assert.ok(Array.isArray(p.toolResults[0].content))
  assert.ok(p.toolResults[0].content.some((c) => c.type === "input_image" && c.image_url === "data:image/png;base64,QUJD"))
})

test("Plugin auto-retries once with forceRefresh on owned OAuth 401", async (t) => {
  const baseMock = makeMockAsbFetch({ replyChunks: ["REFRESHED_OK"] })
  const expiredJwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-own" } })
  const freshJwt = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 7200, "https://api.openai.com/auth": { chatgpt_account_id: "acct-own" } })

  let refreshCount = 0
  let persisted = null
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      refreshCount++
      return Response.json({ access_token: freshJwt, refresh_token: "rt_new" })
    }
    const authHdr = init?.headers?.Authorization || init?.headers?.authorization || ""
    if (authHdr === `Bearer ${expiredJwt}`) {
      return Response.json({ message: "token expired" }, { status: 401 })
    }
    return baseMock.fetchImpl(url, init)
  }

  const hooks = await CodexAeonPlugin({
    fetchImpl,
    client: { auth: { set: async (v) => { persisted = v } } },
    magpie: { option: () => false },
  })
  t.after(() => hooks.dispose())
  const stored = { type: "oauth", access: expiredJwt, refresh: "rt_old", expires: Date.now() + 3600_000, metadata: { source: "import", accountId: "acct-own" } }
  const loaded = await hooks.auth.loader(async () => stored)
  const res = await loaded.fetch("https://codex-cloud-backend.chatgpt.com/v1/responses", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi", stream: false }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).output_text, "REFRESHED_OK")
  assert.equal(refreshCount, 1)
  assert.equal(persisted?.body?.refresh, "rt_new")
})

test("Gateway serves /health.svg, embed=magpie iframe headers, and /v1/images/edits", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aeon-fusion-gw-"))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const fetchImpl = async (url, init) => {
    if (String(url) === CHATGPT_CODEX_IMAGES_EDIT_URL) {
      return Response.json({
        created: 1700000002,
        model: "gpt-image-2-codex",
        data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg==" }],
      })
    }
    return makeMockAsbFetch().fetchImpl(url, init)
  }
  const { server, store } = await createGatewayServer({
    statePath: path.join(tmpDir, "state.json"),
    apiKey: "ocae_fusion_test_key_123456",
    fetchImpl,
    allowLocalFallback: false,
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.() }))
  store.upsertAccount({ label: "acc1", auth: { access: "tok-1", accountId: "acct-1" } })
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  // 1. /health.svg + loopback CORS on /health
  const svgRes = await fetch(`${baseUrl}/health.svg`, { headers: { Origin: "http://127.0.0.1:3425" } })
  assert.equal(svgRes.status, 200)
  assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/)
  assert.equal(svgRes.headers.get("access-control-allow-origin"), "http://127.0.0.1:3425")

  // 2. Direct / keeps X-Frame-Options: DENY; ?embed=magpie allows loopback framing
  const directUi = await fetch(`${baseUrl}/`)
  assert.equal(directUi.headers.get("x-frame-options"), "DENY")
  const embedUi = await fetch(`${baseUrl}/?embed=magpie`)
  assert.equal(embedUi.headers.get("x-frame-options"), null)
  assert.match(embedUi.headers.get("content-security-policy") || "", /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\*/)

  // 3. POST /v1/images/edits via multipart/form-data
  const fd = new FormData()
  fd.set("prompt", "recolor blue")
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  fd.set("image", new Blob([pngBytes], { type: "image/png" }), "a.png")
  const editRes = await fetch(`${baseUrl}/v1/images/edits`, {
    method: "POST",
    headers: { Authorization: "Bearer ocae_fusion_test_key_123456" },
    body: fd,
  })
  assert.equal(editRes.status, 200)
  const editJson = await editRes.json()
  assert.equal(editJson.model, "gpt-image-2-codex")
  assert.equal(editJson.data[0].b64_json, "iVBORw0KGgoAAAANSUhEUg==")
})
