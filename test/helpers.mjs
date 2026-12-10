import { AeonChildSessionManager } from "../lib/aeon/session.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"

export function testSessions(t, options) {
  const manager = new AeonChildSessionManager(options)
  t.after(() => manager.destroy())
  return manager
}

export function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${hdr}.${body}.sig`
}

export function makeMockAsbFetch({ replyChunks = ["PO", "NG"], reasoningChunks = ["thinking..."], model = "gpt-6.2-astra" } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request, accept: init.headers?.Accept || init.headers?.accept })

    if (body.method === RPC_METHODS.LIST_MODELS) {
      return Response.json({
        data: {
          values: [
            {
              id: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
            {
              id: "gpt-6.2-astra",
              displayName: "GPT-6.2-Astra",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
          ],
        },
      })
    }

    if (body.method === RPC_METHODS.READ_RATE_LIMITS) {
      return Response.json({
        rateLimits: {
          planType: "PLAN_TYPE_PLUS",
          primary: { usedPercent: "12", windowDurationMins: "300", resetsAt: "1796766497" },
          secondary: { usedPercent: "45", windowDurationMins: "10080", resetsAt: "1796891824" },
          credits: { hasCredits: false, balance: "0" },
        },
      })
    }

    if (body.method === RPC_METHODS.PREWARM) {
      const reqTier = body.request?.serviceTier?.string || null
      const echoedTier = reqTier === "ultrafast" ? { null: {} } : reqTier ? { string: reqTier } : { null: {} }
      return Response.json({
        serviceTier: echoedTier,
        thread: {
          id: `thread-aeon-child-${calls.filter((c) => c.method === RPC_METHODS.PREWARM).length}`,
          threadSource: body.request.threadSource,
          model: body.request.model,
        },
      })
    }

    if (body.method === RPC_METHODS.ATTACH) {
      const enc = new TextEncoder()
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: body.request.threadId, turn: { id: "turn-1" } } } } } },
        ...reasoningChunks.map((d) => ({
          result: { notification: { itemReasoningSummaryTextDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "rs-1", delta: d } } } },
        })),
        ...replyChunks.map((d) => ({
          result: { notification: { itemAgentMessageDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "msg-1", delta: d } } } },
        })),
        {
          result: {
            notification: {
              threadTokenUsageUpdated: {
                params: {
                  threadId: body.request.threadId,
                  tokenUsage: { last: { inputTokens: "100", cachedInputTokens: "20", outputTokens: "8", reasoningOutputTokens: "4" } },
                },
              },
            },
          },
        },
        {
          result: {
            notification: {
              turnCompleted: { params: { threadId: body.request.threadId, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED", durationMs: "320" } } },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) {
            ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          }
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: "turn-1", status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    return Response.json({ ok: true })
  }
  return { fetchImpl, calls }
}

export function makeMockImageFetch() {
  const enc = new TextEncoder()
  const result =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ thread: { id: "thread-image-1", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-image-1", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: "thread-image-1", turn: { id: "turn-image-1" } } } } } },
        {
          result: {
            notification: {
              itemCompleted: {
                params: {
                  threadId: "thread-image-1",
                  turnId: "turn-image-1",
                  item: {
                    imageGeneration: { id: "exec-image-1", result, status: "completed" },
                    startedAtMs: "1",
                    completedAtMs: "2",
                  },
                },
              },
            },
          },
        },
        {
          result: {
            notification: {
              turnCompleted: { params: { threadId: "thread-image-1", turn: { id: "turn-image-1", status: "TURN_STATUS_COMPLETED" } } },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }
  return { fetchImpl }
}

export function makeMockToolLoopFetch({ expireRespond = false } = {}) {
  const calls = []
  let attachCount = 0
  let prewarmCount = 0
  const enc = new TextEncoder()

  let hotController
  let replies = 0
  function finalFrames(tid) {
    const isFallbackThread = tid !== "thread-tool-1"
    const activeTurnId = isFallbackThread ? `turn-${prewarmCount}` : "turn-1"
    return [
      ...(!isFallbackThread
        ? [
            {
              result: {
                serverRequest: {
                  itemToolCall: {
                    id: { string: "mgr:req:1" },
                    params: { threadId: tid, turnId: activeTurnId, callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                  },
                },
              },
            },
          ]
        : []),
      { result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: activeTurnId, itemId: "msg-2", delta: "DONE_WITH_TOOLS" } } } } },
      { result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: activeTurnId, status: "TURN_STATUS_COMPLETED" } } } } } },
    ]
  }

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      prewarmCount++
      return Response.json({
        serviceTier: body.request?.serviceTier || { null: {} },
        thread: { id: `thread-tool-${prewarmCount}`, model: body.request.model },
      })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: `turn-${prewarmCount}`, status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      if (expireRespond) {
        return Response.json({ code: 5, message: "thread not found" }, { status: 404 })
      }
      if (++replies === 2 && hotController) {
        for (const frame of finalFrames(body.request.threadId)) hotController.enqueue(enc.encode(`${JSON.stringify(frame)}\n`))
        hotController.close()
      }
      return Response.json({})
    }

    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      const tid = body.request.threadId
      if (attachCount === 1) {
        // Turn 1: emit 2 parallel dynamicToolCall serverRequests and keep stream open until client parks/aborts
        const stream = new ReadableStream({
          start(ctrl) {
            hotController = ctrl
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:1" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                    },
                  },
                },
              },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:2" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-2", tool: "read", arguments: { file_path: "b.py" } },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            // Continue on this same stream when the last response arrives
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }

      // Attach #2 on thread-tool-1: replay answered serverRequest first (must be ignored!), then emit final answer.
      // Attach on fresh fallback thread-tool-2: emit turn-2 final answer directly.
      const frames = finalFrames(tid)
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    return Response.json({})
  }
  return { fetchImpl, calls }
}

export function makeMockCustomToolFetch() {
  const calls = []
  let hotController
  let attachCount = 0
  const enc = new TextEncoder()

  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ thread: { id: "thread-custom-1", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-custom-1", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      hotController.close() // The server drops the old Attach just after the reply is accepted.
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      if (attachCount === 1) {
        const stream = new ReadableStream({
          start(ctrl) {
            hotController = ctrl
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: "thread-custom-1", turn: { id: "turn-custom-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "custom:req:1" },
                      params: {
                        threadId: "thread-custom-1",
                        turnId: "turn-custom-1",
                        callId: "custom-call-1",
                        tool: "client_exec",
                        arguments: { input: "console.log(1)" },
                      },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }

      const frames = [
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: "thread-custom-1", turnId: "turn-custom-1", itemId: "msg-2", delta: "OK" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: "thread-custom-1", turn: { id: "turn-custom-1", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }
  return { fetchImpl, calls }
}
