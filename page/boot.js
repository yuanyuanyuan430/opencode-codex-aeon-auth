(async () => {
  const DEFAULT_PORT = 14327
  const bar = document.getElementById("bar")
  const msg = document.getElementById("msg")
  const hint = document.getElementById("hint")
  const actions = document.getElementById("actions")
  const retryBtn = document.getElementById("retryBtn")
  const directBtn = document.getElementById("directBtn")

  const setBar = (pct, bad) => {
    if (bar) bar.style.width = `${pct}%`
    if (bar?.parentElement) bar.parentElement.classList.toggle("bad", !!bad)
  }
  const say = (text, bad) => {
    if (!msg) return
    msg.textContent = text
    msg.classList.toggle("bad", !!bad)
  }
  const withTimeout = (promise, ms) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])

  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en"
  let theme = ""
  let port = DEFAULT_PORT

  setBar(20)
  try {
    const info = await withTimeout(window.magpie?.ready, 1500)
    if (info) {
      if (typeof info.lang === "string" && info.lang) {
        lang = info.lang.toLowerCase().startsWith("zh") ? "zh" : "en"
      }
      if (typeof info.dark === "boolean") {
        theme = info.dark ? "dark" : "light"
        document.documentElement.setAttribute("data-theme", theme)
      }
    }
  } catch {}

  try {
    const opts = await withTimeout(window.magpie?.options?.get?.(), 1000)
    const n = Number(opts?.port)
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n
  } catch {}

  const targetUrl = new URL(`http://127.0.0.1:${port}/`)
  targetUrl.searchParams.set("embed", "magpie")
  targetUrl.searchParams.set("lang", lang)
  if (theme) targetUrl.searchParams.set("theme", theme)
  const directUrl = `http://127.0.0.1:${port}/`

  if (directBtn) {
    directBtn.href = directUrl
    directBtn.textContent = lang === "zh" ? "浏览器打开" : "Open in Browser"
  }
  if (retryBtn) {
    retryBtn.textContent = lang === "zh" ? "重试连接" : "Retry"
  }

  const probeHealth = async (timeoutMs = 2000) => {
    const ctl = typeof AbortController === "function" ? new AbortController() : null
    const timer = setTimeout(() => ctl?.abort(), timeoutMs)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health?t=${Date.now()}`, {
        cache: "no-store",
        signal: ctl?.signal,
      })
      clearTimeout(timer)
      return res.ok
    } catch {
      clearTimeout(timer)
      return new Promise((resolve) => {
        const img = new Image()
        const t = setTimeout(() => resolve(false), timeoutMs)
        img.onload = () => { clearTimeout(t); resolve(true) }
        img.onerror = () => { clearTimeout(t); resolve(false) }
        img.src = `http://127.0.0.1:${port}/health.svg?t=${Date.now()}`
      })
    }
  }

  const connect = async () => {
    if (hint) hint.hidden = true
    if (actions) actions.hidden = true
    for (let i = 1; i <= 5; i++) {
      setBar(25 + i * 14, false)
      say(
        lang === "zh"
          ? (i === 1 ? "正在连接本地多号网关…" : `正在重试连接 (${i}/5)…`)
          : (i === 1 ? "Connecting to local gateway…" : `Retrying (${i}/5)…`),
        false,
      )
      if (await probeHealth(1800)) {
        setBar(100, false)
        say(lang === "zh" ? "控制台已就绪，正在进入…" : "Console ready, opening…", false)
        setTimeout(() => { location.replace(targetUrl.href) }, 50)
        return
      }
      await new Promise((r) => setTimeout(r, 450))
    }
    setBar(100, true)
    say(lang === "zh" ? `本地网关暂未响应 (127.0.0.1:${port})` : `Local gateway unavailable (127.0.0.1:${port})`, true)
    if (hint) {
      hint.textContent =
        lang === "zh"
          ? `未检测到 127.0.0.1:${port} 运行中的 gateway.mjs。可先启动本机 Codex Aeon 网关，或直接用 Magpie 内置渠道调用。`
          : `No running gateway.mjs detected on 127.0.0.1:${port}. Start gateway.mjs or use the built-in Magpie provider directly.`
      hint.hidden = false
    }
    if (actions) actions.hidden = false
  }

  retryBtn?.addEventListener("click", () => { connect() })
  await connect()
})()
