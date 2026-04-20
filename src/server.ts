/**
 * Mock Anthropic Messages API Server.
 *
 * This server is aimed at integration tests that need Anthropic-like protocol
 * behavior without inference. It supports:
 * - POST /v1/messages
 * - POST /v1/messages?beta=true
 * - POST /v1/messages/count_tokens
 * - POST /v1/messages/count_tokens?beta=true
 *
 * The mock keeps the Messages API surface close to Anthropic while exposing a
 * mock-only `simulate` layer for timing, transport, fault, and size behavior.
 */

import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MockResponse {
  content?: MockContentBlock[]
  stop_reason?: string
  simulate?: MockSimulation
}

export type MockContentBlock =
  | { type: "text"; text: string; citations?: MockCitation[] }
  | { type: "thinking"; thinking: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown; raw_input_json?: string; input_json_chunks?: string[] }

export interface MockSimulation {
  preset?: MockSimulationPreset | MockSimulationPreset[]
  size?: MockSizeSimulation
  timing?: MockTimingSimulation
  transport?: MockTransportSimulation
  faults?: MockFaultSimulation
  content?: MockContentSimulation
}

export type MockSimulationPreset =
  | "slow_start"
  | "bursty_stream"
  | "large_response"
  | "large_tool_use"
  | "code_heavy"
  | "json_heavy"
  | "citations_heavy"
  | "pathological_tool_json"
  | "sse_error"
  | "truncate_after_block"

export interface MockSizeSimulation {
  textTokens?: number
  thinkingTokens?: number
  toolInputTokens?: number
  blocks?: Record<number, number>
}

export interface MockTimingSimulation {
  firstEventDelayMs?: number
  interEventDelayMs?: number
  interChunkDelayMs?: number
  jitterMs?: number
}

export interface MockTransportSimulation {
  chunkSize?: number
  splitFrames?: boolean
  frameChunkSize?: number
}

export interface MockFaultSimulation {
  sseErrorAfterEvent?: StreamEventName
  disconnectAfterEvent?: StreamEventName
  truncateAfterEvent?: StreamEventName
  invalidToolJson?: boolean
}

export interface MockContentSimulation {
  defaultBlock?: "text" | "thinking" | "tool_use" | "mixed"
  textStyle?: MockContentStyle
  thinkingStyle?: MockContentStyle
  toolInputStyle?: "arguments" | "document" | "nested_json"
  citationStyle?: "char_location"
  includeCitations?: boolean
  includeRedactedThinking?: boolean
}

export type MockContentStyle = "plain_text" | "code_heavy" | "json_heavy" | "repetitive"

export interface MockCitation {
  type: "char_location"
  cited_text: string
  document_index: number
  document_title: string | null
  start_char_index: number
  end_char_index: number
}

export interface LoggedRequest {
  body: Record<string, unknown>
  headers: Record<string, string | string[] | undefined>
  model: string
  messages: unknown[]
  tools: unknown[]
  system: unknown
  stream: boolean
  thinking: unknown
  temperature: unknown
  betas: string[]
  path: string
}

export interface ModelConfig {
  contextWindow: number
}

export interface MockServerOptions {
  models?: Record<string, ModelConfig>
}

// ---------------------------------------------------------------------------
// Model presets (opt-in)
// ---------------------------------------------------------------------------

export const ANTHROPIC_MODELS: Record<string, ModelConfig> = {
  "claude-opus-4-6": { contextWindow: 200_000 },
  "claude-opus-4-5": { contextWindow: 200_000 },
  "claude-opus-4-1": { contextWindow: 200_000 },
  "claude-opus-4": { contextWindow: 200_000 },
  "claude-sonnet-4-6": { contextWindow: 200_000 },
  "claude-sonnet-4-5": { contextWindow: 200_000 },
  "claude-sonnet-4": { contextWindow: 200_000 },
  "claude-haiku-4-5": { contextWindow: 200_000 },
}

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const DUMMY_SIGNATURE = "ErUBCkYIAxgCIkD-signature-mock-0123456789abcdef"
const CONTEXT_1M_BETA = "context-1m-2025-08-07"
const TOKEN_COUNTING_BETA = "token-counting-2024-11-01"

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class MockAnthropicServer {
  private server: Server | null = null
  private port = 0
  private queue: QueuedItem[] = []
  private _requestLog: LoggedRequest[] = []
  private models: Map<string, ModelConfig>
  private modelOverrides = new Map<string, ModelConfig>()

  constructor(options?: MockServerOptions) {
    this.models = new Map(Object.entries(options?.models ?? {}))
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get requestLog(): LoggedRequest[] {
    return this._requestLog
  }

  enqueue(response: MockResponse): void {
    this.queue.push({ kind: "response", response })
  }

  enqueueError(status: number, errorType: string, message: string): void {
    this.queue.push({ kind: "error", error: { status, errorType, message } })
  }

  setContextWindow(model: string, maxInputTokens: number | null): void {
    if (maxInputTokens === null) {
      this.modelOverrides.delete(model)
    } else {
      this.modelOverrides.set(model, { contextWindow: maxInputTokens })
    }
  }

  reset(): void {
    this.queue = []
    this._requestLog = []
    this.modelOverrides.clear()
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => this.handleRequest(req, res))
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address()
        if (typeof addr === "object" && addr) this.port = addr.port
        resolve()
      })
      this.server.on("error", reject)
    })
  }

  stop(): Promise<void> {
    return new Promise(resolve => {
      if (!this.server) {
        resolve()
        return
      }

      this.server.close(() => resolve())
      this.server.closeAllConnections?.()
    })
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      void this.routeRequest(req, res, Buffer.concat(chunks).toString("utf-8"))
    })
  }

  private async routeRequest(req: IncomingMessage, res: ServerResponse, rawBody: string): Promise<void> {
    const url = new URL(req.url ?? "/", this.url)
    const pathname = url.pathname

    try {
      if (req.method === "POST" && pathname === "/v1/messages") {
        await this.handleMessages(rawBody, req, res, url)
        return
      }

      if (req.method === "POST" && pathname === "/v1/messages/count_tokens") {
        this.handleCountTokens(rawBody, req, res, url)
        return
      }

      this.writeJsonError(res, 404, "not_found_error", "Not Found")
    } catch (error) {
      if (!res.headersSent) {
        const message = error instanceof Error ? error.message : String(error)
        this.writeJsonError(res, 500, "api_error", message)
      } else {
        res.destroy(error instanceof Error ? error : undefined)
      }
    }
  }

  private async handleMessages(
    rawBody: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const parsed = parseJsonBody(rawBody)
    const betas = extractBetas(req.headers, parsed)

    this._requestLog.push({
      body: parsed,
      headers: req.headers as Record<string, string | string[] | undefined>,
      model: String(parsed.model ?? "unknown"),
      messages: asArray(parsed.messages),
      tools: asArray(parsed.tools),
      system: parsed.system,
      stream: parsed.stream === true,
      thinking: parsed.thinking,
      temperature: parsed.temperature,
      betas,
      path: url.pathname + url.search,
    })

    const contextLimit = this.resolveContextWindow(String(parsed.model ?? "unknown"), betas)
    const estimatedInputTokens = estimateInputTokens(parsed)

    if (contextLimit !== null && estimatedInputTokens > contextLimit) {
      this.writeJsonError(
        res,
        400,
        "invalid_request_error",
        `prompt is too long: ${estimatedInputTokens} tokens > ${contextLimit} maximum`,
      )
      return
    }

    const item = this.queue.shift()
    const response = item?.kind === "response"
      ? item.response
      : createDefaultResponse()

    if (item?.kind === "error") {
      this.writeJsonError(res, item.error.status, item.error.errorType, item.error.message)
      return
    }

    const requestId = createRequestId()
    if (parsed.stream === true) {
      await this.streamResponse(res, parsed, response, requestId)
      return
    }

    const message = this.buildMessage(parsed, response, requestId)
    this.writeJson(res, 200, message, requestId)
  }

  private handleCountTokens(
    rawBody: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    const parsed = parseJsonBody(rawBody)
    const betas = extractBetas(req.headers, parsed)
    const isBeta = url.searchParams.get("beta") === "true"

    this._requestLog.push({
      body: parsed,
      headers: req.headers as Record<string, string | string[] | undefined>,
      model: String(parsed.model ?? "unknown"),
      messages: asArray(parsed.messages),
      tools: asArray(parsed.tools),
      system: parsed.system,
      stream: false,
      thinking: parsed.thinking,
      temperature: parsed.temperature,
      betas,
      path: url.pathname + url.search,
    })

    if (isBeta && !betas.includes(TOKEN_COUNTING_BETA)) {
      // The real beta endpoint always includes this beta header. We accept the
      // request either way, but make the expected beta visible to callers.
      betas.push(TOKEN_COUNTING_BETA)
    }

    this.writeJson(
      res,
      200,
      { input_tokens: estimateInputTokens(parsed) },
      createRequestId(),
    )
  }

  private resolveContextWindow(model: string, betas: string[]): number | null {
    const has1m = betas.includes(CONTEXT_1M_BETA)
    const override = this.modelOverrides.get(model)
    if (override) return has1m ? 1_000_000 : override.contextWindow

    const config = this.models.get(model)
    if (config) return has1m ? 1_000_000 : config.contextWindow

    return null
  }

  private buildMessage(
    request: Record<string, unknown>,
    mock: MockResponse,
    requestId: string,
  ): Record<string, unknown> {
    const content = materializeContentBlocks(mock)
    return {
      id: createMessageId(),
      type: "message",
      role: "assistant",
      model: String(request.model ?? "mock-model"),
      content,
      stop_reason: mock.stop_reason ?? "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: estimateTokens(request.messages ?? []),
        output_tokens: estimateTokens(content),
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      _request_id: requestId,
    }
  }

  private async streamResponse(
    res: ServerResponse,
    request: Record<string, unknown>,
    mock: MockResponse,
    requestId: string,
  ): Promise<void> {
    const simulation = applyPresets(mock.simulate)
    const content = materializeContentBlocks(mock)
    const messageId = createMessageId()
    const inputTokens = estimateTokens(request.messages ?? [])
    const stopReason = mock.stop_reason ?? "end_turn"
    const transport = normalizeTransport(simulation.transport)
    const timing = normalizeTiming(simulation.timing)
    const faults = simulation.faults ?? {}

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "request-id": requestId,
    })

    let eventCount = 0
    const send = async (event: StreamEventName, data: unknown, kind: "event" | "chunk" = "event"): Promise<boolean> => {
      const delay = eventCount === 0 ? timing.firstEventDelayMs : kind === "chunk" ? timing.interChunkDelayMs : timing.interEventDelayMs
      await sleepWithJitter(delay, timing.jitterMs)
      eventCount++

      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
      await writeFrame(res, frame, transport)

      if (faults.sseErrorAfterEvent === event) {
        await writeFrame(res, `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "Mock SSE error" } })}\n\n`, transport)
        res.end()
        return false
      }

      if (faults.truncateAfterEvent === event) {
        res.end()
        return false
      }

      if (faults.disconnectAfterEvent === event) {
        res.destroy()
        return false
      }

      return true
    }

    if (!(await send("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: String(request.model ?? "mock-model"),
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }))) return

    if (!(await send("ping", { type: "ping" }))) return

    let outputTokens = 0

    for (let index = 0; index < content.length; index++) {
      const block = content[index]
      if (!(await send("content_block_start", { type: "content_block_start", index, content_block: emptyBlock(block) }))) return

      switch (block.type) {
        case "text":
          for (const chunk of splitIntoChunks(block.text, transport.chunkSize)) {
            outputTokens += estimateTokens(chunk)
            if (!(await send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "text_delta", text: chunk },
            }, "chunk"))) return
          }
          for (const citation of block.citations ?? []) {
            if (!(await send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "citations_delta", citation },
            }))) return
          }
          break

        case "thinking":
          for (const chunk of splitIntoChunks(block.thinking, transport.chunkSize)) {
            outputTokens += estimateTokens(chunk)
            if (!(await send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "thinking_delta", thinking: chunk },
            }, "chunk"))) return
          }
          if (!(await send("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: block.signature },
          }))) return
          break

        case "redacted_thinking":
          break

        case "tool_use": {
          const json = faults.invalidToolJson ? `${block.rawInputJson.slice(0, -1)}` : block.rawInputJson
          outputTokens += estimateTokens(json)
          const chunks = block.inputJsonChunks ?? splitIntoChunks(json, transport.chunkSize)
          for (const chunk of chunks) {
            if (!(await send("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: chunk },
            }, "chunk"))) return
          }
          break
        }
      }

      if (!(await send("content_block_stop", { type: "content_block_stop", index }))) return
    }

    if (!(await send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: Math.max(1, outputTokens) },
    }))) return

    if (!(await send("message_stop", { type: "message_stop" }))) return
    res.end()
  }

  private writeJson(res: ServerResponse, status: number, body: unknown, requestId: string): void {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "request-id": requestId,
    })
    res.end(JSON.stringify(body))
  }

  private writeJsonError(res: ServerResponse, status: number, errorType: string, message: string): void {
    this.writeJson(res, status, {
      type: "error",
      error: { type: errorType, message },
    }, createRequestId())
  }
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface QueuedError {
  status: number
  errorType: string
  message: string
}

type QueuedItem =
  | { kind: "response"; response: MockResponse }
  | { kind: "error"; error: QueuedError }

type StreamEventName =
  | "message_start"
  | "ping"
  | "content_block_start"
  | "content_block_delta"
  | "content_block_stop"
  | "message_delta"
  | "message_stop"

type MaterializedContentBlock =
  | { type: "text"; text: string; citations: MockCitation[] | null }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown; rawInputJson: string; inputJsonChunks?: string[] }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseJsonBody(rawBody: string): Record<string, unknown> {
  try {
    return rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function createDefaultResponse(): MockResponse {
  return {
    content: [{ type: "text", text: "[No queued response - mock server default]" }],
  }
}

function createRequestId(): string {
  return `req_${randomUUID().replaceAll("-", "")}`
}

function createMessageId(): string {
  return `msg_mock_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function estimateTokens(payload: unknown): number {
  return Math.max(1, Math.round(JSON.stringify(payload).length / 4))
}

function estimateInputTokens(body: Record<string, unknown>): number {
  return estimateTokens(body.messages ?? [])
    + estimateTokens(body.system ?? "")
    + estimateTokens(body.tools ?? [])
}

function extractBetas(
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): string[] {
  const headerValue = headers["anthropic-beta"]
  const headerBetas = typeof headerValue === "string"
    ? headerValue.split(",").map(v => v.trim()).filter(Boolean)
    : Array.isArray(headerValue)
      ? headerValue.flatMap(v => v.split(",").map(part => part.trim()).filter(Boolean))
      : []
  const bodyBetas = Array.isArray(body.betas) ? body.betas.map(String) : []
  return [...new Set([...headerBetas, ...bodyBetas])]
}

function normalizeTiming(timing: MockTimingSimulation | undefined): Required<MockTimingSimulation> {
  return {
    firstEventDelayMs: timing?.firstEventDelayMs ?? 0,
    interEventDelayMs: timing?.interEventDelayMs ?? 0,
    interChunkDelayMs: timing?.interChunkDelayMs ?? timing?.interEventDelayMs ?? 0,
    jitterMs: timing?.jitterMs ?? 0,
  }
}

function normalizeTransport(transport: MockTransportSimulation | undefined): Required<MockTransportSimulation> {
  return {
    chunkSize: transport?.chunkSize ?? 80,
    splitFrames: transport?.splitFrames ?? false,
    frameChunkSize: transport?.frameChunkSize ?? 32,
  }
}

function applyPresets(simulation: MockSimulation | undefined): MockSimulation {
  const presets = simulation?.preset
    ? Array.isArray(simulation.preset) ? simulation.preset : [simulation.preset]
    : []

  let next: MockSimulation = {
    size: { ...simulation?.size },
    timing: { ...simulation?.timing },
    transport: { ...simulation?.transport },
    faults: { ...simulation?.faults },
    content: { ...simulation?.content },
  }

  for (const preset of presets) {
    next = mergeSimulation(next, presetToSimulation(preset))
  }

  return next
}

function mergeSimulation(base: MockSimulation, extra: MockSimulation): MockSimulation {
  return {
    size: { ...extra.size, ...base.size },
    timing: { ...extra.timing, ...base.timing },
    transport: { ...extra.transport, ...base.transport },
    faults: { ...extra.faults, ...base.faults },
    content: { ...extra.content, ...base.content },
  }
}

function presetToSimulation(preset: MockSimulationPreset): MockSimulation {
  switch (preset) {
    case "slow_start":
      return { timing: { firstEventDelayMs: 150 } }
    case "bursty_stream":
      return { timing: { interChunkDelayMs: 2, jitterMs: 1 }, transport: { chunkSize: 64 } }
    case "large_response":
      return { size: { textTokens: 4_000, thinkingTokens: 2_000 } }
    case "large_tool_use":
      return { size: { toolInputTokens: 5_000 }, content: { toolInputStyle: "document" } }
    case "code_heavy":
      return { content: { textStyle: "code_heavy", thinkingStyle: "code_heavy" } }
    case "json_heavy":
      return { content: { textStyle: "json_heavy", thinkingStyle: "json_heavy" } }
    case "citations_heavy":
      return { content: { includeCitations: true, citationStyle: "char_location" } }
    case "pathological_tool_json":
      return { content: { toolInputStyle: "nested_json" } }
    case "sse_error":
      return { faults: { sseErrorAfterEvent: "content_block_start" } }
    case "truncate_after_block":
      return { faults: { truncateAfterEvent: "content_block_stop" } }
  }
}

function materializeContentBlocks(mock: MockResponse): MaterializedContentBlock[] {
  const simulation = applyPresets(mock.simulate)
  const authoredBlocks = mock.content ?? createSyntheticContent(mock.stop_reason, simulation)
  const blocks = authoredBlocks.map((block, index) => materializeBlock(block, index, simulation))
  return blocks
}

function materializeBlock(
  block: MockContentBlock,
  index: number,
  simulation: MockSimulation,
): MaterializedContentBlock {
  const targetTokens = simulation.size?.blocks?.[index]
  const content = simulation.content ?? {}

  switch (block.type) {
    case "text": {
      const style = content.textStyle ?? "plain_text"
      const sizeTarget = targetTokens ?? simulation.size?.textTokens
      return {
        type: "text",
        text: sizeTarget ? inflateText(block.text, sizeTarget, style) : block.text,
        citations: block.citations ?? (content.includeCitations ? defaultCitationsForText(block.text) : null),
      }
    }

    case "thinking": {
      const style = content.thinkingStyle ?? "plain_text"
      const sizeTarget = targetTokens ?? simulation.size?.thinkingTokens
      return {
        type: "thinking",
        thinking: sizeTarget ? inflateText(block.thinking, sizeTarget, style) : block.thinking,
        signature: DUMMY_SIGNATURE,
      }
    }

    case "redacted_thinking":
      return {
        type: "redacted_thinking",
        data: block.data,
      }

    case "tool_use": {
      const sizeTarget = targetTokens ?? simulation.size?.toolInputTokens
      const input = sizeTarget
        ? inflateToolInput(block.input, sizeTarget, content.toolInputStyle ?? "arguments")
        : block.input
      const rawInputJson = block.raw_input_json ?? JSON.stringify(input)
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input,
        rawInputJson,
        inputJsonChunks: block.input_json_chunks,
      }
    }
  }
}

function emptyBlock(block: MaterializedContentBlock): MaterializedContentBlock | { type: "tool_use"; id: string; name: string; input: string } {
  switch (block.type) {
    case "text":
      return { type: "text", text: "", citations: null }
    case "thinking":
      return { type: "thinking", thinking: "", signature: "" }
    case "redacted_thinking":
      return { type: "redacted_thinking", data: block.data }
    case "tool_use":
      return { type: "tool_use", id: block.id, name: block.name, input: "" }
  }
}

function inflateText(original: string, targetTokens: number, style: MockContentStyle): string {
  const currentTokens = Math.round(original.length / 4)
  if (currentTokens >= targetTokens) return original

  const neededChars = Math.max(0, targetTokens - currentTokens) * 4
  const filler = generateFiller(neededChars, style)
  return original.length > 0 ? `${original}\n\n${filler}` : filler
}

function inflateToolInput(input: unknown, targetTokens: number, style: "arguments" | "document" | "nested_json"): unknown {
  const currentTokens = Math.round(JSON.stringify(input).length / 4)
  if (currentTokens >= targetTokens) return input

  if (style === "document") {
    return {
      input,
      document: generateFiller((targetTokens - currentTokens) * 4, "plain_text"),
    }
  }

  if (style === "nested_json") {
    return createNestedToolPayload(input, targetTokens)
  }

  const base: Record<string, unknown> = typeof input === "object" && input !== null && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) }
    : { value: input }

  base.mock_large_argument = generateFiller((targetTokens - currentTokens) * 4, "json_heavy")
  return base
}

function createNestedToolPayload(input: unknown, targetTokens: number): unknown {
  const base: Record<string, unknown> = {
    original: input,
    frames: [],
    metadata: {
      source: "mock-server",
      shape: "nested_json",
    },
  }

  let index = 0
  while (Math.round(JSON.stringify(base).length / 4) < targetTokens) {
    (base.frames as unknown[]).push({
      index,
      label: `frame-${index}`,
      attributes: {
        path: `/tmp/mock/${index}.json`,
        stable: index % 2 === 0,
        payload: generateFiller(180, "json_heavy"),
      },
      items: [
        { kind: "text", value: generateFiller(60, "plain_text") },
        { kind: "json", value: { depth: index, valid: true, repeated: ["alpha", "beta", "gamma"] } },
      ],
    })
    index++
  }

  return base
}

function defaultCitationsForText(text: string): MockCitation[] {
  const cited = text.slice(0, Math.min(24, text.length)) || "Generated text"
  return [{
    type: "char_location",
    cited_text: cited,
    document_index: 0,
    document_title: "Mock document",
    start_char_index: 0,
    end_char_index: cited.length,
  }]
}

function createSyntheticContent(stopReason: string | undefined, simulation: MockSimulation): MockContentBlock[] {
  const content = simulation.content ?? {}
  const defaultBlock = content.defaultBlock
    ?? (stopReason === "tool_use" || simulation.size?.toolInputTokens ? "tool_use" : content.includeRedactedThinking ? "mixed" : "text")

  switch (defaultBlock) {
    case "thinking":
      return [{ type: "thinking", thinking: "Let me reason through this carefully before answering." }]
    case "tool_use":
      return [{
        type: "tool_use",
        id: "tool_mock_1",
        name: "Read",
        input: { file_path: "/tmp/mock.txt" },
      }]
    case "mixed":
      return [
        { type: "thinking", thinking: "I am working through the constraints and deciding on the next step." },
        { type: "redacted_thinking", data: "redacted-by-mock" },
        { type: "text", text: "Here is the synthesized response from the mock server." },
      ]
    case "text":
    default:
      return [{ type: "text", text: "Here is a synthesized response from the mock server." }]
  }
}

function generateFiller(chars: number, style: MockContentStyle): string {
  const seed = style === "code_heavy"
    ? CODE_FILLER
    : style === "json_heavy"
      ? JSON_FILLER
      : style === "repetitive"
        ? REPETITIVE_FILLER
        : PLAIN_FILLER

  const parts: string[] = []
  let total = 0
  let index = 0

  while (total < chars) {
    const next = seed[index % seed.length]
    parts.push(next)
    total += next.length
    if (total < chars) {
      parts.push(style === "json_heavy" ? ",\n" : "\n\n")
      total += style === "json_heavy" ? 2 : 2
    }
    index++
  }

  return parts.join("")
}

function splitIntoChunks(text: string, chunkSize: number): string[] {
  if (text.length <= chunkSize) return [text]
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += chunkSize) {
    chunks.push(text.slice(index, index + chunkSize))
  }
  return chunks
}

async function writeFrame(res: ServerResponse, frame: string, transport: Required<MockTransportSimulation>): Promise<void> {
  if (!transport.splitFrames) {
    await writeChunk(res, frame)
    return
  }

  for (const chunk of splitIntoChunks(frame, transport.frameChunkSize)) {
    await writeChunk(res, chunk)
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

async function writeChunk(res: ServerResponse, chunk: string): Promise<void> {
  if (res.destroyed || !res.writable) return
  const writable = res.write(chunk)
  if (writable) return
  await new Promise<void>(resolve => res.once("drain", resolve))
}

async function sleepWithJitter(baseMs: number, jitterMs: number): Promise<void> {
  if (baseMs <= 0 && jitterMs <= 0) return
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0
  await new Promise(resolve => setTimeout(resolve, baseMs + jitter))
}

const PLAIN_FILLER = [
  "The key constraint is not raw computation but the coordination cost between independent steps.",
  "A realistic integration test should preserve the ordering guarantees while still introducing variability in delivery.",
  "This section intentionally expands the payload so downstream transcript handling exercises large-message behavior.",
  "The mock keeps the semantic prefix intact and then extends the response with plausible follow-on analysis.",
]

const CODE_FILLER = [
  "```ts\nfunction reconcileState(events: string[]) {\n  return events.filter(Boolean).join(\"\\n\")\n}\n```",
  "```json\n{\n  \"phase\": \"analysis\",\n  \"retryable\": false,\n  \"source\": \"mock-server\"\n}\n```",
  "The stream includes code-heavy output so consumers that render or compact fenced blocks see realistic shapes.",
]

const JSON_FILLER = [
  "{\n  \"step\": \"collect\",\n  \"status\": \"ok\",\n  \"details\": { \"mode\": \"integration\", \"path\": \"/tmp/mock\" }\n}",
  "{\n  \"step\": \"expand\",\n  \"items\": [\"alpha\", \"beta\", \"gamma\"],\n  \"stable\": true\n}",
  "{\n  \"step\": \"summarize\",\n  \"reason\": \"large synthetic payload for transcript tests\"\n}",
]

const REPETITIVE_FILLER = [
  "repeat repeat repeat repeat repeat repeat repeat repeat repeat repeat",
  "steady-state steady-state steady-state steady-state steady-state",
  "same-shape same-shape same-shape same-shape same-shape same-shape",
]
