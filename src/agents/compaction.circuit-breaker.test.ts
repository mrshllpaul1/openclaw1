import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeInStages } from "./compaction.js";

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual = await vi.importActual<typeof piCodingAgent>(
    "@earendil-works/pi-coding-agent"
  );
  return {
    ...actual,
    generateSummary: vi.fn(),
    estimateTokens: vi.fn(() => 4000),
  };
});

const mockGenerateSummary = vi.mocked(piCodingAgent.generateSummary);

const NON_TERMINAL_ERROR = new Error("summarizer rate limited");

describe("compaction circuit breaker in summarizeInStages (#58838)", () => {
  beforeEach(() => {
    mockGenerateSummary.mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const testModel = {
    provider: "anthropic",
    model: "claude-3-opus",
  } as unknown as NonNullable<ExtensionContext["model"]>;

  function makeAssistantMsg(content: string): AgentMessage {
    return {
      role: "assistant",
      content: [{ type: "text", text: content }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.4",
      usage: {
        input: 100,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 200,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  function makeUserMsg(content: string): AgentMessage {
    return { role: "user", content, timestamp: Date.now() };
  }

  function buildSplitMessages(partCount: number): AgentMessage[] {
    const msgs: AgentMessage[] = [];
    for (let i = 0; i < partCount * 4; i++) {
      msgs.push(makeUserMsg(`msg ${i}`));
      msgs.push(makeAssistantMsg(`reply ${i}`));
    }
    return msgs;
  }

  it("stops split loop after 2 consecutive generic fallbacks", async () => {
    vi.useFakeTimers();
    mockGenerateSummary.mockRejectedValue(NON_TERMINAL_ERROR);

    const messages = buildSplitMessages(3);
    const promise = summarizeInStages({
      messages,
      model: testModel,
      apiKey: "test-key",
      signal: new AbortController().signal,
      reserveTokens: 4000,
      maxChunkTokens: 4000,
      contextWindow: 128000,
      parts: 3,
      minMessagesForSplit: 2,
    });

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toContain("Context contained");
    vi.useRealTimers();
  });

  it("skips remaining splits and merge retry after circuit breaker opens", async () => {
    vi.useFakeTimers();
    // Each failing split burns 3 generateSummary calls (retryAsync attempts: 3).
    // The first chunk failure causes summarizeChunks to rethrow,
    // and summarizeWithFallback returns a generic fallback without retrying.
    // 5 splits: splits 1-2 consume 3 calls each, breaker opens at split 2.
    // Splits 3-5 and merge call are all SKIPPED.
    // Total: 6 calls (3 × 2 splits), NOT 15 + merge.
    mockGenerateSummary.mockRejectedValue(NON_TERMINAL_ERROR);

    const messages = buildSplitMessages(5);
    const promise = summarizeInStages({
      messages,
      model: testModel,
      apiKey: "test-key",
      signal: new AbortController().signal,
      reserveTokens: 4000,
      maxChunkTokens: 4000,
      contextWindow: 128000,
      parts: 5,
      minMessagesForSplit: 2,
    });

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toContain("Context contained");
    expect(mockGenerateSummary).toHaveBeenCalledTimes(6);
    vi.useRealTimers();
  });

  it("resets circuit breaker counter on successful split", async () => {
    vi.useFakeTimers();

    // Split 1: 3 failures → fallback (consecutive: 1)
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);

    // Split 2: success (consecutive: 0, reset)
    // Need one call per chunk; with 8 messages per split and
    // effectiveMax=3333, each message is its own chunk → 8 calls.
    // But summarizeChunks accumulates, so 8 consecutive successes.
    for (let i = 0; i < 20; i++) {
      mockGenerateSummary.mockResolvedValueOnce("split-2 summary");
    }

    // Split 3: 3 failures → fallback (consecutive: 1)
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);

    // Split 4: 3 failures → fallback (consecutive: 2, breaker opens)
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);

    const messages = buildSplitMessages(4);
    const promise = summarizeInStages({
      messages,
      model: testModel,
      apiKey: "test-key",
      signal: new AbortController().signal,
      reserveTokens: 4000,
      maxChunkTokens: 4000,
      contextWindow: 128000,
      parts: 4,
      minMessagesForSplit: 2,
    });

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toContain("split-2 summary");
    vi.useRealTimers();
  });

  it("completes all splits when no consecutive failures", async () => {
    vi.useFakeTimers();
    mockGenerateSummary.mockResolvedValue("split summary");

    const messages = buildSplitMessages(3);
    const promise = summarizeInStages({
      messages,
      model: testModel,
      apiKey: "test-key",
      signal: new AbortController().signal,
      reserveTokens: 4000,
      maxChunkTokens: 4000,
      contextWindow: 128000,
      parts: 3,
      minMessagesForSplit: 2,
    });

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toContain("split summary");
    vi.useRealTimers();
  });
});
