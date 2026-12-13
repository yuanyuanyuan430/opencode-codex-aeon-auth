import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import test from "node:test"
import { createGatewayServer, GatewayStateStore, maskEmail, maskSecret, sanitizeErrorMessage } from "../gateway.mjs"

function makeFakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${h}.${p}.sig`
}

async function withServer({ pluginFactory, bodyTimeoutMs, upstreamTimeoutMs, fetchImpl, apiKey = "ocae_test_secret_key_1234567890" } = {}, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocae-gw-test-"))
  const statePath = path.join(tmpDir, "gateway-state.json")
  const { server, store } = await createGatewayServer({ statePath, apiKey, pluginFactory, bodyTimeoutMs, upstreamTimeoutMs, fetchImpl, allowLocalFallback: false })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await fn({ baseUrl, store, statePath, apiKey })
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

test("GatewayStateStore generates strong API key, masks PII, and persists options securely", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocae-store-test-"))
  const statePath = path.join(tmpDir, "state.json")
  try {
    const store = new GatewayStateStore(statePath)
    const key = store.getApiKey()
    assert.ok(key.startsWith("ocae_") && key.length >= 40)
    assert.ok(!maskSecret(key).includes(key))
    assert.equal(maskEmail("alice@example.com"), "al***@example.com")
    assert.equal(store.getOption("ultrafast_mode", false), false)
    assert.equal(store.getOption("fast_mode", false), false)

    store.updateOptions({ ultrafast_mode: true, fast_mode: true, ultra_effort: true, unknown_key: "ignored" })
    const reloaded = new GatewayStateStore(statePath)
    assert.equal(reloaded.getApiKey(), key)
    assert.equal(reloaded.getOption("ultrafast_mode", false), true)
    assert.equal(reloaded.getOption("fast_mode", false), true)
    assert.equal(reloaded.getOption("ultra_effort", false), true)
    assert.equal(reloaded.getOption("unknown_key", "missing"), "missing")
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Gateway serves hardened Web UI, enforces method allow-list, and validates API keys", async () => {
  await withServer({}, async ({ baseUrl, apiKey }) => {
    const uiRes = await fetch(`${baseUrl}/`)
    assert.equal(uiRes.status, 200)
    assert.match(uiRes.headers.get("content-type") || "", /text\/html/)
    assert.match(uiRes.headers.get("content-security-policy") || "", /script-src 'self'/)
    assert.equal(uiRes.headers.get("x-content-type-options"), "nosniff")
    assert.equal(uiRes.headers.get("x-frame-options"), "DENY")
    assert.equal(uiRes.headers.get("cache-control"), "no-store")
    const html = await uiRes.text()
    assert.match(html, /Codex Aeon 网关控制台/)
    assert.match(html, /id="opt-ultrafast-mode"/)

    const jsRes = await fetch(`${baseUrl}/ui/app.js`)
    assert.equal(jsRes.status, 200)
    const cssRes = await fetch(`${baseUrl}/ui/app.css`)
    assert.equal(cssRes.status, 200)

    const putMethod = await fetch(`${baseUrl}/admin/options`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(putMethod.status, 405)

    const unauth = await fetch(`${baseUrl}/v1/models`)
    assert.equal(unauth.status, 401)

    const okStatus = await fetch(`${baseUrl}/admin/status`, {
      headers: { "X-Api-Key": apiKey },
    })
    assert.equal(okStatus.status, 200)

    const optsRes = await fetch(`${baseUrl}/admin/options`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ultrafast_mode: true, fast_mode: true }),
    })
    assert.equal(optsRes.status, 200)
    const optsJson = await optsRes.json()
    assert.equal(optsJson.options.ultrafast_mode, true)
    assert.equal(optsJson.options.fast_mode, true)
  })
})

test("Web UI session login enforces HttpOnly cookie, CSRF token, logout invalidation, and rate limit", async () => {
  await withServer({}, async ({ baseUrl, apiKey }) => {
    // Login with wrong key fails
    const badLogin = await fetch(`${baseUrl}/ui/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "wrong-secret" }),
    })
    assert.equal(badLogin.status, 401)

    // Login with valid key sets HttpOnly cookie and returns CSRF token
    const loginRes = await fetch(`${baseUrl}/ui/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey }),
    })
    assert.equal(loginRes.status, 200)
    const setCookie = loginRes.headers.get("set-cookie") || ""
    assert.match(setCookie, /ocae_sid=/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    const cookieHeader = setCookie.split(";")[0]
    const { csrfToken } = await loginRes.json()
    assert.ok(csrfToken && csrfToken.length >= 32)

    // Session GET works with cookie
    const sessRes = await fetch(`${baseUrl}/ui/session`, { headers: { Cookie: cookieHeader } })
    const sessJson = await sessRes.json()
    assert.equal(sessJson.authenticated, true)

    // POST with cookie but without CSRF token is rejected (403)
    const missingCsrf = await fetch(`${baseUrl}/admin/options`, {
      method: "POST",
      headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ fast_mode: true }),
    })
    assert.equal(missingCsrf.status, 403)

    // POST with cookie + valid CSRF token succeeds
    const withCsrf = await fetch(`${baseUrl}/admin/options`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        "X-CSRF-Token": csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fast_mode: true }),
    })
    assert.equal(withCsrf.status, 200)

    // Logout invalidates session
    const logoutRes = await fetch(`${baseUrl}/ui/logout`, {
      method: "POST",
      headers: { Cookie: cookieHeader, "X-CSRF-Token": csrfToken },
    })
    assert.equal(logoutRes.status, 200)

    const afterLogout = await fetch(`${baseUrl}/admin/status`, {
      headers: { Cookie: cookieHeader },
    })
    assert.equal(afterLogout.status, 401)

    // Exceeding login rate limit returns 429
    let got429 = false
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${baseUrl}/ui/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "wrong" }),
      })
      if (r.status === 429) {
        got429 = true
        break
      }
    }
    assert.equal(got429, true)
  })
})

test("Gateway forwards models, chat completions SSE, responses, and auth import through plugin", async () => {
  const jwt = makeFakeJwt({
    email: "dev@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_test", chatgpt_plan_type: "plus" },
  })

  const mockPluginFactory = async ({ client }) => ({
    auth: {
      async import(texts) {
        const parsed = JSON.parse(texts[0])
        if (!parsed.access_token) return [{ type: "failed", error: "missing token" }]
        return [
          {
            type: "success",
            provider: "codex-aeon",
            access: parsed.access_token,
            refresh: "rt_mock",
            expires: Date.now() + 3600_000,
            accountId: "dev@example.com",
            metadata: { accountId: "acct_test", email: "dev@example.com", plan: "plus" },
          },
        ]
      },
      async usage(getAuth) {
        const a = await getAuth()
        return a ? { user: "dev@example.com", plan: "Plus", windows: [] } : { error: "not signed in" }
      },
      async loader(getAuth) {
        const a = await getAuth()
        if (!a?.access) return {}
        return {
          baseURL: "https://codex-cloud-backend.chatgpt.com/v1",
          apiKey: a.access,
          async fetch(input) {
            const pathname = new URL(String(input)).pathname
            if (pathname.endsWith("/models")) {
              return Response.json({ object: "list", data: [{ id: "gpt-6.2-sol", object: "model" }] })
            }
            if (pathname.endsWith("/chat/completions")) {
              const encoder = new TextEncoder()
              const stream = new ReadableStream({
                start(controller) {
                  controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'))
                  controller.enqueue(encoder.encode("data: [DONE]\n\n"))
                  controller.close()
                },
              })
              return new Response(stream, {
                status: 200,
                headers: { "Content-Type": "text/event-stream; charset=utf-8" },
              })
            }
            await client.auth.set({ path: { id: "codex-aeon" }, body: { ...a, refreshedAt: 1 } })
            return Response.json({ id: "resp_1", status: "completed", pathname })
          },
        }
      },
    },
  })

  await withServer({ pluginFactory: mockPluginFactory }, async ({ baseUrl, apiKey }) => {
    const beforeImport = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(beforeImport.status, 503)

    const imp = await fetch(`${baseUrl}/admin/auth/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ authJson: { access_token: jwt } }),
    })
    assert.equal(imp.status, 200)
    const impJson = await imp.json()
    assert.equal(impJson.ok, true)
    assert.equal(impJson.emailMasked, "de***@example.com")

    const models = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    assert.equal(models.status, 200)
    const modelsJson = await models.json()
    assert.equal(modelsJson.data[0].id, "gpt-6.2-sol")

    const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/)
    const sseText = await sseRes.text()
    assert.match(sseText, /"content":"ok"/)
    assert.match(sseText, /\[DONE\]/)

    const respRes = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
    })
    assert.equal(respRes.status, 200)
    const respJson = await respRes.json()
    assert.equal(respJson.pathname, "/v1/responses")
  })
})

test("GatewayStateStore migrates legacy single auth and supports multi-account routing, key isolation, and stats", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocae-multi-test-"))
  const statePath = path.join(tmpDir, "legacy-state.json")
  const jwtA = makeFakeJwt({
    email: "alice@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_A", chatgpt_plan_type: "plus" },
  })
  const jwtB = makeFakeJwt({
    email: "bob@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_B", chatgpt_plan_type: "pro" },
  })

  // Write legacy v1 state before boot to verify automatic migration
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      apiKey: "ocae_admin_master_key_1234567890",
      auth: {
        type: "oauth",
        access: jwtA,
        refresh: "rt_A",
        expires: Date.now() + 3600_000,
        accountId: "alice@example.com",
        metadata: { accountId: "acct_A", email: "alice@example.com", plan: "plus" },
      },
    }),
    "utf8",
  )

  const seenTokens = []
  const mockPluginFactory = async () => ({
    auth: {
      async import(texts) {
        const parsed = JSON.parse(texts[0])
        const tok = parsed.access_token || parsed.tokens?.access_token
        if (!tok) return [{ type: "failed", error: "missing token" }]
        const isB = tok === jwtB
        return [
          {
            type: "success",
            provider: "codex-aeon",
            access: tok,
            refresh: isB ? "rt_B" : "rt_A",
            expires: Date.now() + 3600_000,
            accountId: isB ? "bob@example.com" : "alice@example.com",
            metadata: {
              accountId: isB ? "acct_B" : "acct_A",
              email: isB ? "bob@example.com" : "alice@example.com",
              plan: isB ? "pro" : "plus",
            },
          },
        ]
      },
      async usage() {
        return { user: "bob@example.com", plan: "Pro", windows: [] }
      },
      async loader(getAuth) {
        const a = await getAuth()
        if (!a?.access) return {}
        return {
          baseURL: "https://codex-cloud-backend.chatgpt.com/v1",
          apiKey: a.access,
          async fetch(input) {
            const fresh = await getAuth()
            seenTokens.push(fresh?.access)
            const pathname = new URL(String(input)).pathname
            if (pathname.endsWith("/responses")) {
              return Response.json({
                id: "resp_multi",
                status: "completed",
                usage: {
                  input_tokens: 120,
                  input_tokens_details: { cached_tokens: 30 },
                  output_tokens: 45,
                  output_tokens_details: { reasoning_tokens: 10 },
                  total_tokens: 165,
                },
              })
            }
            const enc = new TextEncoder()
            const stream = new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
                ctrl.enqueue(
                  enc.encode('data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":20,"total_tokens":100}}\n\n'),
                )
                ctrl.enqueue(enc.encode("data: [DONE]\n\n"))
                ctrl.close()
              },
            })
            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream; charset=utf-8" },
            })
          },
        }
      },
    },
  })

  const { server } = await createGatewayServer({
    statePath,
    apiKey: "ocae_admin_master_key_1234567890",
    pluginFactory: mockPluginFactory,
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const adminKey = "ocae_admin_master_key_1234567890"

  try {
    // 1. Migrated legacy account appears in /admin/accounts
    const list1 = await fetch(`${baseUrl}/admin/accounts`, {
      headers: { Authorization: `Bearer ${adminKey}` },
    }).then((r) => r.json())
    assert.equal(list1.accounts.length, 1)
    const acctA = list1.accounts[0]
    assert.equal(acctA.upstream.emailMasked, "al***@example.com")
    assert.equal(acctA.isDefault, true)

    const revealA = await fetch(`${baseUrl}/admin/accounts/reveal-key`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: acctA.id }),
    }).then((r) => r.json())
    const keyA = revealA.callerKey
    assert.ok(keyA.startsWith("ocae_key_"))

    // 2. Import second account (Bob) -> gets its own dedicated keyB
    const impB = await fetch(`${baseUrl}/admin/accounts/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Bob Pro", authJson: { access_token: jwtB } }),
    }).then((r) => r.json())
    assert.equal(impB.ok, true)
    const acctB = impB.account
    const keyB = acctB.callerKey
    assert.ok(keyB.startsWith("ocae_key_") && keyB !== keyA)

    // 3. Per-account caller key is blocked from /admin/*
    const forbiddenAdmin = await fetch(`${baseUrl}/admin/accounts`, {
      headers: { Authorization: `Bearer ${keyA}` },
    })
    assert.equal(forbiddenAdmin.status, 403)

    // 4. Calling with keyA routes strictly to Alice's token; calling with keyB routes strictly to Bob's token
    const rA = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keyA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-astra", input: "hello A" }),
    })
    assert.equal(rA.status, 200)
    await rA.json()
    assert.equal(seenTokens[0], jwtA)

    const rB = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keyB}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, messages: [{ role: "user", content: "hello B" }] }),
    })
    assert.equal(rB.status, 200)
    await rB.text()
    assert.equal(seenTokens[1], jwtB)

    // 5. Verify aggregated & per-account stats
    const statsRes = await fetch(`${baseUrl}/admin/stats`, {
      headers: { Authorization: `Bearer ${adminKey}` },
    }).then((r) => r.json())
    assert.equal(statsRes.stats.totalRequests, 2)
    assert.equal(statsRes.stats.successRequests, 2)
    assert.equal(statsRes.stats.inputTokens, 200)
    assert.equal(statsRes.stats.cachedInputTokens, 30)
    assert.equal(statsRes.stats.outputTokens, 65)
    assert.equal(statsRes.stats.reasoningOutputTokens, 10)
    assert.equal(statsRes.stats.totalTokens, 265)
    assert.equal(statsRes.stats.byModel["gpt-6.2-astra"].requests, 1)
    assert.equal(statsRes.stats.byModel["gpt-6.2-sol"].requests, 1)
    assert.equal(statsRes.stats.recent.length, 2)

    const statA = statsRes.accounts.find((a) => a.id === acctA.id).stats
    const statB = statsRes.accounts.find((a) => a.id === acctB.id).stats
    assert.equal(statA.totalTokens, 165)
    assert.equal(statB.totalTokens, 100)

    // 6. Rotating keyA invalidates old keyA and allows new key
    const rot = await fetch(`${baseUrl}/admin/accounts/rotate-key`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: acctA.id }),
    }).then((r) => r.json())
    assert.ok(rot.callerKey && rot.callerKey !== keyA)
    const oldDenied = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${keyA}` },
    })
    assert.equal(oldDenied.status, 401)
    const newAllowed = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rot.callerKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi" }),
    })
    assert.equal(newAllowed.status, 200)

    // 7. Disabling account B blocks keyB with 403
    await fetch(`${baseUrl}/admin/accounts/update`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: acctB.id, enabled: false }),
    })
    const disabledB = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keyB}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
    })
    assert.equal(disabledB.status, 403)

    // 8. Reset stats clears counters & recent cap is 100
    await fetch(`${baseUrl}/admin/stats/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey}` },
    })
    const afterReset = await fetch(`${baseUrl}/admin/stats`, {
      headers: { Authorization: `Bearer ${adminKey}` },
    }).then((r) => r.json())
    assert.equal(afterReset.stats.totalRequests, 0)
    assert.equal(afterReset.stats.totalTokens, 0)

    const capStore = new GatewayStateStore(path.join(tmpDir, "cap-state.json"))
    for (let i = 1; i <= 120; i++) {
      capStore.recordRequestStats({ path: "/v1/responses", model: `m-${i}`, status: 200 })
      capStore.recordErrorLog({ path: "/v1/responses", model: `m-${i}`, status: 502, message: `err-${i}` })
    }
    assert.equal(capStore.state.stats.recent.length, 100)
    assert.equal(capStore.state.stats.recent[0].model, "m-21")
    assert.equal(capStore.state.stats.recent[99].model, "m-120")
    assert.equal(capStore.state.stats.errorLogs.length, 100)
    assert.equal(capStore.state.stats.errorLogs[0].message, "err-21")
    assert.equal(capStore.state.stats.errorLogs[99].message, "err-120")
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Gateway records sanitized error logs (JSON + SSE + disabled account) up to 100 entries and supports reset", async () => {
  const redMsg = sanitizeErrorMessage("Upstream failed with Bearer eyJhbGciOiJSUzI1NiJ9.payload12345.sig99 and key ocae_key_1234567890abcdef")
  assert.equal(redMsg.includes("payload12345"), false)
  assert.equal(redMsg.includes("1234567890abcdef"), false)
  assert.match(redMsg, /Bearer \[REDACTED\]/)
  assert.match(redMsg, /\[REDACTED_KEY\]/)

  const jwt = makeFakeJwt({
    email: "err@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_err", chatgpt_plan_type: "plus" },
  })
  const mockPluginFactory = async () => ({
    auth: {
      async import() {
        return [
          {
            type: "success",
            provider: "codex-aeon",
            access: jwt,
            refresh: "rt_err",
            expires: Date.now() + 3600_000,
            accountId: "err@example.com",
            metadata: { accountId: "acct_err", email: "err@example.com", plan: "plus" },
          },
        ]
      },
      async usage() {
        return { user: "err@example.com", windows: [] }
      },
      async loader() {
        return {
          baseURL: "https://codex-cloud-backend.chatgpt.com/v1",
          apiKey: jwt,
          async fetch(input) {
            const pathname = new URL(String(input)).pathname
            if (pathname.endsWith("/responses")) {
              return Response.json(
                {
                  error: {
                    message: "Server overloaded with Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig01",
                    type: "overloaded_error",
                    code: "server_overloaded",
                  },
                },
                { status: 503 },
              )
            }
            const enc = new TextEncoder()
            const stream = new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(enc.encode('data: {"type":"error","message":"SSE stream aborted","code":"stream_failed"}\n\n'))
                ctrl.close()
              },
            })
            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream; charset=utf-8" },
            })
          },
        }
      },
    },
  })

  await withServer({ pluginFactory: mockPluginFactory }, async ({ baseUrl, apiKey }) => {
    const imp = await fetch(`${baseUrl}/admin/accounts/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "ErrAcct", authJson: { access_token: jwt } }),
    }).then((r) => r.json())
    const callerKey = imp.account.callerKey

    // 1. JSON 503 error
    const r503 = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${callerKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-astra", input: "hi" }),
    })
    assert.equal(r503.status, 503)
    await r503.json()

    // 2. SSE stream error event
    const rSse = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${callerKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(rSse.status, 200)
    await rSse.text()

    // 3. Account callerKey cannot read /admin/errors
    const denied = await fetch(`${baseUrl}/admin/errors`, {
      headers: { Authorization: `Bearer ${callerKey}` },
    })
    assert.equal(denied.status, 403)

    // 4. Admin reads /admin/errors (newest first) and sees sanitized details
    const errRes = await fetch(`${baseUrl}/admin/errors`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json())
    assert.equal(errRes.ok, true)
    assert.equal(errRes.max, 100)
    assert.equal(errRes.count, 2)
    assert.equal(errRes.errorLogs[0].errorCode, "stream_failed")
    assert.equal(errRes.errorLogs[0].message, "SSE stream aborted")
    assert.equal(errRes.errorLogs[1].status, 503)
    assert.equal(errRes.errorLogs[1].errorCode, "server_overloaded")
    assert.equal(errRes.errorLogs[1].message.includes("secretpayload"), false)
    assert.match(errRes.errorLogs[1].message, /Bearer \[REDACTED\]/)

    // 5. Reset errors clears errorLogs cleanly
    const resetRes = await fetch(`${baseUrl}/admin/errors/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json())
    assert.equal(resetRes.ok, true)

    const afterReset = await fetch(`${baseUrl}/admin/errors`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    }).then((r) => r.json())
    assert.equal(afterReset.count, 0)
  })
})

test("gateway sends 413 for declared and chunked oversized bodies and 408 for a stalled upload", async () => {
  await withServer({ bodyTimeoutMs: 80 }, async ({ baseUrl }) => {
    const upload = (framing, data) => new Promise((resolve, reject) => {
      const socket = net.createConnection(Number(new URL(baseUrl).port), "127.0.0.1", () => {
        socket.write(`POST /ui/login HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${framing}\r\n\r\n${data}`)
      })
      socket.once("error", reject)
      socket.on("data", (chunk) => {
        const status = /^HTTP\/1\.1 (\d+)/.exec(chunk.toString())?.[1]
        if (status) { resolve(Number(status)); socket.destroy() }
      })
    })
    assert.equal(await upload("Content-Length: 65536", "x".repeat(65536)), 413)
    assert.equal(await upload("Transfer-Encoding: chunked", "5000\r\n" + "x".repeat(20480) + "\r\n0\r\n\r\n"), 413)
    assert.equal(await upload("Content-Length: 16", "{"), 408)
  })
})

test("gateway upstream deadlines, early disconnects and SSE disconnects propagate to loader.fetch", async () => {
  let started, aborted
  const pluginFactory = async () => ({ auth: {
    loader: async () => ({
      async fetch(_url, { signal, body }) {
        const { stream } = JSON.parse(body.toString())
        started.resolve()
        signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        if (!stream) {
          await aborted.promise
          throw signal.reason
        }
        return new Response(new ReadableStream({
          start(ctrl) { ctrl.enqueue(new TextEncoder().encode(": open\n\n")) },
        }), { headers: { "content-type": "text/event-stream" } })
      },
    }),
  } })
  await withServer({ pluginFactory, upstreamTimeoutMs: 250 }, async ({ baseUrl, apiKey }) => {
    const headers = { "X-Api-Key": apiKey, "Content-Type": "application/json" }
    for (const mode of ["deadline", "disconnect", "sse"]) {
      started = Promise.withResolvers()
      aborted = Promise.withResolvers()
      const body = JSON.stringify({ stream: mode === "sse" })
      if (mode === "deadline") {
        const res = await fetch(baseUrl + "/v1/responses", { method: "POST", headers, body })
        assert.equal(res.status, 504)
        await res.text()
      } else {
        const socket = net.createConnection(Number(new URL(baseUrl).port), "127.0.0.1")
        const received = Promise.withResolvers()
        socket.once("data", received.resolve)
        socket.write(`POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nX-Api-Key: ${apiKey}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
        await started.promise
        if (mode === "sse") await received.promise
        socket.destroy()
      }
      let timeout
      try {
        await Promise.race([aborted.promise, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`upstream signal was not aborted on ${mode}`)), 1500)
        })])
      } finally { clearTimeout(timeout) }
    }
  })
})

test("real gateway plugin honors account routing, Ultrafast options and caller overrides on the ASB wire", async () => {
  const { makeMockAsbFetch } = await import("./helpers.mjs")
  const { RPC_METHODS } = await import("../lib/constants.mjs")
  const mock = makeMockAsbFetch()
  const accounts = []
  const upstream = async (url, init) => {
    if (JSON.parse(init.body).method === RPC_METHODS.ADD_USER_MESSAGE) {
      accounts.push(new Headers(init.headers).get("chatgpt-account-id"))
    }
    return mock.fetchImpl(url, init)
  }
  await withServer({ fetchImpl: upstream }, async ({ baseUrl, store, apiKey }) => {
    const entries = ["first", "second"].map((id) => store.upsertAccount({
      label: id, auth: { access: "fixture", accountId: id + "@example.invalid", metadata: { accountId: id } },
    }))
    store.updateOptions({ ultrafast_mode: true, ultra_effort: true, warm_thread_pool: false, reasoning_summary: false })
    for (const [i, acct] of entries.entries()) {
      const res = await fetch(baseUrl + "/v1/responses", {
        method: "POST", headers: {
          "x-api-key": acct.callerKey, "x-account-id": entries[1 - i].id,
          ...(i ? { "x-codex-service-tier": "fast" } : {}),
        },
        body: JSON.stringify({ input: "hello", model: "gpt-6.2-sol" }),
      })
      assert.equal(res.status, 200)
      assert.equal((await res.json()).output_text, "PONG")
    }
    const admissions = mock.calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
    assert.deepEqual(accounts, ["first", "second"])
    assert.deepEqual(admissions.map((c) => c.request.serviceTier.string), ["ultrafast", "fast"])
    assert.ok(admissions.every((c) => c.request.effort === "ultra" && c.request.summary === undefined))
    for (const entry of entries) store.updateAccount(entry.id, { enabled: false })
    const denied = await fetch(baseUrl + "/v1/models", { headers: { "x-api-key": apiKey } })
    assert.equal(denied.status, 403)
  })
})

test("gateway catalog reports observed windows and highest-effort mode leaves explicit effort alone", async () => {
  const { makeMockAsbFetch } = await import("./helpers.mjs")
  const { RPC_METHODS } = await import("../lib/constants.mjs")
  const mock = makeMockAsbFetch()
  await withServer({ fetchImpl: mock.fetchImpl }, async ({ baseUrl, store, apiKey }) => {
    store.upsertAccount({ label: "fixture", auth: { access: "fixture", accountId: "fixture" } })
    store.updateOptions({ ultra_effort: true, fast_mode: true, ultrafast_mode: true, warm_thread_pool: false })
    const headers = { authorization: "Bearer " + apiKey, "content-type": "application/json" }
    const maxRes = await fetch(baseUrl + "/v1/models", { headers })
    const maxRows = (await maxRes.json()).data
    assert.equal(maxRows.find((m) => m.id === "gpt-6.2-sol").context_length, 872000)
    assert.equal(maxRows.find((m) => m.id === "gpt-6.2-astra").context_length, 872000)
    store.updateOptions({ max_context_window: false })
    const res = await fetch(baseUrl + "/v1/models", { headers })
    const rows = (await res.json()).data
    assert.equal(rows.find((m) => m.id === "gpt-6.2-sol").context_length, 475000)
    assert.equal(rows.find((m) => m.id === "gpt-6.2-astra").context_length, 258400)
    for (const [model, reasoning, expectedEffort, expectedTier] of [
      ["gpt-6.2-sol", undefined, "ultra", "ultrafast"],
      ["gpt-6-luna", undefined, "max", "fast"],
      ["gpt-6.2-astra", { effort: "low" }, "low", "fast"],
    ]) {
      const res = await fetch(baseUrl + "/v1/responses", {
        method: "POST", headers, body: JSON.stringify({ model, input: "OK only", reasoning }),
      })
      assert.equal(res.status, 200)
      assert.equal((await res.json()).output_text, "PONG")
      const { request } = mock.calls.findLast((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
      assert.equal(request.effort, expectedEffort)
      assert.equal(request.serviceTier.string, expectedTier)
    }
  })
})
