import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { ANTHROPIC_MODELS, MockAnthropicServer } from "../src/server.js"

let server: MockAnthropicServer
let AnthropicSDK: any

const BASE_HEADERS = {
  "Content-Type": "application/json",
  "x-api-key": "test-key",
  "anthropic-version": "2023-06-01",
}

const BASE_REQUEST = {
  model: "claude-sonnet-4-6",
  messages: [{ role: "user", content: "hi" }],
  max_tokens: 1024,
}

beforeAll(async () => {
  server = new MockAnthropicServer({ models: ANTHROPIC_MODELS })
  await server.start()
  AnthropicSDK = (await import("/Users/matt/Sites/coco/node_modules/@anthropic-ai/sdk/index.mjs")).default
})

afterAll(async () => {
  await server.stop()
})

beforeEach(() => {
  server.reset()
})

async function post(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { ...BASE_HEADERS, ...headers },
    body: JSON.stringify(body),
  })
}

function parseSSE(text: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = []
  let currentEvent = ""
  for (const line of text.split("\n")) {
    if (line.startsWith("event: ")) currentEvent = line.slice(7)
    if (line.startsWith("data: ")) {
      events.push({ event: currentEvent, data: JSON.parse(line.slice(6)) })
    }
  }
  return events
}

async function readChunks(res: Response): Promise<string[]> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(decoder.decode(value, { stream: true }))
  }

  return chunks
}

describe("routing and protocol fidelity", () => {
  it("streams SSE for POST /v1/messages with stream:true", async () => {
    server.enqueue({ content: [{ type: "text", text: "Hello world" }] })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(res.headers.get("request-id")).toMatch(/^req_/)

    const events = parseSSE(await res.text())
    expect(events.map(event => event.event)).toEqual([
      "message_start",
      "ping",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ])
  })

  it("returns JSON for non-streaming messages", async () => {
    server.enqueue({
      content: [
        { type: "thinking", thinking: "Let me reason." },
        { type: "text", text: "Final answer." },
      ],
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: false })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/json")
    expect(res.headers.get("request-id")).toMatch(/^req_/)

    const body = await res.json() as Record<string, unknown>
    expect(body.type).toBe("message")
    expect(body.stop_reason).toBe("end_turn")
    expect(Array.isArray(body.content)).toBe(true)
    expect((body.content as Array<Record<string, unknown>>)[0].type).toBe("thinking")
    expect((body.content as Array<Record<string, unknown>>)[1].type).toBe("text")
  })

  it("handles beta route and beta headers the way the SDK sends them", async () => {
    server.setContextWindow("claude-sonnet-4-6", 5)
    server.enqueue({ content: [{ type: "text", text: "ok" }] })

    const rejected = await post("/v1/messages?beta=true", { ...BASE_REQUEST, stream: true })
    expect(rejected.status).toBe(400)

    const allowed = await post(
      "/v1/messages?beta=true",
      { ...BASE_REQUEST, stream: true },
      { "anthropic-beta": "context-1m-2025-08-07" },
    )

    expect(allowed.status).toBe(200)
    expect(server.requestLog.at(-1)?.betas).toContain("context-1m-2025-08-07")
    expect(server.requestLog.at(-1)?.path).toBe("/v1/messages?beta=true")
  })

  it("supports /v1/messages/count_tokens without consuming the response queue", async () => {
    server.enqueue({ content: [{ type: "text", text: "still queued" }] })

    const countRes = await post("/v1/messages/count_tokens", BASE_REQUEST)
    expect(countRes.status).toBe(200)
    expect(countRes.headers.get("content-type")).toBe("application/json")
    expect(await countRes.json()).toEqual({ input_tokens: expect.any(Number) })

    const messageRes = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const text = parseSSE(await messageRes.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).text)
      .join("")

    expect(text).toBe("still queued")
  })

  it("returns 404 for unknown routes", async () => {
    const res = await fetch(`${server.url}/v1/unknown`, { method: "POST" })
    expect(res.status).toBe(404)

    const body = await res.json() as Record<string, unknown>
    expect(body.type).toBe("error")
  })
})

describe("stream event shapes", () => {
  it("emits the expected message and block shapes", async () => {
    server.enqueue({
      content: [
        { type: "text", text: "hello" },
        { type: "thinking", thinking: "hmm" },
        { type: "tool_use", id: "tool_1", name: "Read", input: { path: "/tmp/x" } },
      ],
      stop_reason: "tool_use",
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const events = parseSSE(await res.text())

    const starts = events
      .filter(event => event.event === "content_block_start")
      .map(event => event.data as Record<string, unknown>)

    expect(starts[0].content_block).toEqual({ type: "text", text: "", citations: null })
    expect(starts[1].content_block).toEqual({ type: "thinking", thinking: "", signature: "" })
    expect(starts[2].content_block).toEqual({ type: "tool_use", id: "tool_1", name: "Read", input: "" })

    const delta = events.find(event => event.event === "message_delta")!.data as Record<string, unknown>
    expect((delta.delta as Record<string, unknown>).stop_reason).toBe("tool_use")
  })

  it("keeps request logging aligned with received headers and body", async () => {
    server.enqueue({ content: [{ type: "text", text: "ok" }] })

    await post("/v1/messages?beta=true", {
      ...BASE_REQUEST,
      stream: true,
      temperature: 0.5,
    }, {
      "anthropic-beta": "context-1m-2025-08-07,custom-beta",
    })

    const request = server.requestLog[0]
    expect(request.model).toBe("claude-sonnet-4-6")
    expect(request.stream).toBe(true)
    expect(request.temperature).toBe(0.5)
    expect(request.headers["x-api-key"]).toBe("test-key")
    expect(request.betas).toEqual(["context-1m-2025-08-07", "custom-beta"])
  })
})

describe("simulation: size and content", () => {
  it("inflates text output through simulate.size", async () => {
    server.enqueue({
      content: [{ type: "text", text: "Prefix." }],
      simulate: { size: { textTokens: 1000 } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const text = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).text)
      .join("")

    expect(text.startsWith("Prefix.")).toBe(true)
    expect(text.length).toBeGreaterThan(3500)
  })

  it("supports code-heavy and json-heavy content styles", async () => {
    server.enqueue({
      content: [
        { type: "text", text: "Intro" },
        { type: "thinking", thinking: "Trace" },
      ],
      simulate: {
        size: { textTokens: 400, thinkingTokens: 400 },
        content: { textStyle: "code_heavy", thinkingStyle: "json_heavy" },
      },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const deltas = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => event.data as Record<string, unknown>)

    const textBlock = deltas
      .filter(event => event.index === 0)
      .map(event => ((event.delta as Record<string, string>).text ?? ""))
      .join("")

    const thinkingBlock = deltas
      .filter(event => event.index === 1)
      .map(event => ((event.delta as Record<string, string>).thinking ?? ""))
      .join("")

    expect(textBlock).toContain("```")
    expect(thinkingBlock).toContain("\"step\"")
  })

  it("can inflate tool_use payloads through simulate.size", async () => {
    server.enqueue({
      content: [{ type: "tool_use", id: "tool_1", name: "Read", input: { path: "/tmp/x" } }],
      stop_reason: "tool_use",
      simulate: { size: { toolInputTokens: 800 } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const partialJson = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).partial_json ?? "")
      .join("")

    const parsed = JSON.parse(partialJson) as Record<string, unknown>
    expect(parsed.path).toBe("/tmp/x")
    expect(JSON.stringify(parsed).length).toBeGreaterThan(2500)
  })

  it("supports lazy consumer mode with synthesized content", async () => {
    server.enqueue({
      stop_reason: "tool_use",
      simulate: { size: { toolInputTokens: 500 } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const events = parseSSE(await res.text())
    const start = events.find(event => event.event === "content_block_start")!.data as Record<string, unknown>
    const json = events
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).partial_json ?? "")
      .join("")

    expect((start.content_block as Record<string, unknown>).type).toBe("tool_use")
    expect(JSON.parse(json)).toHaveProperty("file_path")
  })

  it("preserves explicitly-authored large tool inputs without reshaping them", async () => {
    const input = {
      root: {
        nested: Array.from({ length: 20 }, (_, index) => ({
          index,
          values: ["alpha", "beta", "gamma"],
          payload: { path: `/tmp/${index}.txt`, flags: { stable: true, visible: index % 2 === 0 } },
        })),
      },
    }

    server.enqueue({
      content: [{ type: "tool_use", id: "tool_precise", name: "Read", input }],
      stop_reason: "tool_use",
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const partialJson = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).partial_json ?? "")
      .join("")

    expect(JSON.parse(partialJson)).toEqual(input)
  })

  it("supports citations and redacted thinking blocks", async () => {
    server.enqueue({
      content: [
        {
          type: "text",
          text: "Quoted source material.",
          citations: [{
            type: "char_location",
            cited_text: "Quoted source",
            document_index: 0,
            document_title: "Mock doc",
            start_char_index: 0,
            end_char_index: 13,
          }],
        },
        { type: "redacted_thinking", data: "redacted-by-test" },
      ],
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const events = parseSSE(await res.text())

    expect(events.some(event => {
      const data = event.data as Record<string, unknown>
      const delta = data.delta as Record<string, unknown> | undefined
      return event.event === "content_block_delta" && delta?.type === "citations_delta"
    })).toBe(true)

    expect(events.some(event => {
      const data = event.data as Record<string, unknown>
      const block = data.content_block as Record<string, unknown> | undefined
      return event.event === "content_block_start" && block?.type === "redacted_thinking"
    })).toBe(true)
  })

  it("supports pathological nested tool json and exact streamed chunks", async () => {
    server.enqueue({
      content: [{
        type: "tool_use",
        id: "tool_pathological",
        name: "Read",
        input: { file_path: "/tmp/x" },
        input_json_chunks: ['{"outer": {"inner": [', '{"k":1},', '{"k":2}', ']}}'],
      }],
      stop_reason: "tool_use",
      simulate: { content: { toolInputStyle: "nested_json" } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const partialJson = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).partial_json ?? "")
      .join("")

    expect(JSON.parse(partialJson)).toEqual({ outer: { inner: [{ k: 1 }, { k: 2 }] } })
  })
})

describe("simulation: timing, transport, and faults", () => {
  it("can delay the first event", async () => {
    server.enqueue({
      content: [{ type: "text", text: "slow start" }],
      simulate: { timing: { firstEventDelayMs: 40 } },
    })

    const startedAt = Date.now()
    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    await res.text()
    const elapsed = Date.now() - startedAt

    expect(elapsed).toBeGreaterThanOrEqual(30)
  })

  it("can split SSE frames into multiple network chunks", async () => {
    server.enqueue({
      content: [{ type: "text", text: "split me across chunks" }],
      simulate: {
        transport: { splitFrames: true, frameChunkSize: 7, chunkSize: 6 },
        timing: { interChunkDelayMs: 1 },
      },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const chunks = await readChunks(res)

    expect(chunks.join("")).toContain("event: message_start")
    expect(chunks.join("")).toContain("event: message_stop")
    expect(chunks.some(chunk => chunk.length < chunks.join("").length)).toBe(true)
  })

  it("can inject an SSE error after a chosen event", async () => {
    server.enqueue({
      content: [{ type: "text", text: "boom" }],
      simulate: { faults: { sseErrorAfterEvent: "content_block_start" } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const events = parseSSE(await res.text())

    expect(events.map(event => event.event)).toContain("error")
    expect(events.map(event => event.event)).not.toContain("message_stop")
  })

  it("can truncate a stream after a chosen event", async () => {
    server.enqueue({
      content: [{ type: "text", text: "partial" }],
      simulate: { faults: { truncateAfterEvent: "content_block_stop" } },
    })

    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const events = parseSSE(await res.text())

    expect(events.map(event => event.event)).toContain("content_block_stop")
    expect(events.map(event => event.event)).not.toContain("message_delta")
    expect(events.map(event => event.event)).not.toContain("message_stop")
  })
})

describe("presets", () => {
  it("applies named presets for larger, slower, chunkier responses", async () => {
    server.enqueue({
      content: [{ type: "text", text: "Preset prefix." }],
      simulate: { preset: ["slow_start", "bursty_stream", "large_response", "code_heavy"] },
    })

    const startedAt = Date.now()
    const res = await post("/v1/messages", { ...BASE_REQUEST, stream: true })
    const text = parseSSE(await res.text())
      .filter(event => event.event === "content_block_delta")
      .map(event => ((event.data as Record<string, unknown>).delta as Record<string, string>).text ?? "")
      .join("")

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40)
    expect(text.startsWith("Preset prefix.")).toBe(true)
    expect(text).toContain("```")
    expect(text.length).toBeGreaterThan(10_000)
  })
})

describe("sdk parity", () => {
  it("works with Anthropic MessageStream including citation events", async () => {
    const client = new AnthropicSDK({ apiKey: "test-key", baseURL: server.url })
    const seenCitations: Array<Record<string, unknown>> = []

    server.enqueue({
      content: [{
        type: "text",
        text: "Answer with citation.",
        citations: [{
          type: "char_location",
          cited_text: "Answer",
          document_index: 0,
          document_title: "Mock doc",
          start_char_index: 0,
          end_char_index: 6,
        }],
      }],
    })

    const stream = client.messages.stream({ ...BASE_REQUEST, stream: true })
    stream.on("citation", citation => seenCitations.push(citation as Record<string, unknown>))
    const finalMessage = await stream.finalMessage()

    expect(seenCitations).toHaveLength(1)
    expect(finalMessage.content[0].type).toBe("text")
    expect(finalMessage.content[0].citations).toHaveLength(1)
  })

  it("works with the beta SDK route and surfaces redacted thinking blocks", async () => {
    const client = new AnthropicSDK({ apiKey: "test-key", baseURL: server.url })

    server.enqueue({
      content: [
        { type: "redacted_thinking", data: "redacted-by-sdk-test" },
        { type: "text", text: "Visible answer." },
      ],
    })

    const { data: stream, request_id } = await client.beta.messages.create({
      ...BASE_REQUEST,
      stream: true,
      betas: ["context-1m-2025-08-07"],
    }).withResponse()

    const events: Array<Record<string, unknown>> = []
    for await (const event of stream) {
      events.push(event as Record<string, unknown>)
    }

    expect(request_id).toMatch(/^req_/)
    expect(events.some(event =>
      event.type === "content_block_start" &&
      (event.content_block as Record<string, unknown>).type === "redacted_thinking",
    )).toBe(true)
  })

  it("lets the SDK accumulate nested tool json snapshots", async () => {
    const client = new AnthropicSDK({ apiKey: "test-key", baseURL: server.url })
    const snapshots: unknown[] = []

    server.enqueue({
      content: [{
        type: "tool_use",
        id: "tool_nested",
        name: "Read",
        input: { placeholder: true },
        input_json_chunks: ['{"outer":{"items":[', '{"value":1},', '{"value":2}', ']}}'],
      }],
      stop_reason: "tool_use",
    })

    const stream = client.messages.stream({ ...BASE_REQUEST, stream: true })
    stream.on("inputJson", (_partial, snapshot) => snapshots.push(snapshot))
    const finalMessage = await stream.finalMessage()

    expect(snapshots.at(-1)).toEqual({ outer: { items: [{ value: 1 }, { value: 2 }] } })
    expect(finalMessage.content[0].type).toBe("tool_use")
  })

  it("surfaces malformed streamed tool json as an SDK error", async () => {
    const client = new AnthropicSDK({ apiKey: "test-key", baseURL: server.url })

    server.enqueue({
      content: [{
        type: "tool_use",
        id: "tool_broken",
        name: "Read",
        input: { ok: true },
        raw_input_json: '{"broken": [1, 2,, 3]}',
      }],
      stop_reason: "tool_use",
    })

    const stream = client.messages.stream({ ...BASE_REQUEST, stream: true })
    await expect(stream.finalMessage()).rejects.toThrow()
  })
})
