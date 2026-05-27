import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeInStages } from "./compaction.js";

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual = await vi.importActual<typeof piCodingAgent>("@earendil-works/pi-coding-agent");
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

  /**
   * Build enough messages so summarizeInStages splits into N parts.
   * estimateTokens returns 4000 per message; maxChunkTokens=4000.
   */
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
    // Each failing summarizeWithFallback burns 6 calls (3 first attempt + 3 oversize).
    // With 5 splits and circuit breaker at 2 consecutive failures:
    // - Split 1: 6 failures -> fallback (consecutive: 1)
    // - Split 2: 6 failures -> fallback (consecutive: 2, breaker opens)
    // - Splits 3-5: SKIPPED
    // - Merge retry: SKIPPED (breaker returns early)
    // Total calls: 12 (not 30+1 for merge)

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

    // Circuit breaker should stop after 2 splits
    // Each split burns 6 calls (3 initial + 3 oversize retry)
    // Total: 2 splits × 6 calls = 12 calls
    // NO merge retry (breaker returns early)
    expect(mockGenerateSummary).toHaveBeenCalledTimes(12);
    expect(result).toContain("Context contained");
    vi.useRealTimers();
  });

  it("resets circuit breaker counter on successful split", async () => {
    vi.useFakeTimers();
    // Each failing summarizeWithFallback burns 6 calls (3 first attempt + 3 oversize).
    // Successful split uses 1 call.

    // Split 1: 6 failures
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    // Split 2: 1 success
    mockGenerateSummary.mockResolvedValueOnce("split-2 summary");
    // Split 3: 6 failures (circuit breaker stops before split 4)
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
    mockGenerateSummary.mockRejectedValueOnce(NON_TERMINAL_ERROR);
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
