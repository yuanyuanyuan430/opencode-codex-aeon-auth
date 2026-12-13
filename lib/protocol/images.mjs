// OpenAI Images API payload parsing (JSON + multipart/form-data) and direct Codex Images execution with Aeon fallback.
import {
  DEFAULT_IMAGE_MODEL_ID,
  isImageGenerationModel,
  normalizeServiceTier,
  resolveImageBackendModel,
  stripProviderPrefix,
} from "../constants.mjs"
import { AsbRpcError, callDirectCodexImages } from "../aeon/rpc.mjs"
import { defaultSessionManager, executeAeonChildStream } from "../aeon-client.mjs"

function detectImageMimeFromBuffer(buf, fallbackMime = "") {
  if (buf && buf.length >= 12) {
    if (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) {
      return "image/png"
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg"
    if (
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
      return "image/webp"
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif"
  }
  const cleanFallback = String(fallbackMime || "").split(";")[0].trim().toLowerCase()
  if (cleanFallback.startsWith("image/")) return cleanFallback
  return "image/png"
}

async function formImageEntryToDataUrl(entry) {
  if (!entry) return null
  if (typeof entry === "string") {
    const trimmed = entry.trim()
    if (!trimmed) return null
    if (/^(data:image\/|https?:\/\/)/i.test(trimmed)) return trimmed
    return `data:image/png;base64,${trimmed.replace(/\s+/g, "")}`
  }
  if (typeof entry.arrayBuffer === "function") {
    const ab = await entry.arrayBuffer()
    const buf = Buffer.from(ab)
    if (buf.length === 0) return null
    const mime = detectImageMimeFromBuffer(buf, entry.type)
    return `data:${mime};base64,${buf.toString("base64")}`
  }
  return null
}

function collectJsonImageUrls(rawVal) {
  const out = []
  const items = Array.isArray(rawVal) ? rawVal : rawVal ? [rawVal] : []
  for (const item of items) {
    if (!item) continue
    if (typeof item === "string") {
      const trimmed = item.trim()
      if (!trimmed) continue
      out.push(/^(data:image\/|https?:\/\/)/i.test(trimmed) ? trimmed : `data:image/png;base64,${trimmed.replace(/\s+/g, "")}`)
    } else if (typeof item === "object") {
      const url = item.image_url || item.url || (typeof item.image === "string" ? item.image : item.image?.url)
      if (typeof url === "string" && url.trim()) {
        out.push(url.trim())
      } else if (typeof item.b64_json === "string" && item.b64_json.trim()) {
        out.push(`data:image/png;base64,${item.b64_json.trim().replace(/\s+/g, "")}`)
      }
    }
  }
  return out
}

export function normalizeBase64ImageData(raw) {
  if (typeof raw !== "string") return ""
  let s = raw.trim()
  if (!s) return ""
  const m = s.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/is)
  if (m) s = m[1]
  return s.replace(/\s+/g, "")
}

/**
 * Parses an OpenAI Images API request (/v1/images/generations or /v1/images/edits)
 * from either application/json or multipart/form-data.
 */
export async function parseImageRequestPayload({ contentType = "", rawBody = null, formData = null, isEdit = false } = {}) {
  const ct = String(contentType || "").toLowerCase()
  let fields = {}
  const inputImages = []
  let maskImage = null

  if (formData || ct.includes("multipart/form-data")) {
    let fd = formData
    if (!fd) {
      try {
        fd = await new Response(rawBody ?? Buffer.alloc(0), {
          headers: { "content-type": contentType },
        }).formData()
      } catch {
        throw new AsbRpcError("Invalid multipart/form-data request body", {
          httpStatus: 400,
          errorType: "invalid_request_error",
          errorCode: "invalid_multipart_body",
        })
      }
    }
    for (const [key, value] of fd.entries()) {
      const lower = String(key || "").toLowerCase()
      if (lower === "image" || lower === "image[]" || lower === "images" || lower === "images[]") {
        const url = await formImageEntryToDataUrl(value)
        if (url) inputImages.push(url)
      } else if (lower === "mask") {
        const url = await formImageEntryToDataUrl(value)
        if (url) maskImage = url
      } else if (typeof value === "string") {
        fields[lower] = value
      }
    }
  } else {
    let bodyText = ""
    if (typeof rawBody === "string") bodyText = rawBody
    else if (rawBody instanceof Uint8Array || Buffer.isBuffer(rawBody)) bodyText = Buffer.from(rawBody).toString("utf8")
    else if (rawBody && typeof rawBody === "object") fields = rawBody

    if (typeof rawBody === "string" || rawBody instanceof Uint8Array || Buffer.isBuffer(rawBody)) {
      try {
        fields = bodyText.trim() ? JSON.parse(bodyText) : {}
      } catch {
        throw new AsbRpcError("Invalid JSON request body", {
          httpStatus: 400,
          errorType: "invalid_request_error",
          errorCode: "invalid_json",
        })
      }
    }
    if (fields && typeof fields === "object") {
      inputImages.push(...collectJsonImageUrls(fields.image))
      inputImages.push(...collectJsonImageUrls(fields.images))
      const masks = collectJsonImageUrls(fields.mask)
      if (masks.length > 0) maskImage = masks[0]
    }
  }

  const rawN = Number(fields.n ?? 1)
  const n = Number.isFinite(rawN) ? Math.max(1, Math.min(4, Math.floor(rawN))) : 1
  const model = stripProviderPrefix(fields.model || DEFAULT_IMAGE_MODEL_ID)

  return {
    isEdit: Boolean(isEdit || inputImages.length > 0),
    model: model || DEFAULT_IMAGE_MODEL_ID,
    prompt: typeof fields.prompt === "string" ? fields.prompt.trim() : "",
    n,
    size: typeof fields.size === "string" ? fields.size.trim() : "",
    quality: typeof fields.quality === "string" ? fields.quality.trim() : "",
    background: typeof fields.background === "string" ? fields.background.trim() : "",
    style: typeof fields.style === "string" ? fields.style.trim() : "",
    outputFormat: typeof fields.output_format === "string" ? fields.output_format.trim().toLowerCase() : "",
    responseFormat: typeof fields.response_format === "string" ? fields.response_format.trim().toLowerCase() : "",
    inputFidelity: typeof fields.input_fidelity === "string" ? fields.input_fidelity.trim().toLowerCase() : "",
    moderation: typeof fields.moderation === "string" ? fields.moderation.trim().toLowerCase() : "",
    gif: fields.gif && typeof fields.gif === "object" && !Array.isArray(fields.gif) ? fields.gif : null,
    inputImages,
    maskImage,
  }
}

function buildImageGenerationInputs(reqData) {
  const developerInstructions = [
    "You are acting strictly as a direct image generation and editing backend.",
    "Immediately invoke your built-in native image generation tool to fulfill the user's request.",
    "Do NOT run shell commands, read files, inspect skills, or ask clarifying questions.",
    "Do NOT claim that an external API key or image model is missing—use your built-in image generation tool directly.",
    "Honor all requested subject details, composition, aspect ratio / size, quality, style, and background constraints.",
    "After the image is generated, end the turn with at most a one-line confirmation.",
  ].join("\n")

  const lines = []
  if (reqData.isEdit && reqData.inputImages.length > 0) {
    lines.push("Edit the attached reference image(s) according to this instruction:")
  } else {
    lines.push("Generate a single image matching this prompt:")
  }
  lines.push(reqData.prompt)

  const constraints = []
  if (reqData.size && reqData.size.toLowerCase() !== "auto") {
    const m = reqData.size.match(/^(\d+)\s*x\s*(\d+)$/i)
    if (m) {
      const w = Number(m[1])
      const h = Number(m[2])
      const orient = w > h ? "landscape" : h > w ? "portrait" : "square"
      constraints.push(`Size / aspect ratio: ${w}x${h} (${orient})`)
    } else {
      constraints.push(`Size: ${reqData.size}`)
    }
  }
  if (reqData.quality && reqData.quality.toLowerCase() !== "auto") constraints.push(`Quality: ${reqData.quality}`)
  if (reqData.background && reqData.background.toLowerCase() !== "auto") {
    constraints.push(
      reqData.background.toLowerCase() === "transparent"
        ? "Background: transparent (PNG with alpha transparency)"
        : `Background: ${reqData.background}`,
    )
  }
  if (reqData.style) constraints.push(`Style: ${reqData.style}`)
  if (reqData.inputFidelity) constraints.push(`Input fidelity: ${reqData.inputFidelity}`)
  if (reqData.maskImage) {
    constraints.push("Mask: the final attached image is an edit mask; modify only the masked/transparent region and preserve the rest.")
  }
  if (constraints.length > 0) {
    lines.push("", "Constraints:", ...constraints.map((c) => `- ${c}`))
  }

  const inputItems = []
  for (const url of reqData.inputImages || []) inputItems.push({ image: { image: { url } } })
  if (reqData.maskImage) inputItems.push({ image: { image: { url: reqData.maskImage } } })
  inputItems.push({ text: { text: lines.join("\n") } })
  return { developerInstructions, inputItems }
}

function sumUsage(a, b) {
  if (!a) return b || null
  if (!b) return a
  return {
    inputTokens: Number(a.inputTokens || 0) + Number(b.inputTokens || 0),
    cachedInputTokens: Number(a.cachedInputTokens || 0) + Number(b.cachedInputTokens || 0),
    cacheWriteInputTokens: Number(a.cacheWriteInputTokens || 0) + Number(b.cacheWriteInputTokens || 0),
    outputTokens: Number(a.outputTokens || 0) + Number(b.outputTokens || 0),
    reasoningOutputTokens: Number(a.reasoningOutputTokens || 0) + Number(b.reasoningOutputTokens || 0),
    totalTokens: Number(a.totalTokens || 0) + Number(b.totalTokens || 0),
  }
}

function imageErrorResponse(err) {
  const status = Number.isInteger(err?.httpStatus) && err.httpStatus >= 400 && err.httpStatus < 600 ? err.httpStatus : 502
  const headers = {}
  if (err?.retryAfter) headers["Retry-After"] = String(err.retryAfter)
  else if (status === 429 || status === 503) headers["Retry-After"] = "2"
  if (err?.signIn === "expired" || status === 401) headers["X-Magpie-Sign-In"] = "expired"
  return Response.json(
    {
      error: {
        message: err?.message || "Image generation failed",
        type: err?.errorType || (status === 400 ? "invalid_request_error" : status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "api_error"),
        ...(err?.errorCode ? { code: err.errorCode } : {}),
        ...(err?.param ? { param: err.param } : {}),
      },
    },
    { status, headers },
  )
}

/**
 * Executes an OpenAI Images API (/v1/images/generations or /v1/images/edits) request:
 * 1. Primary: direct Codex native endpoint (/backend-api/codex/images/* -> gpt-image-2-codex, independent 24h quota).
 * 2. Fallback: Codex Cloud aeon_child built-in image_gen tool when direct is unavailable or blocked.
 */
export async function executeImageGenerationRequest(
  reqData,
  cred,
  {
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    serviceTier = null,
    backendModel = "",
    imageRoute = "auto",
    directGenerationsUrl,
    directEditsUrl,
    onComplete,
    onAdmissionStart,
    startTime = performance.now(),
  } = {},
) {
  if (!reqData?.prompt) {
    return Response.json(
      {
        error: {
          message: "Missing required parameter: 'prompt'.",
          type: "invalid_request_error",
          param: "prompt",
          code: "missing_required_parameter",
        },
      },
      { status: 400 },
    )
  }
  if (reqData.isEdit && (!Array.isArray(reqData.inputImages) || reqData.inputImages.length === 0)) {
    return Response.json(
      {
        error: {
          message: "Missing required parameter: 'image' for image edits.",
          type: "invalid_request_error",
          param: "image",
          code: "missing_required_parameter",
        },
      },
      { status: 400 },
    )
  }

  const targetCount = Math.max(1, Math.min(4, Number(reqData.n || 1)))
  const reportedModel = reqData.model || DEFAULT_IMAGE_MODEL_ID
  const normalizedRoute = String(imageRoute || "auto").trim().toLowerCase()
  const tryDirect = normalizedRoute !== "dot" && normalizedRoute !== "aeon"
  const allowFallback = normalizedRoute !== "direct"

  if (tryDirect) {
    try {
      onAdmissionStart?.()
      const direct = await callDirectCodexImages(cred, reqData, {
        fetchImpl,
        signal,
        ...(directGenerationsUrl ? { generationsUrl: directGenerationsUrl } : {}),
        ...(directEditsUrl ? { editsUrl: directEditsUrl } : {}),
      })
      const p = direct.payload
      const cleanedData = []
      for (const item of p.data || []) {
        const cleanB64 = normalizeBase64ImageData(item?.b64_json)
        if (!cleanB64) continue
        cleanedData.push({
          b64_json: cleanB64,
          ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {}),
          ...(item.generation_id ? { generation_id: item.generation_id } : {}),
        })
      }
      if (cleanedData.length > 0) {
        const directUsage =
          p.usage && typeof p.usage === "object"
            ? {
                inputTokens: Number(p.usage.input_tokens || 0),
                cachedInputTokens: Number(p.usage.input_tokens_details?.cached_tokens || 0),
                cacheWriteInputTokens: 0,
                outputTokens: Number(p.usage.output_tokens || 0),
                reasoningOutputTokens: 0,
                totalTokens:
                  Number(p.usage.total_tokens || 0) ||
                  Number(p.usage.input_tokens || 0) + Number(p.usage.output_tokens || 0),
              }
            : null
        onComplete?.({
          model: reportedModel,
          backendModel: p.model || "gpt-image-2-codex",
          usage: directUsage,
          count: cleanedData.length,
          route: "direct",
          durationMs: Math.round(performance.now() - startTime),
        })
        return Response.json({
          created: Number(p.created || Math.floor(Date.now() / 1000)),
          data: cleanedData.slice(0, targetCount),
          model: p.model || reportedModel,
          output_format: p.output_format || "png",
          ...(p.size ? { size: p.size } : reqData.size ? { size: reqData.size } : {}),
          ...(p.quality ? { quality: p.quality } : reqData.quality ? { quality: reqData.quality } : {}),
          ...(p.background ? { background: p.background } : reqData.background ? { background: reqData.background } : {}),
          ...(p.usage ? { usage: p.usage } : {}),
        })
      }
      if (!allowFallback) {
        return Response.json(
          { error: { message: "Direct Codex Images response contained no valid base64 image data.", type: "server_error", code: "image_generation_empty" } },
          { status: 502 },
        )
      }
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") throw err
      if (!allowFallback || !err?.allowDotFallback) {
        return imageErrorResponse(err)
      }
    }
  }

  const effectiveBackend = stripProviderPrefix(
    backendModel || (isImageGenerationModel(reqData.model) ? resolveImageBackendModel(reqData.model) : reqData.model),
  )
  const resolvedServiceTier = normalizeServiceTier(serviceTier, null)
  const { developerInstructions, inputItems } = buildImageGenerationInputs(reqData)

  const runSingleGenerationTurn = async () => {
    const images = []
    let assistantText = ""
    let fallbackText = ""
    let usage = null
    let effectiveModel = effectiveBackend
    let turnError = null
    let turnErrorHttpStatus
    let turnErrorCode = null

    for await (const ev of executeAeonChildStream(cred, {
      model: effectiveBackend,
      effort: "low",
      serviceTier: resolvedServiceTier,
      inputItems,
      developerInstructions,
      reasoningSummary: false,
      warmPool: false,
      sessionManager,
      fetchImpl,
      signal,
      onAdmissionStart,
    })) {
      if (ev.type === "image_generated") {
        const cleanB64 = normalizeBase64ImageData(ev.result)
        if (cleanB64) {
          images.push({
            b64_json: cleanB64,
            ...(ev.revisedPrompt ? { revised_prompt: ev.revisedPrompt } : {}),
          })
        }
      } else if (ev.type === "text_delta") {
        assistantText += ev.delta
      } else if (ev.type === "agent_message_completed" && ev.text) {
        fallbackText = ev.text
      } else if (ev.type === "token_usage" && ev.usage) {
        usage = ev.usage
      } else if (ev.type === "turn_completed") {
        usage = ev.usage || usage
        effectiveModel = ev.effectiveModel || effectiveModel
        turnError = ev.error
        turnErrorHttpStatus = ev.errorHttpStatus
        turnErrorCode = ev.errorCode || null
      }
    }

    if (turnError) {
      throw new AsbRpcError(turnError, {
        httpStatus: turnErrorHttpStatus,
        errorCode: turnErrorCode,
      })
    }

    return { images, assistantText: assistantText || fallbackText, usage, effectiveModel }
  }

  let first
  try {
    first = await runSingleGenerationTurn()
  } catch (err) {
    if (signal?.aborted) throw err
    return imageErrorResponse(err)
  }

  const collected = [...first.images]
  let totalUsage = first.usage

  if (collected.length > 0 && collected.length < targetCount && !signal?.aborted) {
    const remaining = targetCount - collected.length
    const extras = await Promise.allSettled(Array.from({ length: remaining }, () => runSingleGenerationTurn()))
    for (const r of extras) {
      if (r.status === "fulfilled") {
        totalUsage = sumUsage(totalUsage, r.value.usage)
        for (const img of r.value.images) {
          if (collected.length < targetCount) collected.push(img)
        }
      }
    }
  }

  if (collected.length === 0) {
    const detail = String(first.assistantText || "").trim()
    const isPolicyRefusal = /safety|policy|violat|content_policy|cannot generate|can't generate|unable to generate|refus/i.test(detail)
    const failure = Response.json(
      {
        error: {
          message: detail || "Codex Cloud turn completed without returning a generated image.",
          type: isPolicyRefusal ? "invalid_request_error" : "api_error",
          code: isPolicyRefusal ? "content_policy_violation" : "image_generation_empty",
        },
      },
      { status: isPolicyRefusal ? 400 : 502 },
    )
    if (detail) failure[Symbol.for("codex-aeon.visibleOutput")] = true
    return failure
  }

  onComplete?.({
    model: reportedModel,
    backendModel: first.effectiveModel || effectiveBackend,
    usage: totalUsage,
    count: collected.length,
    route: "aeon_child",
    durationMs: Math.round(performance.now() - startTime),
  })

  return Response.json({
    created: Math.floor(Date.now() / 1000),
    data: collected.slice(0, targetCount),
    output_format: "png",
    ...(reqData.size ? { size: reqData.size } : {}),
    ...(reqData.quality ? { quality: reqData.quality } : {}),
    ...(reqData.background ? { background: reqData.background } : {}),
  })
}
