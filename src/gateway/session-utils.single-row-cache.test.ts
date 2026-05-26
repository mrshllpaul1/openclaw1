import { afterEach, describe, expect, test, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStorePath, saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";

const subagentRegistryReadMock = vi.hoisted(() => {
  const buildSubagentRunReadIndex = vi.fn(() => ({
    runsByControllerSessionKey: new Map<string, unknown[]>(),
    getDisplaySubagentRun: vi.fn(() => undefined),
    countActiveDescendantRuns: vi.fn(() => 0),
  }));
  return {
    buildSubagentRunReadIndex,
    countActiveDescendantRuns: vi.fn(() => 0),
    getSessionDisplaySubagentRunByChildSessionKey: vi.fn(() => undefined),
    getSubagentSessionRuntimeMs: vi.fn(() => undefined),
    getSubagentSessionStartedAt: vi.fn(() => undefined),
    isSubagentRunLive: vi.fn(() => false),
    listSubagentRunsForController: vi.fn(() => []),
    resolveSubagentSessionStatus: vi.fn(() => undefined),
  };
});

vi.mock("../agents/subagent-registry-read.js", () => subagentRegistryReadMock);

import { loadGatewaySessionRow } from "./session-utils.js";

describe("single gateway session row child-session cache", () => {
  afterEach(() => {
    resetConfigRuntimeState();
    resetPluginRuntimeStateForTest();
    vi.clearAllMocks();
  });

  test("shares the child-session index across repeated single-row loads for the same store", async () => {
    await withStateDirEnv("openclaw-single-row-cache-", async () => {
      const cfg: OpenClawConfig = {
        agents: {
          list: [
            {
              id: "main",
              default: true,
              workspace: "/tmp/openclaw-single-row-cache",
            },
          ],
          defaults: { model: { primary: "openai/gpt-5.4" } },
        },
      } as OpenClawConfig;
      setRuntimeConfigSnapshot(cfg, cfg);
      const now = Math.floor(Date.now() / 1_000) * 1_000 + 100;
      const store: Record<string, SessionEntry> = {
        "agent:main:subagent:parent-a": {
          sessionId: "parent-a",
          updatedAt: now,
        },
        "agent:main:subagent:child-a": {
          sessionId: "child-a",
          parentSessionKey: "agent:main:subagent:parent-a",
          updatedAt: now,
          status: "running",
        },
        "agent:main:subagent:parent-b": {
          sessionId: "parent-b",
          updatedAt: now,
        },
        "agent:main:subagent:child-b": {
          sessionId: "child-b",
          parentSessionKey: "agent:main:subagent:parent-b",
          updatedAt: now,
          status: "running",
        },
      };
      await saveSessionStore(resolveStorePath(cfg.session?.store, { agentId: "main" }), store);

      const rowA = loadGatewaySessionRow("agent:main:subagent:parent-a", { now });
      const rowB = loadGatewaySessionRow("agent:main:subagent:parent-b", { now: now + 50 });
      const rowAAfterWindow = loadGatewaySessionRow("agent:main:subagent:parent-a", {
        now: now + 1_500,
      });

      expect(rowA?.childSessions).toEqual(["agent:main:subagent:child-a"]);
      expect(rowB?.childSessions).toEqual(["agent:main:subagent:child-b"]);
      expect(rowAAfterWindow?.childSessions).toEqual(["agent:main:subagent:child-a"]);
      expect(subagentRegistryReadMock.buildSubagentRunReadIndex).toHaveBeenCalledTimes(2);
    });
  });
});
