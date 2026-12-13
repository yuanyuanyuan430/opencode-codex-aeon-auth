import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OAUTH_CLIENT_ID, OAUTH_TOKEN_URL } from "./constants.mjs"

export function defaultCodexAuthPath() {
  if (process.env.CODEX_AUTH_PATH?.trim()) {
    return path.resolve(process.env.CODEX_AUTH_PATH.trim())
  }
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex")
  return path.join(codexHome, "auth.json")
}

export function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
  } catch {
    return null
  }
}

export function sanitizeUpstreamAccountId(raw) {
  const v = String(raw || "").trim()
  if (!v) return ""
  if (v.includes("@") || /\s/.test(v)) return ""
  if (v === "codex-local" || v === "codex-imported") return ""
  return v
}

export function extractTokenMeta(accessToken, idToken, explicitAccountId = "") {
  const accessPayload = decodeJwtPayload(accessToken) || {}
  const idPayload = decodeJwtPayload(idToken) || {}
  const authClaim =
    accessPayload["https://api.openai.com/auth"] ||
    idPayload["https://api.openai.com/auth"] ||
    {}
  const profileClaim =
    accessPayload["https://api.openai.com/profile"] ||
    idPayload["https://api.openai.com/profile"] ||
    {}

  const jwtAccountId = sanitizeUpstreamAccountId(
    authClaim.chatgpt_account_id ||
      accessPayload.account_id ||
      idPayload.account_id ||
      "",
  )
  const accountId = sanitizeUpstreamAccountId(explicitAccountId) || jwtAccountId

  const email =
    profileClaim.email ||
    idPayload.email ||
    accessPayload.email ||
    ""

  const plan =
    authClaim.chatgpt_plan_type ||
    authClaim.plan_type ||
    ""

  const expSec = Number(accessPayload.exp)
  const expires = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0
  const userId = authClaim.chatgpt_user_id || authClaim.user_id || idPayload.sub || accessPayload.sub || ""
  const isFedramp = authClaim.chatgpt_account_is_fedramp === true

  return { accountId, email, plan, expires, userId, isFedramp }
}

export function parseCodexAuthText(rawText, sourceLabel = "auth.json") {
  let parsed
  try {
    parsed = JSON.parse(String(rawText || ""))
  } catch {
    throw new Error(`${sourceLabel} is not valid JSON`)
  }
  const tokens = parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : parsed
  const accessToken = String(tokens?.access_token || tokens?.access || "").trim()
  const refreshToken = String(tokens?.refresh_token || tokens?.refresh || "").trim()
  const idToken = String(tokens?.id_token || "").trim()
  const explicitAccountId = String(tokens?.account_id || parsed?.account_id || "").trim()

  if (!accessToken) {
    throw new Error(`${sourceLabel} does not contain tokens.access_token`)
  }

  const meta = extractTokenMeta(accessToken, idToken, explicitAccountId)
  return {
    accessToken,
    refreshToken,
    idToken,
    accountId: meta.accountId,
    email: meta.email,
    plan: meta.plan,
    expires: meta.expires,
    userId: meta.userId,
    isFedramp: meta.isFedramp,
    lastRefresh: parsed?.last_refresh || "",
    source: sourceLabel,
  }
}

export function defaultMagpieLoginsPath() {
  if (process.env.MAGPIE_LOGINS_PATH?.trim()) {
    return path.resolve(process.env.MAGPIE_LOGINS_PATH.trim())
  }
  const base = process.env.MAGPIE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "magpie")
  return path.join(base, "logins.json")
}

export function readMagpieCodexAuth(filePath = defaultMagpieLoginsPath(), accountId = "") {
  if (!fs.existsSync(filePath)) return null
  try {
    const list = JSON.parse(fs.readFileSync(filePath, "utf8"))
    if (!Array.isArray(list)) return null
    const candidates = []
    for (const item of list) {
      if (!item || item.agent !== "codex" || !item.auth) continue
      try {
        const parsed = parseCodexAuthText(JSON.stringify(item.auth), `${filePath}#${item.id || "codex"}`)
        if (!parsed.email && typeof item.user === "string") parsed.email = item.user
        if (!parsed.plan && typeof item.plan === "string") parsed.plan = item.plan
        parsed.source = "magpie-codex"
        if (!accountId || parsed.accountId === accountId) candidates.push(parsed)
      } catch {}
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => (b.expires || 0) - (a.expires || 0))
    return candidates[0]
  } catch {
    return null
  }
}

export function readLocalCodexAuth(filePath = defaultCodexAuthPath(), { source, accountId = "" } = {}) {
  const found = []
  if (source !== "magpie-codex" && fs.existsSync(filePath)) {
    try {
      const text = fs.readFileSync(filePath, "utf8")
      const parsed = parseCodexAuthText(text, filePath)
      if (!accountId || accountId === parsed.accountId) found.push(parsed)
    } catch {}
  }
  const fromMagpie = source !== "codex-cli" && readMagpieCodexAuth(undefined, accountId)
  if (fromMagpie) found.push(fromMagpie)
  if (found.length === 0) return null
  // Prefer the credential with the latest expiry timestamp.
  found.sort((a, b) => (b.expires || 0) - (a.expires || 0))
  return found[0]
}

const inFlightRefreshes = new Map()

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException("The operation was aborted.", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      },
    )
  })
}

export async function refreshOAuthToken(refreshToken, fetchImpl = fetch, signal) {
  if (!refreshToken) {
    const err = new Error("No refresh token available")
    err.signIn = "expired"
    throw err
  }
  const key = String(refreshToken)
  let shared = inFlightRefreshes.get(key)
  if (!shared) {
    shared = (async () => {
      const res = await fetchImpl(OAUTH_TOKEN_URL, {
        signal: AbortSignal.timeout(30_000),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: OAUTH_CLIENT_ID,
          refresh_token: key,
        }),
      })
      const text = await res.text()
      let data = {}
      try {
        data = JSON.parse(text)
      } catch {}
      if (!res.ok) {
        const msg = data?.error_description || data?.error?.message || data?.error || `HTTP ${res.status}`
        const err = new Error(`OpenAI OAuth refresh failed: ${msg}`)
        if (res.status === 400 || res.status === 401 || /invalid_grant|revoked|expired/i.test(String(msg))) {
          err.signIn = "expired"
        }
        throw err
      }
      const accessToken = String(data.access_token || "").trim()
      const nextRefresh = String(data.refresh_token || key).trim()
      const idToken = String(data.id_token || "").trim()
      if (!accessToken) {
        throw new Error("OpenAI OAuth refresh returned no access_token")
      }
      const meta = extractTokenMeta(accessToken, idToken)
      const expires =
        meta.expires ||
        (Number.isFinite(Number(data.expires_in)) ? Date.now() + Number(data.expires_in) * 1000 : Date.now() + 3600 * 1000)

      return {
        accessToken,
        refreshToken: nextRefresh,
        idToken,
        accountId: meta.accountId,
        email: meta.email,
        plan: meta.plan,
        expires,
        userId: meta.userId,
        isFedramp: meta.isFedramp,
      }
    })().finally(() => {
      if (inFlightRefreshes.get(key) === shared) {
        inFlightRefreshes.delete(key)
      }
    })
    inFlightRefreshes.set(key, shared)
  }
  return raceWithSignal(shared, signal)
}

/**
 * Resolve a live upstream credential from (in order):
 * 1. Stored Magpie plugin auth record (auto-syncing fresher ~/.codex/auth.json if source === "codex-cli")
 * 2. Local ~/.codex/auth.json
 */
export async function resolveUpstreamCredential(storedAuth, { allowLocalFallback = true, fetchImpl = fetch, signal, forceRefresh = false } = {}) {
  const now = Date.now()

  // Extract from Magpie plugin-auth record
  if (storedAuth && (storedAuth.access || storedAuth.key)) {
    const md = storedAuth.metadata && typeof storedAuth.metadata === "object" ? storedAuth.metadata : {}
    const isBorrowedLocal = md.source === "codex-cli" || md.source === "magpie-codex"
    let accessToken = String(storedAuth.access || storedAuth.key || "").trim()
    let refreshToken = isBorrowedLocal ? "" : String(storedAuth.refresh || md.refreshToken || "").trim()
    let idToken = String(md.idToken || "").trim()
    const tokenMeta = extractTokenMeta(accessToken, idToken)
    const legacyId = Object.hasOwn(md, "accountId") ? "" : storedAuth.accountId
    let accountId = String(md.accountId || tokenMeta.accountId || legacyId || "").trim()
    let expires = Number(storedAuth.expires || 0)

    // If this account tracks local Codex CLI/Desktop or Magpie Codex login, pick up fresher tokens automatically
    // without ever borrowing or spending the external app's rotating refresh_token.
    if (isBorrowedLocal) {
      try {
        const local = readLocalCodexAuth(md.authPath || defaultCodexAuthPath(), { source: md.source, accountId })
        if (local && local.accessToken && (!expires || (local.expires && local.expires > expires))) {
          accessToken = local.accessToken
          idToken = local.idToken || idToken
          accountId = local.accountId || accountId
          expires = local.expires || expires
        }
      } catch {
        // Keep stored token if file is temporarily locked/missing.
      }
    }

    const meta = isBorrowedLocal ? extractTokenMeta(accessToken, idToken, accountId) : tokenMeta
    accountId = sanitizeUpstreamAccountId(accountId) || meta.accountId
    const userId = meta.userId || String(md.userId || "").trim()
    const isFedramp = meta.isFedramp === true || md.isFedramp === true
    expires = expires || meta.expires

    // If expired (within 2 minutes) or forceRefresh requested and we own a refresh token, refresh it (single-flight deduplicated).
    if (!isBorrowedLocal && refreshToken && (forceRefresh || (expires > 0 && expires - now < 120_000))) {
      const refreshed = await refreshOAuthToken(refreshToken, fetchImpl, signal)
      return {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        idToken: refreshed.idToken || idToken,
        accountId: refreshed.accountId || accountId,
        email: refreshed.email || meta.email,
        plan: refreshed.plan || meta.plan,
        userId: refreshed.userId || userId,
        isFedramp: refreshed.isFedramp === true || isFedramp,
        expires: refreshed.expires,
        refreshed: true,
        owned: true,
      }
    }

    return {
      accessToken,
      refreshToken,
      idToken,
      accountId,
      email: meta.email || md.email || "",
      plan: meta.plan || md.plan || "",
      userId,
      isFedramp,
      expires,
      refreshed: false,
      owned: !isBorrowedLocal,
    }
  }

  if (allowLocalFallback) {
    const local = readLocalCodexAuth()
    if (local) {
      // Never spend another app's rotating refresh_token (~/.codex/auth.json or Magpie logins.json)
      // because we do not own writes to those files.
      return { ...local, refreshed: false, owned: false }
    }
  }

  return null
}
