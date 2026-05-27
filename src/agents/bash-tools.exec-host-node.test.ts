import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type StrictInlineEvalBoundary =
  typeof import("./bash-tools.exec-host-shared.js").enforceStrictInlineEvalApprovalBoundary;
type ExecAutoReviewer = typeof import("../infra/exec-auto-review.js").defaultExecAutoReviewer;

const INLINE_EVAL_HIT = {
  executable: "python3",
  normalizedExecutable: "python3",
  flag: "-c",
  argv: ["python3", "-c", "print(1)"],
};

const preparedPlan = vi.hoisted(() => ({
  argv: ["bun", "./script.ts"],
  cwd: "/tmp/work",
  commandText: "bun ./script.ts",
  commandPreview: "bun ./script.ts",
  agentId: "prepared-agent",
  sessionKey: "prepared-session",
  mutableFileOperand: {
    argvIndex: 1,
    path: "/tmp/work/script.ts",
    sha256: "abc123",
  },
}));

const callGatewayToolMock = vi.hoisted(() => vi.fn());
const listNodesMock = vi.hoisted(() => vi.fn());
const parsePreparedSystemRunPayloadMock = vi.hoisted(() => vi.fn());
const requiresExecApprovalMock = vi.hoisted(() => vi.fn(() => true));
const resolveExecHostApprovalContextMock = vi.hoisted(() =>
  vi.fn(() => ({
    approvals: { allowlist: [], file: { version: 1, agents: {} } },
    hostSecurity: "full",
    hostAsk: "off",
    askFallback: "deny",
  })),
);
const createAndRegisterDefaultExecApprovalRequestMock = vi.hoisted(() => vi.fn());
const resolveApprovalDecisionOrUndefinedMock = vi.hoisted(() =>
  vi.fn(async (): Promise<string | null | undefined> => "allow-once"),
);
const createExecApprovalDecisionStateMock = vi.hoisted(() =>
  vi.fn(
    (): {
      baseDecision: { timedOut: boolean };
      approvedByAsk: boolean;
      deniedReason: string | null;
    } => ({
      baseDecision: { timedOut: false },
      approvedByAsk: false,
      deniedReason: null,
    }),
  ),
);
const buildExecApprovalPendingToolResultMock = vi.hoisted(() => vi.fn());
const sendExecApprovalFollowupResultMock = vi.hoisted(() => vi.fn(async () => undefined));
const enforceStrictInlineEvalApprovalBoundaryMock = vi.hoisted(() =>
  vi.fn<StrictInlineEvalBoundary>((value) => ({
    approvedByAsk:
      value.baseDecision.timedOut &&
      value.approvedByAsk &&
      (value.requiresInlineEvalApproval || value.requiresExplicitApproval === true)
        ? false
        : value.approvedByAsk,
    deniedReason:
      value.baseDecision.timedOut &&
      value.approvedByAsk &&
      (value.requiresInlineEvalApproval || value.requiresExplicitApproval === true)
        ? (value.deniedReason ?? "approval-timeout")
        : value.deniedReason,
  })),
);
const registerExecApprovalRequestForHostOrThrowMock = vi.hoisted(() =>
  vi.fn(async () => undefined),
);
const evaluateShellAllowlistMock = vi.hoisted(() =>
  vi.fn(() => ({
    allowlistMatches: [],
    analysisOk: true,
    allowlistSatisfied: false,
    segments: [{ resolution: null, argv: ["bun", "./script.ts"] }],
    segmentAllowlistEntries: [],
  })),
);
const detectInterpreterInlineEvalArgvMock = vi.hoisted(() =>
  vi.fn(
    (): {
      executable: string;
      normalizedExecutable: string;
      flag: string;
      argv: string[];
    } | null => null,
  ),
);
const buildNodeShellCommandMock = vi.hoisted(() =>
  vi.fn(() => ["/bin/sh", "-lc", "bun ./script.ts"]),
);
const defaultExecAutoReviewerMock = vi.hoisted(() =>
  vi.fn<ExecAutoReviewer>(async () => ({
    decision: "allow-once",
    risk: "low",
    rationale: "allowed",
  })),
);

vi.mock("../infra/exec-approvals.js", () => ({
  ONE_TIME_EXEC_APPROVAL_DECISIONS: ["allow-once", "deny"],
  evaluateShellAllowlist: evaluateShellAllowlistMock,
  hasDurableExecApproval: vi.fn(() => false),
  requiresExecApproval: requiresExecApprovalMock,
  resolveExecApprovalAllowedDecisions: vi.fn(() => ["allow-once", "allow-always", "deny"]),
  resolveExecApprovalsFromFile: vi.fn(() => ({
    allowlist: [],
    file: { version: 1, agents: {} },
  })),
}));

vi.mock("../infra/command-analysis/inline-eval.js", () => ({
  describeInterpreterInlineEval: vi.fn(() => "inline-eval"),
  detectInterpreterInlineEvalArgv: detectInterpreterInlineEvalArgvMock,
}));

vi.mock("../infra/exec-auto-review.js", () => ({
  defaultExecAutoReviewer: defaultExecAutoReviewerMock,
}));

vi.mock("../infra/node-shell.js", () => ({
  buildNodeShellCommand: buildNodeShellCommandMock,
}));

vi.mock("../infra/system-run-approval-context.js", () => ({
  parsePreparedSystemRunPayload: parsePreparedSystemRunPayloadMock,
}));

vi.mock("./bash-tools.exec-approval-request.js", () => ({
  buildExecApprovalRequesterContext: vi.fn(() => ({})),
  buildExecApprovalTurnSourceContext: vi.fn(() => ({})),
  registerExecApprovalRequestForHostOrThrow: registerExecApprovalRequestForHostOrThrowMock,
}));

vi.mock("./bash-tools.exec-host-shared.js", () => ({
  resolveExecHostApprovalContext: resolveExecHostApprovalContextMock,
  buildDefaultExecApprovalRequestArgs: vi.fn(() => ({})),
  createAndRegisterDefaultExecApprovalRequest: createAndRegisterDefaultExecApprovalRequestMock,
  shouldResolveExecApprovalUnavailableInline: vi.fn(() => false),
  buildExecApprovalFollowupTarget: vi.fn(() => ({ approvalId: "approval-1" })),
  resolveApprovalDecisionOrUndefined: resolveApprovalDecisionOrUndefinedMock,
  createExecApprovalDecisionState: createExecApprovalDecisionStateMock,
  enforceStrictInlineEvalApprovalBoundary: enforceStrictInlineEvalApprovalBoundaryMock,
  sendExecApprovalFollowupResult: sendExecApprovalFollowupResultMock,
  buildExecApprovalPendingToolResult: buildExecApprovalPendingToolResultMock,
  buildHeadlessExecApprovalDeniedMessage: vi.fn(() => "denied"),
}));

vi.mock("./bash-tools.exec-runtime.js", () => ({
  DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS: 70_000,
  DEFAULT_NOTIFY_TAIL_CHARS: 1000,
  createApprovalSlug: vi.fn(() => "slug"),
  normalizeNotifyOutput: vi.fn((value: string) => value),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: callGatewayToolMock,
}));

vi.mock("./tools/nodes-utils.js", () => ({
  listNodes: listNodesMock,
  resolveNodeIdFromList: vi.fn(() => "node-1"),
}));

vi.mock("../logger.js", () => ({
  logInfo: vi.fn(),
}));

let executeNodeHostCommand: typeof import("./bash-tools.exec-host-node.js").executeNodeHostCommand;

type MockNodeInvokeParams = {
  command?: string;
  params?: Record<string, unknown>;
};

type GatewayToolCall = {
  method: string;
  options: { timeoutMs?: number };
  params?: MockNodeInvokeParams;
  callOptions?: unknown;
};

function requireGatewayCall(index: number): GatewayToolCall {
  const call = callGatewayToolMock.mock.calls[index];
  if (!call) {
    throw new Error(`expected gateway call at index ${index}`);
  }
  const [method, options, params, callOptions] = call as [
    string,
    { timeoutMs?: number },
    MockNodeInvokeParams | undefined,
    unknown,
  ];
  return { method, options, params, callOptions };
}

function requireGatewayCommand(command: string): GatewayToolCall {
  const call = callGatewayToolMock.mock.calls.find(
    ([method, , params]) =>
      method === "node.invoke" && (params as MockNodeInvokeParams | undefined)?.command === command,
  );
  if (!call) {
    throw new Error(`expected gateway command ${command}`);
  }
  const [method, options, params, callOptions] = call as [
    string,
    { timeoutMs?: number },
    MockNodeInvokeParams | undefined,
    unknown,
  ];
  return { method, options, params, callOptions };
}

function requireRunParams(call: GatewayToolCall): Record<string, unknown> {
  expect(call.method).toBe("node.invoke");
  expect(call.params?.command).toBe("system.run");
  const params = call.params?.params;
  if (!params) {
    throw new Error("expected system.run params");
  }
  return params;
}

function requireRegisteredApprovalRequest(): Record<string, unknown> {
  const calls = registerExecApprovalRequestForHostOrThrowMock.mock.calls as unknown as [
    Record<string, unknown>,
  ][];
  const firstCall = calls[0];
  if (!firstCall) {
    throw new Error("expected approval request registration");
  }
  return firstCall[0];
}

function expectSystemRunInvoke(params: { invokeTimeoutMs: number; runTimeoutMs: number }) {
  const call = requireGatewayCommand("system.run");
  expect(call.options.timeoutMs).toBe(params.invokeTimeoutMs);
  expect(requireRunParams(call).timeoutMs).toBe(params.runTimeoutMs);
}

describe("executeNodeHostCommand", () => {
  beforeAll(async () => {
    ({ executeNodeHostCommand } = await import("./bash-tools.exec-host-node.js"));
  });

  beforeEach(() => {
    callGatewayToolMock.mockReset();
    callGatewayToolMock.mockImplementation(
      async (method: string, _options: unknown, params: MockNodeInvokeParams | undefined) => {
        if (method !== "node.invoke") {
          if (method === "exec.approval.resolve") {
            return { ok: true };
          }
          throw new Error(`unexpected gateway method: ${method}`);
        }
        if (params?.command === "system.run.prepare") {
          return { payload: { plan: preparedPlan } };
        }
        if (params?.command === "system.run") {
          return {
            payload: {
              success: true,
              stdout: "ok",
              stderr: "",
              exitCode: 0,
              timedOut: false,
            },
          };
        }
        throw new Error(`unexpected node invoke command: ${String(params?.command)}`);
      },
    );
    listNodesMock.mockReset();
    listNodesMock.mockResolvedValue([
      {
        nodeId: "node-1",
        commands: ["system.run", "system.run.prepare"],
        platform: process.platform,
      },
    ]);
    parsePreparedSystemRunPayloadMock.mockReset();
    parsePreparedSystemRunPayloadMock.mockReturnValue({ plan: preparedPlan });
    requiresExecApprovalMock.mockReset();
    requiresExecApprovalMock.mockReturnValue(true);
    resolveExecHostApprovalContextMock.mockReset();
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "full",
      hostAsk: "off",
      askFallback: "deny",
    });
    createAndRegisterDefaultExecApprovalRequestMock.mockReset();
    createAndRegisterDefaultExecApprovalRequestMock.mockImplementation(async (args?: unknown) => {
      const register =
        args && typeof args === "object" && "register" in args
          ? (args as { register?: (approvalId: string) => Promise<void> }).register
          : undefined;
      await register?.("approval-1");
      return {
        approvalId: "approval-1",
        approvalSlug: "slug-1",
        warningText: "",
        expiresAtMs: Date.now() + 60_000,
        preResolvedDecision: null,
        initiatingSurface: "origin",
        sentApproverDms: false,
        unavailableReason: null,
      };
    });
    resolveApprovalDecisionOrUndefinedMock.mockReset();
    resolveApprovalDecisionOrUndefinedMock.mockResolvedValue("allow-once");
    createExecApprovalDecisionStateMock.mockReset();
    createExecApprovalDecisionStateMock.mockReturnValue({
      baseDecision: { timedOut: false },
      approvedByAsk: false,
      deniedReason: null,
    });
    buildExecApprovalPendingToolResultMock.mockReset();
    buildExecApprovalPendingToolResultMock.mockReturnValue({
      content: [],
      details: { status: "approval-pending" },
    });
    sendExecApprovalFollowupResultMock.mockReset();
    enforceStrictInlineEvalApprovalBoundaryMock.mockReset();
    enforceStrictInlineEvalApprovalBoundaryMock.mockImplementation((value) => ({
      approvedByAsk:
        value.baseDecision.timedOut &&
        value.approvedByAsk &&
        (value.requiresInlineEvalApproval || value.requiresExplicitApproval === true)
          ? false
          : value.approvedByAsk,
      deniedReason:
        value.baseDecision.timedOut &&
        value.approvedByAsk &&
        (value.requiresInlineEvalApproval || value.requiresExplicitApproval === true)
          ? (value.deniedReason ?? "approval-timeout")
          : value.deniedReason,
    }));
    detectInterpreterInlineEvalArgvMock.mockReset();
    detectInterpreterInlineEvalArgvMock.mockReturnValue(null);
    evaluateShellAllowlistMock.mockReset();
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["bun", "./script.ts"] }],
      segmentAllowlistEntries: [],
    });
    buildNodeShellCommandMock.mockReset();
    buildNodeShellCommandMock.mockReturnValue(["/bin/sh", "-lc", "bun ./script.ts"]);
    defaultExecAutoReviewerMock.mockReset();
    defaultExecAutoReviewerMock.mockResolvedValue({
      decision: "allow-once",
      risk: "low",
      rationale: "allowed",
    });
    registerExecApprovalRequestForHostOrThrowMock.mockReset();
  });

  it("forwards prepared systemRunPlan on async node invoke after approval", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "full",
      hostAsk: "always",
      askFallback: "deny",
    });

    const result = await executeNodeHostCommand({
      command: "bun ./script.ts",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
      turnSourceChannel: "telegram",
      turnSourceTo: "telegram:12345",
      turnSourceAccountId: "work",
      turnSourceThreadId: "42",
    });

    expect(result.details?.status).toBe("approval-pending");
    expect(requireRegisteredApprovalRequest().systemRunPlan).toEqual(preparedPlan);

    await vi.waitFor(() => {
      expect(callGatewayToolMock).toHaveBeenCalledTimes(3);
    });

    const call = requireGatewayCall(2);
    expect(call.options.timeoutMs).toBe(35_000);
    expect(call.callOptions).toEqual({ scopes: ["operator.write", "operator.approvals"] });
    const runParams = requireRunParams(call);
    expect(runParams.approved).toBe(true);
    expect(runParams.approvalDecision).toBe("allow-once");
    expect(runParams.systemRunPlan).toEqual(preparedPlan);
    expect(runParams.timeoutMs).toBe(30_000);
    expect(runParams.turnSourceChannel).toBe("telegram");
    expect(runParams.turnSourceTo).toBe("telegram:12345");
    expect(runParams.turnSourceAccountId).toBe("work");
    expect(runParams.turnSourceThreadId).toBe("42");
  });

  it("does not auto-review when host policy requires every command to ask", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "always",
      askFallback: "deny",
    });

    const result = await executeNodeHostCommand({
      command: "pwd",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
  });

  it("auto-reviews node commands using the original parsed argv", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "pwd"],
        commandText: "/bin/sh -lc pwd",
        commandPreview: "pwd",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["pwd"] }],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "pwd",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "pwd",
        argv: ["pwd"],
        host: "node",
      }),
    );
    expect(registerExecApprovalRequestForHostOrThrowMock).toHaveBeenCalledTimes(1);
    expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    expect(result.details?.status).toBe("completed");
    expect(
      callGatewayToolMock.mock.calls.some(([method]) => method === "exec.approval.resolve"),
    ).toBe(true);
    const runParams = requireRunParams(requireGatewayCommand("system.run"));
    expect(runParams.approved).toBe(true);
    expect(runParams.approvalDecision).toBe("allow-once");
    const approvalRequest = requireRegisteredApprovalRequest();
    expect(approvalRequest.requireDeliveryRoute).toBe(false);
    expect(approvalRequest.suppressDelivery).toBe(true);
    expect(runParams.runId).toBe(approvalRequest.approvalId);
  });

  it("keeps unparsable node commands on explicit approval in auto-review mode", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "cat <<EOF\n$SECRET\nEOF"],
        commandText: "/bin/sh -lc 'cat <<EOF\n$SECRET\nEOF'",
        commandPreview: "cat <<EOF\n$SECRET\nEOF",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: false,
      allowlistSatisfied: false,
      segments: [],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "cat <<EOF\n$SECRET\nEOF",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
  });

  it("keeps compound node commands on explicit approval in auto-review mode", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "pwd; rm -rf dist"],
        commandText: '/bin/sh -lc "pwd; rm -rf dist"',
        commandPreview: "pwd; rm -rf dist",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [
        { resolution: null, argv: ["pwd"] },
        { resolution: null, argv: ["rm", "-rf", "dist"] },
      ],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "pwd; rm -rf dist",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
  });

  it("does not build a human approval prompt for node auto-review allows", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "pwd"],
        commandText: "/bin/sh -lc pwd",
        commandPreview: "pwd",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["pwd"] }],
      segmentAllowlistEntries: [],
    });
    const result = await executeNodeHostCommand({
      command: "pwd",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).toHaveBeenCalled();
    expect(registerExecApprovalRequestForHostOrThrowMock).toHaveBeenCalledTimes(1);
    expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    expect(result.details?.status).toBe("completed");
    expect(
      callGatewayToolMock.mock.calls.some(([method]) => method === "exec.approval.resolve"),
    ).toBe(true);
    const runParams = requireRunParams(requireGatewayCommand("system.run"));
    expect(runParams.approved).toBe(true);
    expect(runParams.approvalDecision).toBe("allow-once");
    const approvalRequest = requireRegisteredApprovalRequest();
    expect(approvalRequest.requireDeliveryRoute).toBe(false);
    expect(approvalRequest.suppressDelivery).toBe(true);
    expect(runParams.runId).toBe(approvalRequest.approvalId);
  });

  it("keeps mutable script operands on explicit approval in node auto-review mode", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["node", "/tmp/work/script.js"],
        commandText: "node /tmp/work/script.js",
        commandPreview: "node /tmp/work/script.js",
        mutableFileOperand: {
          argvIndex: 1,
          path: "/tmp/work/script.js",
          sha256: "abc123",
        },
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["node", "/tmp/work/script.js"] }],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "node /tmp/work/script.js",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
  });

  it("fails closed when a prepared node omits required mutable script binding", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["node", "/tmp/work/script.js"],
        commandText: "node /tmp/work/script.js",
        commandPreview: "node /tmp/work/script.js",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["node", "/tmp/work/script.js"] }],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "node /tmp/work/script.js",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.details?.status).toBe("failed");
    expect(JSON.stringify(result.content)).toContain(
      "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
    );
    expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
  });

  it("requires approval for allowlisted mutable script operands on node", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["node", "/tmp/work/script.js"],
        commandText: "node /tmp/work/script.js",
        commandPreview: "node /tmp/work/script.js",
        mutableFileOperand: {
          argvIndex: 1,
          path: "/tmp/work/script.js",
          sha256: "abc123",
        },
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: true,
      segments: [{ resolution: null, argv: ["node", "/tmp/work/script.js"] }],
      segmentAllowlistEntries: [],
    });
    requiresExecApprovalMock.mockReturnValue(false);

    const result = await executeNodeHostCommand({
      command: "node /tmp/work/script.js",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(buildExecApprovalPendingToolResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ allowedDecisions: ["allow-once", "deny"] }),
    );
    expect(result.details?.status).toBe("approval-pending");
  });

  it("keeps strict inline-eval node commands on explicit approval", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    detectInterpreterInlineEvalArgvMock.mockReturnValue(INLINE_EVAL_HIT);

    const result = await executeNodeHostCommand({
      command: "python3 -c 'print(1)'",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      strictInlineEval: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
  });

  it("keeps security audit suppression edits on explicit approval in node auto-review mode", async () => {
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "openclaw config set security.audit.suppressions '[]'"],
        commandText: "/bin/sh -lc \"openclaw config set security.audit.suppressions '[]'\"",
        commandPreview: "openclaw config set security.audit.suppressions '[]'",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [
        {
          resolution: null,
          argv: ["openclaw", "config", "set", "security.audit.suppressions", "[]"],
        },
      ],
      segmentAllowlistEntries: [],
    });

    const warnings: string[] = [];
    const result = await executeNodeHostCommand({
      command: "openclaw config set security.audit.suppressions '[]'",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings,
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(defaultExecAutoReviewerMock).not.toHaveBeenCalled();
    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(buildExecApprovalPendingToolResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ allowedDecisions: ["allow-once", "deny"] }),
    );
    expect(result.details?.status).toBe("approval-pending");
    expect(warnings).toContain(
      "Warning: security audit suppression changes require explicit approval unless exec is running in yolo mode.",
    );
  });

  it("fails closed for cwd-changing shell script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-shell-script-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh run.sh"],
          cwd: tmp,
          commandText: "/bin/sh -lc 'cd other && sh run.sh'",
          commandPreview: "cd other && sh run.sh",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh run.sh",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-script-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c ./run.sh"],
          cwd: tmp,
          commandText: "/bin/sh -lc 'cd other && sh -c ./run.sh'",
          commandPreview: "cd other && sh -c ./run.sh",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", "./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c ./run.sh",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell env script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-env-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c 'env ./run.sh'"],
          cwd: tmp,
          commandText: "/bin/sh -lc \"cd other && sh -c 'env ./run.sh'\"",
          commandPreview: "cd other && sh -c 'env ./run.sh'",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", "env ./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c 'env ./run.sh'",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell source script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-source-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c '. ./run.sh'"],
          cwd: tmp,
          commandText: "/bin/sh -lc \"cd other && sh -c '. ./run.sh'\"",
          commandPreview: "cd other && sh -c '. ./run.sh'",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", ". ./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c '. ./run.sh'",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell exec script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-exec-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c 'exec ./run.sh'"],
          cwd: tmp,
          commandText: "/bin/sh -lc \"cd other && sh -c 'exec ./run.sh'\"",
          commandPreview: "cd other && sh -c 'exec ./run.sh'",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", "exec ./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c 'exec ./run.sh'",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell exec env script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-exec-env-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c 'exec env ./run.sh'"],
          cwd: tmp,
          commandText: "/bin/sh -lc \"cd other && sh -c 'exec env ./run.sh'\"",
          commandPreview: "cd other && sh -c 'exec env ./run.sh'",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", "exec env ./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c 'exec env ./run.sh'",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for cwd-changing inline shell command script chains before node approval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-cwd-inline-command-"));
    try {
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      parsePreparedSystemRunPayloadMock.mockReturnValue({
        plan: {
          ...preparedPlan,
          argv: ["/bin/sh", "-lc", "cd other && sh -c 'command ./run.sh'"],
          cwd: tmp,
          commandText: "/bin/sh -lc \"cd other && sh -c 'command ./run.sh'\"",
          commandPreview: "cd other && sh -c 'command ./run.sh'",
          mutableFileOperand: null,
        },
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: true,
        segments: [
          { resolution: null, argv: ["cd", "other"] },
          { resolution: null, argv: ["sh", "-c", "command ./run.sh"] },
        ],
        segmentAllowlistEntries: [],
      });

      const result = await executeNodeHostCommand({
        command: "cd other && sh -c 'command ./run.sh'",
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare to return mutable script operand binding",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("requests human approval when node auto-review asks on an approval miss", async () => {
    const warnings: string[] = [];
    defaultExecAutoReviewerMock.mockResolvedValueOnce({
      decision: "ask",
      risk: "high",
      rationale: "command mutates files",
    });
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "deny",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "rm -rf dist"],
        commandText: "/bin/sh -lc 'rm -rf dist'",
        commandPreview: "rm -rf dist",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["rm", "-rf", "dist"] }],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "rm -rf dist",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings,
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(createAndRegisterDefaultExecApprovalRequestMock).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("approval-pending");
    expect(warnings).toEqual([
      "Exec auto-review deferred to human approval (risk=high): command mutates files",
    ]);
  });

  it("does not let node auto-review ask use timeout fallback approval", async () => {
    defaultExecAutoReviewerMock.mockResolvedValueOnce({
      decision: "ask",
      risk: "high",
      rationale: "command mutates files",
    });
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "allowlist",
      hostAsk: "on-miss",
      askFallback: "allowlist",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["/bin/sh", "-lc", "rm -rf dist"],
        commandText: "/bin/sh -lc 'rm -rf dist'",
        commandPreview: "rm -rf dist",
        mutableFileOperand: null,
      },
    });
    evaluateShellAllowlistMock.mockReturnValue({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["rm", "-rf", "dist"] }],
      segmentAllowlistEntries: [],
    });
    resolveApprovalDecisionOrUndefinedMock.mockResolvedValue(null);
    createExecApprovalDecisionStateMock.mockReturnValue({
      baseDecision: { timedOut: true },
      approvedByAsk: false,
      deniedReason: null,
    });

    const result = await executeNodeHostCommand({
      command: "rm -rf dist",
      workdir: "/tmp/work",
      env: {},
      security: "allowlist",
      ask: "on-miss",
      autoReview: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.details?.status).toBe("approval-pending");
  });

  it("builds a local systemRunPlan for non-script approval when the node omits prepare", async () => {
    listNodesMock.mockResolvedValueOnce([
      {
        nodeId: "node-1",
        commands: ["system.run", "system.which", "system.notify"],
        platform: "darwin",
      },
    ]);
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "full",
      hostAsk: "always",
      askFallback: "deny",
    });
    buildNodeShellCommandMock.mockReturnValueOnce(["/bin/sh", "-lc", "pwd"]);
    evaluateShellAllowlistMock.mockReturnValueOnce({
      allowlistMatches: [],
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ resolution: null, argv: ["pwd"] }],
      segmentAllowlistEntries: [],
    });

    const result = await executeNodeHostCommand({
      command: "pwd",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.details?.status).toBe("approval-pending");
    expect(parsePreparedSystemRunPayloadMock).not.toHaveBeenCalled();
    const expectedPlan = {
      argv: ["/bin/sh", "-lc", "pwd"],
      cwd: "/tmp/work",
      commandText: "/bin/sh -lc pwd",
      commandPreview: "pwd",
      agentId: "requested-agent",
      sessionKey: "requested-session",
    };
    expect(requireRegisteredApprovalRequest().systemRunPlan).toEqual(expectedPlan);

    await vi.waitFor(() => {
      const call = requireGatewayCommand("system.run");
      expect(call.callOptions).toEqual({ scopes: ["operator.write", "operator.approvals"] });
      const runParams = requireRunParams(call);
      expect(runParams.rawCommand).toBe(expectedPlan.commandText);
      expect(runParams.systemRunPlan).toEqual(expectedPlan);
    });
  });

  it("skips approval prepare in full/off mode", async () => {
    await executeNodeHostCommand({
      command: "bun ./script.ts",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
      notifyOnExit: false,
    });

    expect(callGatewayToolMock).toHaveBeenCalledTimes(1);
    const call = requireGatewayCall(0);
    expect(call.options.timeoutMs).toBe(35_000);
    const runParams = requireRunParams(call);
    expect(runParams.command).toEqual(["/bin/sh", "-lc", "bun ./script.ts"]);
    expect(runParams.rawCommand).toBe("bun ./script.ts");
    expect(typeof runParams.runId).toBe("string");
    expect(runParams.suppressNotifyOnExit).toBe(true);
    expect(runParams.timeoutMs).toBe(30_000);
    expect(Object.hasOwn(runParams, "systemRunPlan")).toBe(false);
  });

  it("rejects disconnected node targets before invoking system.run", async () => {
    listNodesMock.mockResolvedValueOnce([
      {
        nodeId: "node-1",
        commands: ["system.run", "system.run.prepare"],
        connected: false,
        platform: process.platform,
      },
    ]);

    await expect(
      executeNodeHostCommand({
        command: "git log --oneline -5",
        workdir: "/tmp/work",
        env: {},
        security: "allowlist",
        ask: "off",
        requestedNode: "node-1",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      }),
    ).rejects.toThrow(
      "exec host=node requires a connected node (node-1 is currently disconnected)",
    );
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });

  it("returns a non-empty placeholder for silent node exec results", async () => {
    callGatewayToolMock.mockImplementationOnce(
      async (method: string, _options: unknown, params: MockNodeInvokeParams | undefined) => {
        if (method === "node.invoke" && params?.command === "system.run") {
          return {
            payload: {
              success: true,
              stdout: "",
              stderr: "",
              exitCode: 0,
              timedOut: false,
            },
          };
        }
        throw new Error(`unexpected node invoke command: ${String(params?.command)}`);
      },
    );

    const result = await executeNodeHostCommand({
      command: "mkdir /tmp/quiet",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.content).toEqual([{ type: "text", text: "(no output)" }]);
    const details = result.details;
    expect(details?.status).toBe("completed");
    if (details?.status !== "completed") {
      throw new Error(`expected completed details, got ${details?.status ?? "missing"}`);
    }
    expect(details.exitCode).toBe(0);
    expect(details.aggregated).toBe("");
    expect(details.cwd).toBe("/tmp/work");
  });

  it("forwards explicit timeouts to node system.run", async () => {
    await executeNodeHostCommand({
      command: "bun ./script.ts",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      timeoutSec: 12,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expectSystemRunInvoke({ invokeTimeoutMs: 17_000, runTimeoutMs: 12_000 });
  });

  it("forwards timeout zero to node system.run and keeps the invoke wait bounded", async () => {
    await executeNodeHostCommand({
      command: "bun ./script.ts",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      timeoutSec: 0,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expectSystemRunInvoke({ invokeTimeoutMs: 35_000, runTimeoutMs: 0 });
  });

  it("denies timed-out inline-eval requests instead of invoking the node", async () => {
    detectInterpreterInlineEvalArgvMock.mockReturnValue(INLINE_EVAL_HIT);
    resolveApprovalDecisionOrUndefinedMock.mockResolvedValue(null);
    createExecApprovalDecisionStateMock.mockReturnValue({
      baseDecision: { timedOut: true },
      approvedByAsk: true,
      deniedReason: null,
    });
    enforceStrictInlineEvalApprovalBoundaryMock.mockReturnValue({
      approvedByAsk: false,
      deniedReason: "approval-timeout",
    });
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "full",
      hostAsk: "off",
      askFallback: "full",
    });

    const result = await executeNodeHostCommand({
      command: "python3 -c 'print(1)'",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "off",
      strictInlineEval: true,
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.details?.status).toBe("approval-pending");
    await vi.waitFor(() => {
      expect(sendExecApprovalFollowupResultMock).toHaveBeenCalledWith(
        { approvalId: "approval-1" },
        "Exec denied (node=node-1 id=approval-1, approval-timeout): python3 -c 'print(1)'",
      );
    });
    expect(callGatewayToolMock).toHaveBeenCalledTimes(1);
  });

  it("denies timed-out mutable script approvals instead of invoking the node", async () => {
    resolveApprovalDecisionOrUndefinedMock.mockResolvedValue(null);
    createExecApprovalDecisionStateMock.mockReturnValue({
      baseDecision: { timedOut: true },
      approvedByAsk: true,
      deniedReason: null,
    });
    resolveExecHostApprovalContextMock.mockReturnValue({
      approvals: { allowlist: [], file: { version: 1, agents: {} } },
      hostSecurity: "full",
      hostAsk: "on-miss",
      askFallback: "full",
    });
    parsePreparedSystemRunPayloadMock.mockReturnValue({
      plan: {
        ...preparedPlan,
        argv: ["node", "/tmp/work/script.js"],
        commandText: "node /tmp/work/script.js",
        commandPreview: "node /tmp/work/script.js",
        mutableFileOperand: {
          argvIndex: 1,
          path: "/tmp/work/script.js",
          sha256: "abc123",
        },
      },
    });

    const result = await executeNodeHostCommand({
      command: "node /tmp/work/script.js",
      workdir: "/tmp/work",
      env: {},
      security: "full",
      ask: "on-miss",
      defaultTimeoutSec: 30,
      approvalRunningNoticeMs: 0,
      warnings: [],
      agentId: "requested-agent",
      sessionKey: "requested-session",
    });

    expect(result.details?.status).toBe("approval-pending");
    await vi.waitFor(() => {
      expect(sendExecApprovalFollowupResultMock).toHaveBeenCalledWith(
        { approvalId: "approval-1" },
        "Exec denied (node=node-1 id=approval-1, approval-timeout): node /tmp/work/script.js",
      );
    });
    const systemRunCalls = callGatewayToolMock.mock.calls.filter(
      ([method, , params]) =>
        method === "node.invoke" &&
        (params as MockNodeInvokeParams | undefined)?.command === "system.run",
    );
    expect(systemRunCalls).toHaveLength(0);
  });

  it("fails closed for old-node mutable script operands", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-node-mutable-revalidate-"));
    try {
      const scriptPath = path.join(tmp, "script.js");
      fs.writeFileSync(scriptPath, 'console.log("reviewed");\n');
      listNodesMock.mockResolvedValue([
        {
          nodeId: "node-1",
          commands: ["system.run"],
          platform: process.platform,
        },
      ]);
      resolveExecHostApprovalContextMock.mockReturnValue({
        approvals: { allowlist: [], file: { version: 1, agents: {} } },
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        askFallback: "deny",
      });
      evaluateShellAllowlistMock.mockReturnValue({
        allowlistMatches: [],
        analysisOk: true,
        allowlistSatisfied: false,
        segments: [{ resolution: null, argv: ["node", scriptPath] }],
        segmentAllowlistEntries: [],
      });
      const result = await executeNodeHostCommand({
        command: `node ${scriptPath}`,
        workdir: tmp,
        env: {},
        security: "allowlist",
        ask: "on-miss",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "requested-agent",
        sessionKey: "requested-session",
      });

      expect(result.details?.status).toBe("failed");
      expect(JSON.stringify(result.content)).toContain(
        "SYSTEM_RUN_DENIED: node exec approval requires system.run.prepare for interpreter/runtime script operands",
      );
      expect(createAndRegisterDefaultExecApprovalRequestMock).not.toHaveBeenCalled();
      const systemRunCalls = callGatewayToolMock.mock.calls.filter(
        ([method, , params]) =>
          method === "node.invoke" &&
          (params as MockNodeInvokeParams | undefined)?.command === "system.run",
      );
      expect(systemRunCalls).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
