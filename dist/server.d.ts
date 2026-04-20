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
export interface MockResponse {
    content?: MockContentBlock[];
    stop_reason?: string;
    simulate?: MockSimulation;
}
export type MockContentBlock = {
    type: "text";
    text: string;
    citations?: MockCitation[];
} | {
    type: "thinking";
    thinking: string;
} | {
    type: "redacted_thinking";
    data: string;
} | {
    type: "tool_use";
    id: string;
    name: string;
    input: unknown;
    raw_input_json?: string;
    input_json_chunks?: string[];
};
export interface MockSimulation {
    preset?: MockSimulationPreset | MockSimulationPreset[];
    size?: MockSizeSimulation;
    timing?: MockTimingSimulation;
    transport?: MockTransportSimulation;
    faults?: MockFaultSimulation;
    content?: MockContentSimulation;
}
export type MockSimulationPreset = "slow_start" | "bursty_stream" | "large_response" | "large_tool_use" | "code_heavy" | "json_heavy" | "citations_heavy" | "pathological_tool_json" | "sse_error" | "truncate_after_block";
export interface MockSizeSimulation {
    textTokens?: number;
    thinkingTokens?: number;
    toolInputTokens?: number;
    blocks?: Record<number, number>;
}
export interface MockTimingSimulation {
    firstEventDelayMs?: number;
    interEventDelayMs?: number;
    interChunkDelayMs?: number;
    jitterMs?: number;
}
export interface MockTransportSimulation {
    chunkSize?: number;
    splitFrames?: boolean;
    frameChunkSize?: number;
}
export interface MockFaultSimulation {
    sseErrorAfterEvent?: StreamEventName;
    disconnectAfterEvent?: StreamEventName;
    truncateAfterEvent?: StreamEventName;
    invalidToolJson?: boolean;
}
export interface MockContentSimulation {
    defaultBlock?: "text" | "thinking" | "tool_use" | "mixed";
    textStyle?: MockContentStyle;
    thinkingStyle?: MockContentStyle;
    toolInputStyle?: "arguments" | "document" | "nested_json";
    citationStyle?: "char_location";
    includeCitations?: boolean;
    includeRedactedThinking?: boolean;
}
export type MockContentStyle = "plain_text" | "code_heavy" | "json_heavy" | "repetitive";
export interface MockCitation {
    type: "char_location";
    cited_text: string;
    document_index: number;
    document_title: string | null;
    start_char_index: number;
    end_char_index: number;
}
export interface LoggedRequest {
    body: Record<string, unknown>;
    headers: Record<string, string | string[] | undefined>;
    model: string;
    messages: unknown[];
    tools: unknown[];
    system: unknown;
    stream: boolean;
    thinking: unknown;
    temperature: unknown;
    betas: string[];
    path: string;
}
export interface ModelConfig {
    contextWindow: number;
}
export interface MockServerOptions {
    models?: Record<string, ModelConfig>;
}
export declare const ANTHROPIC_MODELS: Record<string, ModelConfig>;
export declare class MockAnthropicServer {
    private server;
    private port;
    private queue;
    private _requestLog;
    private models;
    private modelOverrides;
    constructor(options?: MockServerOptions);
    get url(): string;
    get requestLog(): LoggedRequest[];
    enqueue(response: MockResponse): void;
    enqueueError(status: number, errorType: string, message: string): void;
    setContextWindow(model: string, maxInputTokens: number | null): void;
    reset(): void;
    start(): Promise<void>;
    stop(): Promise<void>;
    private handleRequest;
    private routeRequest;
    private handleMessages;
    private handleCountTokens;
    private resolveContextWindow;
    private buildMessage;
    private streamResponse;
    private writeJson;
    private writeJsonError;
}
type StreamEventName = "message_start" | "ping" | "content_block_start" | "content_block_delta" | "content_block_stop" | "message_delta" | "message_stop";
export {};
//# sourceMappingURL=server.d.ts.map