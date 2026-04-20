# anthropic-mock-server

Programmable mock server for the Anthropic Messages API. Drop-in replacement for `api.anthropic.com` in integration tests.

Point `ANTHROPIC_BASE_URL` at the mock and both the raw SDK (`@anthropic-ai/sdk`) and Agent SDK (`@anthropic-ai/claude-agent-sdk`) talk to it transparently. Tool execution, JSONL transcripts, compaction, retry logic, and stream handling all run for real. Only inference is replaced.

## Install

```bash
npm install --save-dev anthropic-mock-server
```

## Quick start

```ts
import { MockAnthropicServer, ANTHROPIC_MODELS } from "anthropic-mock-server"

const server = new MockAnthropicServer({ models: ANTHROPIC_MODELS })
await server.start()

// Queue a response
server.enqueue({
  content: [{ type: "text", text: "Hello from the mock!" }],
})

// Point the SDK at the mock
process.env.ANTHROPIC_BASE_URL = server.url
process.env.ANTHROPIC_API_KEY = "mock-key"

// ... run your SDK code ...

// Inspect what the SDK sent
console.log(server.requestLog[0].model)  // "claude-sonnet-4-6"
console.log(server.requestLog[0].tools)  // [...tools the SDK registered]

await server.stop()
```

## API

### `new MockAnthropicServer(options?)`

| Option | Type | Description |
|--------|------|-------------|
| `models` | `Record<string, ModelConfig>` | Model catalog. Keys are model IDs, values configure behavior (e.g. context window). Unknown models have no limits enforced. |

### `ANTHROPIC_MODELS`

Opt-in preset with current Anthropic model context windows (200k for all current models). Pass it as `models` or spread and customize:

```ts
import { ANTHROPIC_MODELS } from "anthropic-mock-server"

// Use as-is
new MockAnthropicServer({ models: ANTHROPIC_MODELS })

// Or customize
new MockAnthropicServer({
  models: {
    ...ANTHROPIC_MODELS,
    "my-fine-tune": { contextWindow: 100_000 },
  },
})
```

### `server.enqueue(response)`

Queue a response for the next `POST /v1/messages` request.

```ts
// Text response
server.enqueue({
  content: [{ type: "text", text: "Hello!" }],
})

// Thinking + text
server.enqueue({
  content: [
    { type: "thinking", thinking: "Let me consider..." },
    { type: "text", text: "Here's my answer." },
  ],
})

// Tool use (triggers real tool execution in the Agent SDK)
server.enqueue({
  content: [{
    type: "tool_use",
    id: "tool_1",
    name: "Read",
    input: { file_path: "/tmp/data.txt" },
  }],
  stop_reason: "tool_use",
})
```

Responses dequeue in FIFO order. If the queue is empty, the mock returns a default text response.

You can also omit `content` entirely and let the mock synthesize a plausible response from `simulate`:

```ts
server.enqueue({
  stop_reason: "tool_use",
  simulate: { size: { toolInputTokens: 5_000 } },
})
```

That is useful for “lazy consumer” mode where a test only cares about the kind of inference state being simulated, not the exact authored output.

### `response.simulate`

Mock-only controls for size, timing, transport behavior, and faults. This is the main way to simulate integration-relevant inference states.

```ts
server.enqueue({
  content: [{ type: "text", text: "Starting analysis..." }],
  simulate: {
    size: { textTokens: 10_000 },
    timing: { firstEventDelayMs: 150, interChunkDelayMs: 5, jitterMs: 2 },
    transport: { chunkSize: 48, splitFrames: true, frameChunkSize: 12 },
  },
})
```

Supported knobs:

| Field | Purpose |
|------|---------|
| `simulate.size` | Inflate text, thinking, or tool input payloads to target token sizes |
| `simulate.timing` | Delay first token, add per-event/per-chunk delay, and jitter |
| `simulate.transport` | Change content chunk size and split SSE frames across multiple writes |
| `simulate.faults` | Inject SSE errors, disconnects, or truncated streams after specific events |
| `simulate.content` | Bias synthesized filler toward plain text, code-heavy output, JSON-heavy output, repetitive text, citations, redacted thinking, or default block type |
| `simulate.preset` | Apply named presets like `slow_start`, `bursty_stream`, `large_response`, or `sse_error` |

Examples:

```ts
// Large response to trigger transcript compaction
server.enqueue({
  content: [{ type: "text", text: "Here's my analysis." }],
  simulate: { size: { textTokens: 50_000 } },
})

// Slow, bursty stream with chunked transport
server.enqueue({
  content: [{ type: "text", text: "Partial answer..." }],
  simulate: {
    timing: { firstEventDelayMs: 300, interChunkDelayMs: 20, jitterMs: 10 },
    transport: { chunkSize: 16, splitFrames: true, frameChunkSize: 8 },
  },
})

// Mid-stream error after the first content block begins
server.enqueue({
  content: [{ type: "text", text: "This will fail." }],
  simulate: { faults: { sseErrorAfterEvent: "content_block_start" } },
})

// Larger tool payloads for downstream JSONL/transcript stress
server.enqueue({
  content: [{
    type: "tool_use",
    id: "t1",
    name: "Read",
    input: { file_path: "/tmp/x.txt" },
  }],
  stop_reason: "tool_use",
  simulate: { size: { toolInputTokens: 5_000 } },
})
```

If you need precise tool streaming, you can still author the exact JSON fragments yourself:

```ts
server.enqueue({
  content: [{
    type: "tool_use",
    id: "tool_precise",
    name: "Read",
    input: { placeholder: true },
    input_json_chunks: ['{"outer":{"items":[', '{"value":1},', '{"value":2}', ']}}'],
  }],
  stop_reason: "tool_use",
})
```

And if you want explicit citations or redacted thinking blocks:

```ts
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
    { type: "redacted_thinking", data: "redacted-by-mock" },
  ],
})
```

This is useful for testing context window limits, compaction triggers, partial streaming, large transcript handling, and failure cleanup. The SDK still receives genuinely large payloads and real SSE traffic.

### `server.enqueueError(status, errorType, message)`

Queue an API error.

```ts
server.enqueueError(429, "rate_limit_error", "Rate limited")
server.enqueueError(529, "overloaded_error", "Overloaded")
```

### `server.setContextWindow(model, maxInputTokens)`

Override the context window for a model at runtime. Useful for per-test adjustments.

```ts
server.setContextWindow("claude-sonnet-4-6", 1000)  // Tiny window for testing
server.setContextWindow("claude-sonnet-4-6", null)   // Remove override
```

When a request's estimated token count exceeds the model's context window, the mock returns a `400` error with the same format as the real API:

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "prompt is too long: 250000 tokens > 200000 maximum"
  }
}
```

The `context-1m-2025-08-07` beta header raises the context window to 1M, matching real API behavior.

### `server.requestLog`

Array of all requests received, each with:

```ts
interface LoggedRequest {
  body: Record<string, unknown>      // Full parsed JSON body
  headers: Record<string, string>    // HTTP headers
  model: string                      // Shorthand: body.model
  messages: unknown[]                // Shorthand: body.messages
  tools: unknown[]                   // Shorthand: body.tools
  system: unknown                    // Shorthand: body.system
  stream: boolean                    // Shorthand: body.stream
  thinking: unknown                  // Shorthand: body.thinking
  temperature: unknown               // Shorthand: body.temperature
  betas: string[]                    // Parsed anthropic-beta/body betas
  path: string                       // Request path + query
}
```

### `server.reset()`

Clears the response queue, request log, and per-test model overrides. Call in `beforeEach`.

### `server.url`

The `http://127.0.0.1:{port}` address to pass as `ANTHROPIC_BASE_URL`.

## SSE protocol

The mock replicates the Anthropic Messages API streaming protocol:

```
event: message_start       → { type: "message_start", message: BetaMessage }
event: ping                → { type: "ping" }
event: content_block_start → { type: "content_block_start", index, content_block }
event: content_block_delta → { type: "content_block_delta", index, delta }
  (repeated for each chunk)
event: content_block_stop  → { type: "content_block_stop", index }
  (repeated for each content block)
event: message_delta       → { type: "message_delta", delta: { stop_reason }, usage }
event: message_stop        → { type: "message_stop" }
```

Content block types and their deltas:

| Block | Start shape | Delta type |
|-------|------------|------------|
| `text` | `{ type: "text", text: "", citations: null }` | `text_delta` |
| `thinking` | `{ type: "thinking", thinking: "", signature: "" }` | `thinking_delta` then `signature_delta` |
| `redacted_thinking` | `{ type: "redacted_thinking", data }` | none |
| `tool_use` | `{ type: "tool_use", id, name, input: "" }` | `input_json_delta` |

Text and JSON payloads are chunked into multiple delta events to exercise the SDK's accumulation logic.

## Supported endpoints

The mock currently supports:

- `POST /v1/messages`
- `POST /v1/messages?beta=true`
- `POST /v1/messages/count_tokens`
- `POST /v1/messages/count_tokens?beta=true`

Streaming and non-streaming message creation are both supported. `request-id` headers are included on JSON and SSE responses.

## With vitest

```ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest"
import { MockAnthropicServer, ANTHROPIC_MODELS } from "anthropic-mock-server"

let server: MockAnthropicServer

beforeAll(async () => {
  server = new MockAnthropicServer({ models: ANTHROPIC_MODELS })
  await server.start()
})

afterAll(() => server.stop())
beforeEach(() => server.reset())

it("responds with queued text", async () => {
  server.enqueue({ content: [{ type: "text", text: "Hello!" }] })

  const res = await fetch(`${server.url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      max_tokens: 1024,
    }),
  })

  expect(res.status).toBe(200)
  expect(res.headers.get("content-type")).toBe("text/event-stream")
})
```

## With the Agent SDK

```ts
import { query } from "@anthropic-ai/claude-agent-sdk"
import { MockAnthropicServer, ANTHROPIC_MODELS } from "anthropic-mock-server"

const server = new MockAnthropicServer({ models: ANTHROPIC_MODELS })
await server.start()

server.enqueue({
  content: [{ type: "text", text: "The answer is 42." }],
})

const response = query({
  prompt: "What is the answer?",
  options: {
    model: "claude-sonnet-4-6",
    cwd: "/tmp/test",
    permissionMode: "bypassPermissions",
    maxTurns: 1,
    env: {
      ANTHROPIC_API_KEY: "mock-key",
      ANTHROPIC_BASE_URL: server.url,
    },
  },
})

for await (const event of response) {
  if (event.type === "result") {
    console.log(event.result) // "The answer is 42."
  }
}

await server.stop()
```

## License

MIT
