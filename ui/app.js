"use strict"

let csrfToken = ""
let activeTab = "file"
let pendingFileText = ""
let pendingConfirm = new Map()
let statsTimer, statsPoll

const $ = (id) => document.getElementById(id)

function showToast(message, kind = "ok") {
  const area = $("toast-area")
  const item = document.createElement("div")
  item.className = `toast ${kind === "err" ? "toast-err" : "toast-ok"}`
  item.textContent = String(message || "")
  area.appendChild(item)
  setTimeout(() => item.remove(), 4200)
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US")
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {})
  const method = (options.method || "GET").toUpperCase()
  if (method !== "GET" && method !== "HEAD" && csrfToken) {
    headers.set("X-CSRF-Token", csrfToken)
  }
  return fetch(url, {
    ...options,
    credentials: "same-origin",
    headers,
  })
}

function stopStatsPolling() {
  clearTimeout(statsTimer)
  statsPoll?.abort()
  statsPoll = null
}

function scheduleStatsRefresh() {
  stopStatsPolling()
  if (document.hidden || $("view-main").classList.contains("hidden")) return
  const request = new AbortController()
  statsPoll = request
  statsTimer = setTimeout(async () => {
    try {
      await loadStats(request.signal)
    } catch {
      // Retry on the next refresh while the dashboard is visible.
    } finally {
      if (!request.signal.aborted) scheduleStatsRefresh()
    }
  }, 5000)
  statsTimer.unref?.()
}

function setLoggedInView(loggedIn) {
  if (loggedIn) {
    $("view-login").classList.add("hidden")
    $("view-main").classList.remove("hidden")
    $("btn-logout").classList.remove("hidden")
    $("ep-base").textContent = `${window.location.origin}/v1`
  } else {
    $("view-main").classList.add("hidden")
    $("btn-logout").classList.add("hidden")
    $("view-login").classList.remove("hidden")
  }
  scheduleStatsRefresh()
}

function showRevealedKeyBanner(label, key) {
  $("revealed-key-title").textContent = `账号「${label}」专属调用 Key（请妥善保存）：`
  $("revealed-key-value").textContent = key
  $("revealed-key-banner").classList.remove("hidden")
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(key).then(
      () => showToast("已复制到剪贴板", "ok"),
      () => {},
    )
  }
}

function armTwoStepButton(btn, key, originalLabel, confirmLabel, onConfirm) {
  const activeUntil = pendingConfirm.get(key) || 0
  if (Date.now() < activeUntil) {
    pendingConfirm.delete(key)
    btn.textContent = originalLabel
    onConfirm()
    return
  }
  pendingConfirm.set(key, Date.now() + 3500)
  btn.textContent = confirmLabel
  setTimeout(() => {
    if (pendingConfirm.get(key) && Date.now() >= pendingConfirm.get(key)) {
      pendingConfirm.delete(key)
      if (btn.isConnected) btn.textContent = originalLabel
    }
  }, 3600)
}

function renderStatus(data) {
  const pill = $("status-pill")
  const cnt = Number(data?.accountCount || 0)
  if (data?.upstream?.signedIn || cnt > 0) {
    pill.textContent = `在线 · ${cnt} 个账号`
    pill.className = "pill pill-ok"
  } else {
    pill.textContent = "待添加上游凭据"
    pill.className = "pill pill-warn"
  }
  const opts = data?.options || {}
  $("opt-ultrafast-mode").checked = Boolean(opts.ultrafast_mode)
  $("opt-fast-mode").checked = Boolean(opts.fast_mode)
  if ($("opt-max-context")) $("opt-max-context").checked = opts.max_context_window !== false
  $("opt-ultra-effort").checked = Boolean(opts.ultra_effort)
  $("opt-reasoning-summary").checked = opts.reasoning_summary !== false
  $("opt-warm-pool").checked = opts.warm_thread_pool !== false
}

function renderModels(list) {
  const select = $("test-model")
  select.replaceChildren()
  const items = Array.isArray(list) && list.length > 0 ? list : [{ id: "gpt-6.3-astra" }, { id: "gpt-6.2-sol" }, { id: "gpt-6.2-astra" }]
  for (const m of items) {
    const opt = document.createElement("option")
    opt.value = m.id
    opt.textContent = m.id
    select.appendChild(opt)
  }
}

function renderAccountSelector(accounts) {
  const sel = $("test-account")
  const prev = sel.value
  sel.replaceChildren()
  const defOpt = document.createElement("option")
  defOpt.value = ""
  defOpt.textContent = "默认路由账号"
  sel.appendChild(defOpt)
  for (const acct of accounts) {
    const opt = document.createElement("option")
    opt.value = acct.id
    opt.textContent = `${acct.label}${acct.isDefault ? " (默认)" : ""}${acct.enabled ? "" : " [已停用]"}`
    sel.appendChild(opt)
  }
  if (prev && accounts.some((a) => a.id === prev)) {
    sel.value = prev
  }
}

function renderAccounts(accounts) {
  const container = $("accounts-list")
  container.replaceChildren()
  renderAccountSelector(accounts)

  if (!Array.isArray(accounts) || accounts.length === 0) {
    const empty = document.createElement("div")
    empty.className = "muted"
    empty.textContent = "尚未添加任何 Access Token 账号，请在左侧导入 auth.json 或 Access Token。"
    container.appendChild(empty)
    return
  }

  for (const acct of accounts) {
    const card = document.createElement("div")
    card.className = `acct-card${acct.enabled ? "" : " acct-disabled"}`

    const head = document.createElement("div")
    head.className = "acct-head"

    const title = document.createElement("div")
    title.className = "acct-title"
    const nameEl = document.createElement("strong")
    nameEl.textContent = acct.label
    title.appendChild(nameEl)

    if (acct.isDefault) {
      const defBadge = document.createElement("span")
      defBadge.className = "pill pill-ok"
      defBadge.textContent = "默认"
      title.appendChild(defBadge)
    }
    const statusBadge = document.createElement("span")
    statusBadge.className = `pill ${acct.enabled ? "pill-ok" : "pill-err"}`
    statusBadge.textContent = acct.enabled ? "已启用" : "已停用"
    title.appendChild(statusBadge)
    if (acct.enabled && acct.cooldown?.until > Date.now()) {
      const badge = document.createElement("span")
      badge.className = "pill pill-warn"
      const reason = acct.cooldown.status === 401 ? "认证异常" : `HTTP ${acct.cooldown.status}`
      badge.textContent = `${reason} · 冷却至 ${new Date(acct.cooldown.until).toLocaleTimeString()}`
      title.appendChild(badge)
    }

    const actions = document.createElement("div")
    actions.className = "row"

    const btnUsage = document.createElement("button")
    btnUsage.type = "button"
    btnUsage.className = "btn btn-ghost btn-sm"
    btnUsage.textContent = "额度"
    btnUsage.addEventListener("click", () => loadUsageForAccount(acct))
    actions.appendChild(btnUsage)

    if (!acct.isDefault && acct.enabled) {
      const btnDefault = document.createElement("button")
      btnDefault.type = "button"
      btnDefault.className = "btn btn-ghost btn-sm"
      btnDefault.textContent = "设为默认"
      btnDefault.addEventListener("click", () => updateAccount(acct.id, { isDefault: true }))
      actions.appendChild(btnDefault)
    }

    const btnToggle = document.createElement("button")
    btnToggle.type = "button"
    btnToggle.className = "btn btn-ghost btn-sm"
    btnToggle.textContent = acct.enabled ? "停用" : "启用"
    btnToggle.addEventListener("click", () => updateAccount(acct.id, { enabled: !acct.enabled }))
    actions.appendChild(btnToggle)

    const btnDel = document.createElement("button")
    btnDel.type = "button"
    btnDel.className = "btn btn-danger-ghost btn-sm"
    btnDel.textContent = "删除"
    btnDel.addEventListener("click", () => {
      armTwoStepButton(btnDel, `del:${acct.id}`, "删除", "确认删除?", () => deleteAccount(acct.id))
    })
    actions.appendChild(btnDel)

    head.append(title, actions)

    const up = acct.upstream || {}
    const meta = document.createElement("div")
    meta.className = "acct-meta"
    const expStr = up.expires ? new Date(up.expires).toLocaleString() : "未知"
    const s = acct.stats || {}
    meta.textContent = `邮箱: ${up.emailMasked || "-"} · Plan: ${up.plan || "-"} · ${up.owned ? "OAuth 自动续期" : "单次 Token"} · 过期: ${expStr}`

    const statsMeta = document.createElement("div")
    statsMeta.className = "acct-meta"
    statsMeta.textContent = `账号尝试 ${fmtNum(s.totalRequests)} (成 ${fmtNum(s.successRequests)} / 败 ${fmtNum(s.errorRequests)}) · Tokens ${fmtNum(s.totalTokens)} (入 ${fmtNum(s.inputTokens)} / 出 ${fmtNum(s.outputTokens)})`

    const keyRow = document.createElement("div")
    keyRow.className = "acct-key-row"

    const keyLeft = document.createElement("div")
    keyLeft.className = "row"
    const keyLabel = document.createElement("span")
    keyLabel.className = "muted"
    keyLabel.textContent = "专属 Key:"
    const keyCode = document.createElement("code")
    keyCode.textContent = acct.callerKeyMasked || "-"
    keyLeft.append(keyLabel, keyCode)

    const keyActions = document.createElement("div")
    keyActions.className = "row"
    const btnReveal = document.createElement("button")
    btnReveal.type = "button"
    btnReveal.className = "btn btn-ghost btn-sm"
    btnReveal.textContent = "查看 / 复制 Key"
    btnReveal.addEventListener("click", () => revealAccountKey(acct))

    const btnRotate = document.createElement("button")
    btnRotate.type = "button"
    btnRotate.className = "btn btn-ghost btn-sm"
    btnRotate.textContent = "重置 Key"
    btnRotate.addEventListener("click", () => {
      armTwoStepButton(btnRotate, `rot:${acct.id}`, "重置 Key", "确认重置?", () => rotateAccountKey(acct))
    })

    keyActions.append(btnReveal, btnRotate)
    keyRow.append(keyLeft, keyActions)

    card.append(head, meta, statsMeta, keyRow)
    container.appendChild(card)
  }
}

function createCell(text) {
  const td = document.createElement("td")
  td.textContent = String(text ?? "-")
  return td
}

function renderStats(payload) {
  const s = payload?.stats || {}
  const accts = Array.isArray(payload?.accounts) ? payload.accounts : []
  const totalReqs = Number(s.totalRequests || 0)
  const okReqs = Number(s.successRequests || 0)
  const errReqs = Number(s.errorRequests || 0)
  const ratePct = totalReqs > 0 ? Math.round((okReqs / totalReqs) * 100) : 100
  const avgMs = totalReqs > 0 ? Math.round(Number(s.totalLatencyMs || 0) / totalReqs) : 0
  const enabledCount = accts.filter((a) => a.enabled).length

  $("kpi-requests").textContent = fmtNum(totalReqs)
  $("kpi-success-rate").textContent = `成功率 ${ratePct}% (成 ${fmtNum(okReqs)} / 败 ${fmtNum(errReqs)})`
  $("kpi-total-tokens").textContent = fmtNum(s.totalTokens)
  $("kpi-token-split").textContent = `输入 ${fmtNum(s.inputTokens)} / 输出 ${fmtNum(s.outputTokens)}`
  $("kpi-cache-rate").textContent = s.inputTokens ? `${(s.cacheHitRate * 100).toFixed(1)}%` : "—"
  $("kpi-token-details").textContent = `缓存 ${fmtNum(s.cachedInputTokens)} / 思考 ${fmtNum(s.reasoningOutputTokens)} Tokens`
  $("kpi-latency").textContent = `${fmtNum(avgMs)} ms`
  $("kpi-accounts").textContent = `${enabledCount} / ${accts.length} 个已启用账号`
  $("kpi-ttft").textContent = s.ttftSamples ? `${fmtNum(Math.round(s.avgTtftMs))} ms` : "—"
  $("kpi-ttft-samples").textContent = `${fmtNum(s.ttftSamples)} 次首个可见事件`
  $("kpi-hot-attach").textContent = fmtNum(s.hotAttachHits)
  $("kpi-hot-split").textContent = `会话 ${fmtNum(s.convHotAttachHits)} / 续接 ${fmtNum(s.chainHotAttachHits)} / 备用 ${fmtNum(s.standbyHotAttachHits)}`
  $("kpi-conv-reuse").textContent = fmtNum(s.convReuseHits)
  $("kpi-standby").textContent = `备用线程命中 ${fmtNum(s.standbyHits)}`
  $("kpi-failover").textContent = fmtNum(s.failoverCount)
  $("kpi-overflow").textContent = `上下文溢出恢复 ${fmtNum(s.overflowRecoveries)}`

  const modelsBody = $("stats-models-body")
  modelsBody.replaceChildren()
  const modelEntries = Object.entries(s.byModel || {}).sort((a, b) => (b[1]?.requests || 0) - (a[1]?.requests || 0))
  if (modelEntries.length === 0) {
    const tr = document.createElement("tr")
    const td = document.createElement("td")
    td.colSpan = 5
    td.className = "muted"
    td.textContent = "暂无调用记录"
    tr.appendChild(td)
    modelsBody.appendChild(tr)
  } else {
    for (const [modelId, m] of modelEntries) {
      const tr = document.createElement("tr")
      tr.append(
        createCell(modelId),
        createCell(`${fmtNum(m.requests)} (${fmtNum(m.success)}/${fmtNum(m.error)})`),
        createCell(`${fmtNum(m.inputTokens)} / ${fmtNum(m.cachedInputTokens)}`),
        createCell(`${fmtNum(m.outputTokens)} / ${fmtNum(m.reasoningOutputTokens)}`),
        createCell(fmtNum(m.totalTokens)),
      )
      modelsBody.appendChild(tr)
    }
  }

  const recentBody = $("stats-recent-body")
  recentBody.replaceChildren()
  const recent = Array.isArray(s.recent) ? s.recent.slice(0, 100) : []
  if (recent.length === 0) {
    const tr = document.createElement("tr")
    const td = document.createElement("td")
    td.colSpan = 5
    td.className = "muted"
    td.textContent = "暂无调用流水"
    tr.appendChild(td)
    recentBody.appendChild(tr)
  } else {
    for (const r of recent) {
      const tr = document.createElement("tr")
      const timeStr = r.at ? new Date(r.at).toLocaleTimeString() : "-"
      tr.append(
        createCell(timeStr),
        createCell(r.failoverCount ? `${r.accountLabel} · 切换 ${r.failoverCount} 次` : r.accountLabel || "-"),
        createCell(`${r.model || "-"} · ${r.path || ""}`),
        createCell(`${r.status} · ${r.latencyMs}ms`),
        createCell(fmtNum(r.totalTokens)),
      )
      recentBody.appendChild(tr)
    }
  }

  renderErrorLogs(s.errorLogs || [])
}

function renderErrorLogs(logs) {
  const body = $("error-logs-body")
  body.replaceChildren()
  const items = Array.isArray(logs) ? logs.slice(0, 100) : []
  const countEl = $("error-logs-count")
  countEl.textContent = String(items.length)
  countEl.className = `pill ${items.length > 0 ? "pill-err" : "pill-muted"}`

  if (items.length === 0) {
    const tr = document.createElement("tr")
    const td = document.createElement("td")
    td.colSpan = 6
    td.className = "muted"
    td.textContent = "暂无请求错误日志"
    tr.appendChild(td)
    body.appendChild(tr)
    return
  }

  for (const log of items) {
    const tr = document.createElement("tr")
    const timeStr = log.at ? new Date(log.at).toLocaleString() : "-"
    const codeStr = [log.status, log.errorCode || log.errorType].filter(Boolean).join(" · ")
    const msgCell = createCell(log.message || "-")
    msgCell.className = "err-msg-cell"
    tr.append(
      createCell(timeStr),
      createCell(log.failoverToAccountLabel ? `${log.accountLabel} → ${log.failoverToAccountLabel}` : log.accountLabel || "-"),
      createCell(`${log.model || "-"} · ${log.path || ""}`),
      createCell(codeStr),
      createCell(`${log.latencyMs || 0}ms`),
      msgCell,
    )
    body.appendChild(tr)
  }
}

async function loadErrorLogs() {
  const res = await apiFetch("/admin/errors")
  if (!res.ok) return
  const data = await res.json()
  renderErrorLogs(data.errorLogs || [])
}

async function loadAccounts() {
  const res = await apiFetch("/admin/accounts")
  if (!res.ok) return
  const data = await res.json()
  renderAccounts(data.accounts || [])
}

async function loadStats(signal) {
  const res = await apiFetch("/api/stats", { signal })
  if (res.status === 401) {
    csrfToken = ""
    setLoggedInView(false)
    return
  }
  if (!res.ok) return
  const data = await res.json()
  if (!signal?.aborted) renderStats(data)
}

async function loadModels() {
  const res = await apiFetch("/v1/models")
  if (!res.ok) {
    renderModels([])
    return
  }
  const payload = await res.json()
  renderModels(payload?.data || [])
}

async function refreshAll() {
  const res = await apiFetch("/admin/status")
  if (res.status === 401) {
    csrfToken = ""
    setLoggedInView(false)
    return false
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err?.error?.message || `HTTP ${res.status}`)
  }
  const data = await res.json()
  renderStatus(data)
  await Promise.all([loadAccounts(), loadStats()])
  if (data?.upstream?.signedIn || data?.accountCount > 0) {
    await loadModels().catch(() => {})
  } else {
    renderModels([])
  }
  return true
}

async function updateAccount(accountId, patch) {
  const res = await apiFetch("/admin/accounts/update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, ...patch }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    showToast(data?.error?.message || "更新失败", "err")
    return
  }
  await refreshAll()
  showToast("账号状态已更新", "ok")
}

async function deleteAccount(accountId) {
  const res = await apiFetch("/admin/accounts/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    showToast(data?.error?.message || "删除失败", "err")
    return
  }
  await refreshAll()
  showToast("账号已删除", "ok")
}

async function revealAccountKey(acct) {
  const res = await apiFetch("/admin/accounts/reveal-key", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: acct.id }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.callerKey) {
    showToast(data?.error?.message || "获取密钥失败", "err")
    return
  }
  showRevealedKeyBanner(acct.label, data.callerKey)
}

async function rotateAccountKey(acct) {
  const res = await apiFetch("/admin/accounts/rotate-key", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: acct.id }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.callerKey) {
    showToast(data?.error?.message || "重置 Key 失败", "err")
    return
  }
  await loadAccounts()
  showRevealedKeyBanner(`${acct.label} (新 Key)`, data.callerKey)
}

async function loadUsageForAccount(acct) {
  const res = await apiFetch(`/admin/auth/usage?accountId=${encodeURIComponent(acct.id)}`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    showToast(data?.error?.message || "读取额度失败", "err")
    return
  }
  renderUsage(acct.label, data)
}

async function checkSession() {
  try {
    const res = await apiFetch("/ui/session")
    const data = await res.json()
    if (data?.authenticated && data?.csrfToken) {
      csrfToken = data.csrfToken
      setLoggedInView(true)
      await refreshAll()
      return
    }
  } catch {}

  setLoggedInView(false)
  const health = await apiFetch("/health").then((r) => r.json()).catch(() => null)
  const pill = $("status-pill")
  if (health?.ok) {
    pill.textContent = health.signedIn ? `在线 · ${health.accountCount || 0} 个账号` : "网关在线（未登录控制台）"
    pill.className = "pill pill-muted"
  } else {
    pill.textContent = "网关异常"
    pill.className = "pill pill-warn"
  }
}

function switchTab(tab) {
  activeTab = tab
  for (const btn of document.querySelectorAll(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === tab)
  }
  $("panel-file").classList.toggle("hidden", tab !== "file")
  $("panel-json").classList.toggle("hidden", tab !== "json")
  $("panel-token").classList.toggle("hidden", tab !== "token")
}

function handleSelectedFile(file) {
  if (!file) return
  if (file.size > 512 * 1024) {
    showToast("auth.json 文件过大（上限 512KB）", "err")
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    pendingFileText = String(reader.result || "")
    $("dropzone-label").textContent = `已读取文件：${file.name}（${file.size} 字节）`
  }
  reader.onerror = () => {
    showToast("读取本地文件失败", "err")
  }
  reader.readAsText(file, "utf-8")
}

function renderUsage(label, data) {
  const box = $("usage-box")
  const container = $("usage-windows")
  container.replaceChildren()
  $("usage-title").textContent = `账户「${label}」额度与限流窗口（仅展示）`
  if (data?.error) {
    $("usage-balance").textContent = `读取失败: ${data.error}`
    box.classList.remove("hidden")
    return
  }
  $("usage-balance").textContent = data?.balance ? `余额: ${data.balance}` : (data?.plan || "")
  const wins = Array.isArray(data?.windows) ? data.windows : []
  if (wins.length === 0) {
    const empty = document.createElement("div")
    empty.className = "muted"
    empty.textContent = "暂无窗口限额数据"
    container.appendChild(empty)
  } else {
    for (const w of wins) {
      const pct = Math.max(0, Math.min(100, Number(w.used || 0)))
      const row = document.createElement("div")
      row.className = "usage-row"

      const labelRow = document.createElement("div")
      labelRow.className = "usage-label"
      const left = document.createElement("span")
      left.textContent = `${w.name || "window"} 已用`
      const right = document.createElement("span")
      right.textContent = `${pct}%`
      labelRow.append(left, right)

      const track = document.createElement("div")
      track.className = "bar-track"
      const fill = document.createElement("div")
      fill.className = "bar-fill"
      fill.style.width = `${pct}%`
      track.appendChild(fill)

      row.append(labelRow, track)
      container.appendChild(row)
    }
  }
  box.classList.remove("hidden")
}

async function runModelTest(e) {
  e.preventDefault()
  const model = $("test-model").value || "gpt-6.2-sol"
  const protocol = $("test-protocol").value
  const tier = $("test-tier").value
  const accountId = $("test-account").value
  const prompt = $("test-prompt").value.trim()
  if (!prompt) {
    showToast("请输入测试提示词", "err")
    return
  }

  const btn = $("btn-run-test")
  const out = $("test-output")
  const meta = $("test-meta")
  btn.disabled = true
  out.textContent = "请求发送中..."
  meta.textContent = ""

  const headers = { "Content-Type": "application/json" }
  if (tier) headers["X-Codex-Service-Tier"] = tier
  if (accountId) headers["X-Account-Id"] = accountId

  let url = "/v1/responses"
  let payload = { model, input: prompt, stream: false }
  if (protocol === "chat") {
    url = "/v1/chat/completions"
    payload = { model, messages: [{ role: "user", content: prompt }], stream: false }
  } else if (protocol === "anthropic") {
    url = "/v1/messages"
    payload = { model, max_tokens: 1024, messages: [{ role: "user", content: prompt }], stream: false }
  }

  const started = performance.now()
  try {
    const res = await apiFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    const elapsed = Math.round(performance.now() - started)
    meta.textContent = `HTTP ${res.status} · ${elapsed} ms`
    try {
      const parsed = JSON.parse(text)
      out.textContent = JSON.stringify(parsed, null, 2)
    } catch {
      out.textContent = text
    }
    await Promise.all([loadAccounts(), loadStats()]).catch(() => {})
  } catch (err) {
    out.textContent = `请求失败: ${err?.message || String(err)}`
  } finally {
    btn.disabled = false
  }
}

document.addEventListener("DOMContentLoaded", () => {
  for (const btn of document.querySelectorAll(".tab")) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab))
  }

  const dropzone = $("dropzone")
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault()
    dropzone.classList.add("dragover")
  })
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"))
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault()
    dropzone.classList.remove("dragover")
    handleSelectedFile(e.dataTransfer?.files?.[0])
  })
  $("auth-file-input").addEventListener("change", (e) => {
    handleSelectedFile(e.target?.files?.[0])
  })

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault()
    const apiKey = $("login-key").value.trim()
    if (!apiKey) return
    const btn = $("btn-login")
    btn.disabled = true
    try {
      const res = await fetch("/ui/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        showToast(data?.error?.message || `登录失败 (HTTP ${res.status})`, "err")
        return
      }
      $("login-key").value = ""
      csrfToken = data.csrfToken || ""
      setLoggedInView(true)
      await refreshAll()
      showToast("登录成功", "ok")
    } catch (err) {
      showToast(err?.message || "网络错误", "err")
    } finally {
      btn.disabled = false
    }
  })

  $("btn-logout").addEventListener("click", async () => {
    await apiFetch("/ui/logout", { method: "POST" }).catch(() => {})
    csrfToken = ""
    pendingFileText = ""
    $("revealed-key-banner").classList.add("hidden")
    setLoggedInView(false)
    showToast("已安全退出", "ok")
  })

  $("btn-hide-key-banner").addEventListener("click", () => {
    $("revealed-key-banner").classList.add("hidden")
    $("revealed-key-value").textContent = "-"
  })

  $("btn-refresh-accounts").addEventListener("click", async () => {
    await refreshAll()
    showToast("账号列表已刷新", "ok")
  })

  $("btn-refresh-stats").addEventListener("click", async () => {
    await Promise.all([loadAccounts(), loadStats()])
    showToast("统计已刷新", "ok")
  })

  const resetBtn = $("btn-reset-stats")
  resetBtn.addEventListener("click", () => {
    armTwoStepButton(resetBtn, "reset-stats", "清空统计", "确认清空?", async () => {
      const res = await apiFetch("/admin/stats/reset", { method: "POST" })
      if (!res.ok) {
        showToast("清空失败", "err")
        return
      }
      await Promise.all([loadAccounts(), loadStats()])
      showToast("统计数据已清空", "ok")
    })
  })

  $("btn-refresh-errors").addEventListener("click", async () => {
    await loadErrorLogs()
    showToast("错误日志已刷新", "ok")
  })

  const resetErrorsBtn = $("btn-reset-errors")
  resetErrorsBtn.addEventListener("click", () => {
    armTwoStepButton(resetErrorsBtn, "reset-errors", "清空错误日志", "确认清空?", async () => {
      const res = await apiFetch("/admin/errors/reset", { method: "POST" })
      if (!res.ok) {
        showToast("清空错误日志失败", "err")
        return
      }
      await loadErrorLogs()
      showToast("错误日志已清空", "ok")
    })
  })

  $("import-form").addEventListener("submit", async (e) => {
    e.preventDefault()
    const label = $("import-label").value.trim()
    const setDefault = $("import-set-default").checked
    let body = { label, setDefault }
    if (activeTab === "file") {
      if (!pendingFileText.trim()) {
        showToast("请先选择或拖拽 auth.json 文件", "err")
        return
      }
      body.authJson = pendingFileText
    } else if (activeTab === "json") {
      const txt = $("import-json-text").value.trim()
      if (!txt) {
        showToast("请粘贴 auth.json 内容", "err")
        return
      }
      body.authJson = txt
    } else {
      const tok = $("import-token-text").value.trim()
      if (!tok) {
        showToast("请粘贴 Access Token", "err")
        return
      }
      body.accessToken = tok
    }

    const btn = $("btn-import")
    btn.disabled = true
    try {
      const res = await apiFetch("/admin/accounts/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        showToast(data?.error?.message || `导入失败 (HTTP ${res.status})`, "err")
        return
      }
      $("import-label").value = ""
      $("import-set-default").checked = false
      $("import-json-text").value = ""
      $("import-token-text").value = ""
      pendingFileText = ""
      $("dropzone-label").textContent = "点击选择本地 auth.json 或拖拽文件到此区域"
      await refreshAll()
      if (data?.account?.callerKey) {
        showRevealedKeyBanner(data.account.label, data.account.callerKey)
      }
      showToast("账号验证并导入成功", "ok")
    } catch (err) {
      showToast(err?.message || "导入失败", "err")
    } finally {
      btn.disabled = false
    }
  })

  $("options-form").addEventListener("submit", async (e) => {
    e.preventDefault()
    const btn = $("btn-save-options")
    btn.disabled = true
    try {
      const res = await apiFetch("/admin/options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ultrafast_mode: $("opt-ultrafast-mode").checked,
          fast_mode: $("opt-fast-mode").checked,
          max_context_window: $("opt-max-context") ? $("opt-max-context").checked : true,
          ultra_effort: $("opt-ultra-effort").checked,
          reasoning_summary: $("opt-reasoning-summary").checked,
          warm_thread_pool: $("opt-warm-pool").checked,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        showToast(data?.error?.message || "保存失败", "err")
        return
      }
      showToast("网关选项已保存", "ok")
    } catch (err) {
      showToast(err?.message || "保存失败", "err")
    } finally {
      btn.disabled = false
    }
  })

  $("btn-load-models").addEventListener("click", async () => {
    await loadModels()
    showToast("模型列表已更新", "ok")
  })

  $("test-form").addEventListener("submit", runModelTest)

  document.addEventListener("visibilitychange", scheduleStatsRefresh)
  window.addEventListener("pagehide", stopStatsPolling)
  window.addEventListener("pageshow", scheduleStatsRefresh)
  checkSession()
})
