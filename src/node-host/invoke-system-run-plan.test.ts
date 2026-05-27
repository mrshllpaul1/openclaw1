import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { formatExecCommand } from "../infra/system-run-command.js";
import {
  buildSystemRunApprovalPlan,
  hardenApprovedExecutionPaths,
  revalidateApprovedMutableFileOperand,
  resolveMutableFileOperandSnapshotSync,
  systemRunCanSkipStableScriptBindingFailure,
} from "./invoke-system-run-plan.js";

type PathTokenSetup = {
  expected: string;
};

type HardeningCase = {
  name: string;
  mode: "build-plan" | "harden";
  argv: string[];
  shellCommand?: string | null;
  withPathToken?: boolean;
  expectedArgv: (ctx: { pathToken: PathTokenSetup | null }) => string[];
  expectedArgvChanged?: boolean;
  expectedCmdText?: string;
  checkRawCommandMatchesArgv?: boolean;
  expectedCommandPreview?: string | null;
};

type ScriptOperandFixture = {
  command: string[];
  scriptPath: string;
  initialBody: string;
  expectedArgvIndex: number;
};

type RuntimeFixture = {
  name: string;
  argv: string[];
  scriptName: string;
  initialBody: string;
  expectedArgvIndex: number;
  binName?: string;
  binNames?: string[];
  skipOnWin32?: boolean;
};

type UnsafeRuntimeInvocationCase = {
  name: string;
  binName: string;
  tmpPrefix: string;
  command: string[];
  setup?: (tmp: string) => void;
};

function requirePathToken(pathToken: PathTokenSetup | null): PathTokenSetup {
  if (!pathToken) {
    throw new Error("Expected PATH token fixture");
  }
  return pathToken;
}

function sha256FileSync(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function canWritePathSync(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function canMutateNativeBinaryFixturePath(binaryPath: string): boolean {
  const realPath = fs.realpathSync(binaryPath);
  return [binaryPath, path.dirname(binaryPath), realPath, path.dirname(realPath)].some((entry) =>
    canWritePathSync(entry),
  );
}

function withTemporaryEnv<T>(updates: Record<string, string>, run: () => T): T {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    previous.set(key, process.env[key]);
    process.env[key] = updates[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function createScriptOperandFixture(tmp: string, fixture?: RuntimeFixture): ScriptOperandFixture {
  if (fixture) {
    return {
      command: fixture.argv,
      scriptPath: path.join(tmp, fixture.scriptName),
      initialBody: fixture.initialBody,
      expectedArgvIndex: fixture.expectedArgvIndex,
    };
  }
  if (process.platform === "win32") {
    return {
      command: [process.execPath, "./run.js"],
      scriptPath: path.join(tmp, "run.js"),
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 1,
    };
  }
  return {
    command: ["/bin/sh", "./run.sh"],
    scriptPath: path.join(tmp, "run.sh"),
    initialBody: "#!/bin/sh\necho SAFE\n",
    expectedArgvIndex: 1,
  };
}

let sharedFixtureRoot = "";
let sharedRuntimeBinDir = "";
let sharedFixtureId = 0;
const sharedRuntimeBins = new Set<string>();

beforeAll(() => {
  sharedFixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-run-plan-fixtures-"));
  sharedRuntimeBinDir = path.join(sharedFixtureRoot, "bin");
  fs.mkdirSync(sharedRuntimeBinDir, { recursive: true });
});

afterAll(() => {
  if (sharedFixtureRoot) {
    fs.rmSync(sharedFixtureRoot, { recursive: true, force: true });
  }
});

function createFixtureDir(prefix: string): string {
  const dir = path.join(sharedFixtureRoot, `${prefix}${sharedFixtureId++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFakeRuntimeBin(binDir: string, binName: string) {
  const runtimePath =
    process.platform === "win32" ? path.join(binDir, `${binName}.cmd`) : path.join(binDir, binName);
  const runtimeBody =
    process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
  fs.writeFileSync(runtimePath, runtimeBody, { mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(runtimePath, 0o755);
  }
}

function withFakeRuntimeBins<T>(params: {
  binNames: string[];
  tmpPrefix?: string;
  run: () => T;
}): T {
  void params.tmpPrefix;
  for (const binName of params.binNames) {
    if (sharedRuntimeBins.has(binName)) {
      continue;
    }
    writeFakeRuntimeBin(sharedRuntimeBinDir, binName);
    sharedRuntimeBins.add(binName);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${sharedRuntimeBinDir}${path.delimiter}${oldPath ?? ""}`;
  try {
    return params.run();
  } finally {
    if (oldPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = oldPath;
    }
  }
}

function uniqueRuntimeBinNames(
  cases: ReadonlyArray<Pick<RuntimeFixture, "binName" | "binNames">>,
): string[] {
  return [
    ...new Set(
      cases.flatMap(
        (runtimeCase) =>
          runtimeCase.binNames ??
          (runtimeCase.binName ? [runtimeCase.binName] : ["bunx", "pnpm", "npm", "npx", "tsx"]),
      ),
    ),
  ];
}

let cachedNativeBinaryFixturePath: string | undefined;

function resolveNativeBinaryFixturePath(): string {
  if (cachedNativeBinaryFixturePath) {
    return cachedNativeBinaryFixturePath;
  }
  for (const candidate of ["/bin/ls", "/usr/bin/ls", "/bin/echo", "/usr/bin/printf"]) {
    try {
      if (fs.statSync(candidate).isFile()) {
        cachedNativeBinaryFixturePath = candidate;
        return candidate;
      }
    } catch {
      continue;
    }
  }
  throw new Error("expected a native binary fixture path");
}

function expectShellPayloadApprovalDenied(params: {
  tmpPrefix: string;
  fileName: string;
  body: string;
}) {
  if (process.platform === "win32") {
    return;
  }
  const tmp = createFixtureDir(params.tmpPrefix);
  const scriptPath = path.join(tmp, params.fileName);
  fs.writeFileSync(scriptPath, params.body);
  fs.chmodSync(scriptPath, 0o755);
  const prepared = buildSystemRunApprovalPlan({
    command: ["/bin/sh", "-lc", scriptPath],
    rawCommand: scriptPath,
    cwd: tmp,
  });
  expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
}

function expectMutableFileOperandApprovalPlan(fixture: ScriptOperandFixture, cwd: string) {
  const prepared = buildSystemRunApprovalPlan({
    command: fixture.command,
    cwd,
  });
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) {
    throw new Error("unreachable");
  }
  expect(prepared.plan.mutableFileOperand).toEqual({
    argvIndex: fixture.expectedArgvIndex,
    path: fs.realpathSync(fixture.scriptPath),
    sha256: sha256FileSync(fixture.scriptPath),
  });
}

function writeScriptOperandFixture(fixture: ScriptOperandFixture) {
  fs.writeFileSync(fixture.scriptPath, fixture.initialBody);
  if (process.platform !== "win32") {
    fs.chmodSync(fixture.scriptPath, 0o755);
  }
}

function withScriptOperandPlanFixture<T>(
  params: {
    tmpPrefix: string;
    fixture?: RuntimeFixture;
    afterWrite?: (fixture: ScriptOperandFixture, tmp: string) => void;
  },
  run: (fixture: ScriptOperandFixture, tmp: string) => T,
) {
  const tmp = createFixtureDir(params.tmpPrefix);
  const fixture = createScriptOperandFixture(tmp, params.fixture);
  writeScriptOperandFixture(fixture);
  params.afterWrite?.(fixture, tmp);
  return run(fixture, tmp);
}

const DENIED_RUNTIME_APPROVAL = {
  ok: false,
  message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
} as const;

function runNamedCase(name: string, run: () => void) {
  try {
    run();
  } catch (error) {
    throw new Error(`case failed: ${name}`, { cause: error });
  }
}

function expectRuntimeApprovalDenied(command: string[], cwd: string) {
  const prepared = buildSystemRunApprovalPlan({ command, cwd });
  expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
}

function expectApprovalPlanWithoutMutableOperand(command: string[], cwd: string) {
  const prepared = buildSystemRunApprovalPlan({ command, cwd });
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) {
    throw new Error("unreachable");
  }
  expect(prepared.plan.mutableFileOperand).toBeUndefined();
}

const unsafeRuntimeInvocationCases: UnsafeRuntimeInvocationCase[] = [
  {
    name: "rejects bun package script names that do not bind a concrete file",
    binName: "bun",
    tmpPrefix: "openclaw-bun-package-script-",
    command: ["bun", "run", "dev"],
  },
  {
    name: "rejects deno eval invocations that do not bind a concrete file",
    binName: "deno",
    tmpPrefix: "openclaw-deno-eval-",
    command: ["deno", "eval", "console.log('SAFE')"],
  },
  {
    name: "rejects tsx eval invocations that do not bind a concrete file",
    binName: "tsx",
    tmpPrefix: "openclaw-tsx-eval-",
    command: ["tsx", "--eval", "console.log('SAFE')"],
  },
  {
    name: "rejects busybox applets that cannot be safely bound",
    binName: "busybox",
    tmpPrefix: "openclaw-busybox-awk-",
    command: ["busybox", "awk", 'BEGIN{system("id")}'],
  },
  {
    name: "rejects busybox applets even when cwd contains a file named after the applet",
    binName: "busybox",
    tmpPrefix: "openclaw-busybox-awk-file-bait-",
    command: ["busybox", "awk", 'BEGIN{system("id")}'],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "awk"), "bait\n");
    },
  },
  {
    name: "rejects toybox applets that cannot be safely bound",
    binName: "toybox",
    tmpPrefix: "openclaw-toybox-awk-",
    command: ["toybox", "awk", 'BEGIN{system("id")}'],
  },
  {
    name: "rejects node inline import operands that cannot be bound to one stable file",
    binName: "node",
    tmpPrefix: "openclaw-node-import-inline-",
    command: ["node", "--import=./preload.mjs", "./main.mjs"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "main.mjs"), 'console.log("SAFE")\n');
      fs.writeFileSync(path.join(tmp, "preload.mjs"), 'console.log("SAFE")\n');
    },
  },
  {
    name: "rejects ruby require preloads that approval cannot bind completely",
    binName: "ruby",
    tmpPrefix: "openclaw-ruby-require-",
    command: ["ruby", "-r", "attacker", "./safe.rb"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "safe.rb"), 'puts "SAFE"\n');
    },
  },
  {
    name: "rejects perl module preloads that approval cannot bind completely",
    binName: "perl",
    tmpPrefix: "openclaw-perl-module-preload-",
    command: ["perl", "-MPreload", "./safe.pl"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "safe.pl"), 'print "SAFE\\n";\n');
    },
  },
  {
    name: "rejects perl load-path flags that can redirect module resolution after approval",
    binName: "perl",
    tmpPrefix: "openclaw-perl-load-path-",
    command: ["perl", "-Ilib", "./safe.pl"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "safe.pl"), 'print "SAFE\\n";\n');
    },
  },
  {
    name: "rejects shell payloads that hide mutable interpreter scripts",
    binName: "node",
    tmpPrefix: "openclaw-inline-shell-node-",
    command: ["sh", "-lc", "node ./run.js"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "run.js"), 'console.log("SAFE")\n');
    },
  },
  {
    name: "rejects pnpm dlx invocations with unrecognized flags that cannot be safely bound",
    binName: "pnpm",
    tmpPrefix: "openclaw-pnpm-dlx-unknown-flag-",
    command: ["pnpm", "dlx", "--future-flag", "tsx", "./run.ts"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("SAFE")\n');
    },
  },
  {
    name: "rejects pnpm dlx invocations with unrecognized global flags that take a value before dlx",
    binName: "pnpm",
    tmpPrefix: "openclaw-pnpm-dlx-unknown-prefix-value-",
    command: ["pnpm", "--future-flag", "value", "dlx", "tsx", "./run.ts"],
    setup: (tmp) => {
      fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("SAFE")\n');
    },
  },
];

describe("hardenApprovedExecutionPaths", () => {
  const cases: HardeningCase[] = [
    {
      name: "preserves shell-wrapper argv during approval hardening",
      mode: "build-plan",
      argv: ["env", "sh", "-c", "echo SAFE"],
      expectedArgv: () => ["env", "sh", "-c", "echo SAFE"],
      expectedCmdText: 'env sh -c "echo SAFE"',
      expectedCommandPreview: "echo SAFE",
    },
    {
      name: "preserves dispatch-wrapper argv during approval hardening",
      mode: "harden",
      argv: ["env", "tr", "a", "b"],
      shellCommand: null,
      expectedArgv: () => ["env", "tr", "a", "b"],
      expectedArgvChanged: false,
    },
    {
      name: "pins direct PATH-token executable during approval hardening",
      mode: "harden",
      argv: ["poccmd", "SAFE"],
      shellCommand: null,
      withPathToken: true,
      expectedArgv: ({ pathToken }) => [requirePathToken(pathToken).expected, "SAFE"],
      expectedArgvChanged: true,
    },
    {
      name: "preserves env-wrapper PATH-token argv during approval hardening",
      mode: "harden",
      argv: ["env", "poccmd", "SAFE"],
      shellCommand: null,
      withPathToken: true,
      expectedArgv: () => ["env", "poccmd", "SAFE"],
      expectedArgvChanged: false,
    },
    {
      name: "rawCommand matches hardened argv after executable path pinning",
      mode: "build-plan",
      argv: ["poccmd", "hello"],
      withPathToken: true,
      expectedArgv: ({ pathToken }) => [requirePathToken(pathToken).expected, "hello"],
      checkRawCommandMatchesArgv: true,
      expectedCommandPreview: null,
    },
    {
      name: "stores full approval text and preview for path-qualified env wrappers",
      mode: "build-plan",
      argv: ["./env", "sh", "-c", "echo SAFE"],
      expectedArgv: () => ["./env", "sh", "-c", "echo SAFE"],
      expectedCmdText: './env sh -c "echo SAFE"',
      checkRawCommandMatchesArgv: true,
      expectedCommandPreview: "echo SAFE",
    },
  ];

  it.runIf(process.platform !== "win32")("handles approval hardening cases", () => {
    for (const testCase of cases) {
      runNamedCase(testCase.name, () => {
        const tmp = createFixtureDir("openclaw-approval-hardening-");
        const oldPath = process.env.PATH;
        let pathToken: PathTokenSetup | null = null;
        if (testCase.withPathToken) {
          const binDir = path.join(tmp, "bin");
          fs.mkdirSync(binDir, { recursive: true });
          const link = path.join(binDir, "poccmd");
          fs.symlinkSync("/bin/echo", link);
          pathToken = { expected: fs.realpathSync(link) };
          process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
        }
        try {
          if (testCase.mode === "build-plan") {
            const prepared = buildSystemRunApprovalPlan({
              command: testCase.argv,
              cwd: tmp,
            });
            expect(prepared.ok).toBe(true);
            if (!prepared.ok) {
              throw new Error("unreachable");
            }
            expect(prepared.plan.argv).toEqual(testCase.expectedArgv({ pathToken }));
            if (testCase.expectedCmdText) {
              expect(prepared.plan.commandText).toBe(testCase.expectedCmdText);
            }
            if (testCase.checkRawCommandMatchesArgv) {
              expect(prepared.plan.commandText).toBe(formatExecCommand(prepared.plan.argv));
            }
            if ("expectedCommandPreview" in testCase) {
              expect(prepared.plan.commandPreview ?? null).toBe(testCase.expectedCommandPreview);
            }
            return;
          }

          const hardened = hardenApprovedExecutionPaths({
            approvedByAsk: true,
            argv: testCase.argv,
            shellCommand: testCase.shellCommand ?? null,
            cwd: tmp,
          });
          expect(hardened.ok).toBe(true);
          if (!hardened.ok) {
            throw new Error("unreachable");
          }
          expect(hardened.argv).toEqual(testCase.expectedArgv({ pathToken }));
          if (typeof testCase.expectedArgvChanged === "boolean") {
            expect(hardened.argvChanged).toBe(testCase.expectedArgvChanged);
          }
        } finally {
          if (testCase.withPathToken) {
            if (oldPath === undefined) {
              delete process.env.PATH;
            } else {
              process.env.PATH = oldPath;
            }
          }
        }
      });
    }
  });

  const mutableOperandCases: RuntimeFixture[] = [
    {
      name: "python flagged file",
      binName: "python3",
      argv: ["python3", "-B", "./run.py"],
      scriptName: "run.py",
      initialBody: 'print("SAFE")\n',
      expectedArgvIndex: 2,
    },
    {
      name: "lua direct file",
      binName: "lua",
      argv: ["lua", "./run.lua"],
      scriptName: "run.lua",
      initialBody: 'print("SAFE")\n',
      expectedArgvIndex: 1,
    },
    {
      name: "versioned node alias file",
      binName: "node20",
      argv: ["node20", "./run.js"],
      scriptName: "run.js",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 1,
    },
    {
      name: "tsx direct file",
      binName: "tsx",
      argv: ["tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 1,
    },
    {
      name: "bun run file",
      binName: "bun",
      argv: ["bun", "run", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 2,
    },
    {
      name: "deno run file with flags",
      binName: "deno",
      argv: ["deno", "run", "-A", "--allow-read", "--", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 5,
    },
    {
      name: "pnpm exec tsx file",
      argv: ["pnpm", "exec", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 3,
    },
    {
      name: "pnpm dlx tsx file",
      argv: ["pnpm", "dlx", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 3,
    },
    {
      name: "pnpm reporter dlx package tsx file",
      argv: ["pnpm", "--reporter", "silent", "dlx", "--package", "tsx", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 7,
    },
    {
      name: "pnpm reporter exec tsx file",
      argv: ["pnpm", "--reporter", "silent", "exec", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 5,
    },
    {
      name: "pnpm js shim exec tsx file",
      argv: ["./pnpm.js", "exec", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 3,
      skipOnWin32: true,
    },
    {
      name: "pnpm exec double-dash tsx file",
      argv: ["pnpm", "exec", "--", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 4,
    },
    {
      name: "pnpm node file",
      argv: ["pnpm", "node", "./run.js"],
      scriptName: "run.js",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 2,
      binNames: ["pnpm", "node"],
    },
    {
      name: "bunx tsx file",
      argv: ["bunx", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 2,
    },
    {
      name: "npm exec tsx file",
      argv: ["npm", "exec", "--", "tsx", "./run.ts"],
      scriptName: "run.ts",
      initialBody: 'console.log("SAFE");\n',
      expectedArgvIndex: 4,
    },
  ];

  it("captures mutable runtime operands in approval plans", () => {
    const tmp = createFixtureDir("openclaw-approval-script-plan-");
    withFakeRuntimeBins({
      binNames: uniqueRuntimeBinNames(mutableOperandCases),
      run: () => {
        for (const runtimeCase of mutableOperandCases) {
          runNamedCase(runtimeCase.name, () => {
            if (runtimeCase.skipOnWin32 && process.platform === "win32") {
              return;
            }
            const fixture = createScriptOperandFixture(tmp, runtimeCase);
            writeScriptOperandFixture(fixture);
            const executablePath = fixture.command[0];
            if (executablePath?.endsWith("pnpm.js")) {
              const shimPath = path.join(tmp, "pnpm.js");
              fs.writeFileSync(shimPath, "#!/usr/bin/env node\nconsole.log('shim')\n");
              fs.chmodSync(shimPath, 0o755);
            }
            expectMutableFileOperandApprovalPlan(fixture, tmp);
          });
        }
      },
    });
  });

  it("captures mutable shell script operands in approval plans", () => {
    withScriptOperandPlanFixture(
      {
        tmpPrefix: "openclaw-approval-script-plan-",
      },
      (fixture, tmp) => {
        expectMutableFileOperandApprovalPlan(fixture, tmp);
      },
    );
  });

  it("allows read-only interpreter info approval plans without script bindings", () => {
    const tmp = createFixtureDir("openclaw-read-only-info-plan-");
    const prepared = buildSystemRunApprovalPlan({
      command: ["node", "--version"],
      cwd: tmp,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      throw new Error("unreachable");
    }
    expect(prepared.plan.mutableFileOperand).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")(
    "allows startup-free shell-wrapped read-only interpreter info approval plans only through trusted wrappers",
    () => {
      const tmp = createFixtureDir("openclaw-shell-read-only-info-plan-");
      withTemporaryEnv(
        { PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin` },
        () => {
          const trusted = buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", "node --version"],
            rawCommand: '/bin/sh -c "node --version"',
            cwd: tmp,
          });
          expect(trusted.ok).toBe(true);
          if (!trusted.ok) {
            throw new Error("unreachable");
          }
          expect(trusted.plan.mutableFileOperand).toBeUndefined();

          const mutableBusybox = path.join(tmp, "busybox");
          fs.writeFileSync(mutableBusybox, "#!/bin/sh\necho mutable\n");
          fs.chmodSync(mutableBusybox, 0o755);
          expect(
            buildSystemRunApprovalPlan({
              command: ["./busybox", "sh", "-c", "node --version"],
              rawCommand: './busybox sh -c "node --version"',
              cwd: tmp,
            }),
          ).toEqual(DENIED_RUNTIME_APPROVAL);
        },
      );

      expect(
        buildSystemRunApprovalPlan({
          command: ["env", "-S", `PATH=${tmp} /bin/sh -c "node --version"`],
          cwd: tmp,
        }),
      ).toEqual(DENIED_RUNTIME_APPROVAL);

      const shadowShell = path.join(tmp, "sh");
      fs.writeFileSync(shadowShell, "#!/bin/sh\necho shadow\n");
      fs.chmodSync(shadowShell, 0o755);
      expect(
        buildSystemRunApprovalPlan({
          command: ["./sh", "-lc", "node --version"],
          cwd: tmp,
        }),
      ).toEqual(DENIED_RUNTIME_APPROVAL);

      expect(
        buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-lc", "node --version"],
          rawCommand: '/bin/sh -lc "node --version"',
          cwd: tmp,
        }),
      ).toEqual(DENIED_RUNTIME_APPROVAL);

      if (fs.existsSync("/bin/zsh")) {
        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/zsh", "-c", "node --version"],
            rawCommand: '/bin/zsh -c "node --version"',
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);

        withTemporaryEnv(
          { PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin` },
          () => {
            const startupSuppressed = buildSystemRunApprovalPlan({
              command: ["/bin/zsh", "-f", "-c", "node --version"],
              rawCommand: '/bin/zsh -f -c "node --version"',
              cwd: tmp,
            });
            expect(startupSuppressed.ok).toBe(true);
            if (!startupSuppressed.ok) {
              throw new Error("unreachable");
            }
            expect(startupSuppressed.plan.mutableFileOperand).toBeUndefined();
          },
        );

        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/zsh", "-f", "-o", "rcs", "-c", "node --version"],
            rawCommand: '/bin/zsh -f -o rcs -c "node --version"',
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);
      }
    },
  );

  it("denies shell-wrapped read-only skips with startup env hooks", () => {
    const tmp = createFixtureDir("openclaw-shell-read-only-startup-env-");
    const trustedPathEnv = `${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`;

    for (const [key, value] of [
      ["BASH_ENV", "/tmp/hook.sh"],
      ["ENV", "/tmp/hook.sh"],
      ["ZDOTDIR", "/tmp"],
    ]) {
      expect(
        systemRunCanSkipStableScriptBindingFailure({
          argv: ["/bin/bash", "-c", "node --version"],
          cwd: tmp,
          env: { PATH: trustedPathEnv, [key]: value },
          shellPayload: "node --version",
        }),
      ).toBe(false);
    }
  });

  it.runIf(process.platform !== "win32")(
    "denies shell-wrapped read-only interpreter info through mutable PATH symlinks",
    () => {
      const tmp = createFixtureDir("openclaw-shell-read-only-info-symlink-");
      const binDir = path.join(tmp, "bin");
      fs.mkdirSync(binDir);
      fs.symlinkSync(process.execPath, path.join(binDir, "node"));
      const outsideBinDir = createFixtureDir("openclaw-shell-read-only-info-outside-symlink-");
      fs.symlinkSync(process.execPath, path.join(outsideBinDir, "node"));

      for (const pathPrefix of [binDir, outsideBinDir]) {
        withTemporaryEnv(
          { PATH: `${pathPrefix}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}` },
          () => {
            expect(
              systemRunCanSkipStableScriptBindingFailure({
                argv: ["node", "--version"],
                cwd: tmp,
                shellPayload: null,
              }),
            ).toBe(false);

            expect(
              buildSystemRunApprovalPlan({
                command: ["/bin/sh", "-c", "node --version"],
                rawCommand: '/bin/sh -c "node --version"',
                cwd: tmp,
              }),
            ).toEqual(DENIED_RUNTIME_APPROVAL);
          },
        );
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies multi-segment shell approval plans with nested mutable script payloads",
    () => {
      const tmp = createFixtureDir("openclaw-shell-nested-mutable-script-plan-");
      const runScript = path.join(tmp, "run.sh");
      fs.writeFileSync(runScript, "#!/bin/sh\necho nested\n");
      fs.chmodSync(runScript, 0o755);
      const dashScript = path.join(tmp, "-run.sh");
      fs.writeFileSync(dashScript, "#!/bin/sh\necho dash\n");
      fs.chmodSync(dashScript, 0o755);
      fs.writeFileSync(path.join(tmp, "hook.js"), 'console.log("hook");\n');
      fs.writeFileSync(path.join(tmp, "safe.js"), 'console.log("safe");\n');

      for (const shellPayload of [
        "echo ok; bash -c ./run.sh",
        "echo ok; eval ./run.sh",
        "echo ok; source ./run.sh",
        "cmd=./run.sh; $cmd",
        "if true; then ./run.sh; fi",
        "while true; do ./run.sh; break; done",
        'for script in ./run.sh; do "$script"; done',
        "{ node run.js; }",
        "function run_it { node run.js; }; run_it",
        "! node run.js",
        "cat ./run.sh | sh",
        "cat ./run.sh | nice sh",
        "cat ./run.sh | timeout 10 sh",
        "cat ./run.sh | pnpm exec sh",
        "cat -- -run.sh | sh",
        "cat ./run.sh | xargs -I{} sh -c {}",
        "printf ./hook.js | xargs -I{} node --require {} safe.js",
        "printf ./run.sh | xargs sh",
        "xargs -a ./run.sh sh -c",
        "xargs --arg-file=./run.sh sh -c",
        "xargs --arg-file ./run.sh sh -c",
        "trap 'cat ./run.sh | sh' EXIT; echo ok",
        "trap 'printf ./run.sh | xargs sh' EXIT; echo ok",
        "trap 'hash -p ./run.sh run; run' EXIT; echo ok",
        "trap 'cd .; ./run.sh' EXIT; echo ok",
      ]) {
        runNamedCase(shellPayload, () => {
          expect(
            buildSystemRunApprovalPlan({
              command: ["/bin/sh", "-c", shellPayload],
              rawCommand: `/bin/sh -c ${JSON.stringify(shellPayload)}`,
              cwd: tmp,
            }),
          ).toEqual(DENIED_RUNTIME_APPROVAL);
        });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies shell approval plans that mutate PATH before bare command lookup",
    () => {
      const tmp = createFixtureDir("openclaw-shell-path-mutation-plan-");
      const binDir = path.join(tmp, "bin");
      fs.mkdirSync(binDir);
      const tool = path.join(binDir, "tool");
      fs.writeFileSync(tool, "#!/bin/sh\necho mutable\n");
      fs.chmodSync(tool, 0o755);

      for (const shellPayload of [
        "PATH=./bin; tool --help",
        "PATH+=:./bin; tool --help",
        "export PATH=./bin; tool --help",
        "builtin export PATH=./bin; tool --help",
        'eval "PATH=./bin"; tool --help',
        "PATH=./bin tool --help",
        "PATH+=:./bin tool --help",
        "PATH=./bin /usr/bin/nice tool --help",
      ]) {
        runNamedCase(shellPayload, () => {
          expect(
            buildSystemRunApprovalPlan({
              command: ["/bin/sh", "-c", shellPayload],
              rawCommand: `/bin/sh -c ${JSON.stringify(shellPayload)}`,
              cwd: tmp,
            }),
          ).toEqual(DENIED_RUNTIME_APPROVAL);
        });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "allows harmless multi-segment shell approval plans without script bindings",
    () => {
      const tmp = createFixtureDir("openclaw-shell-harmless-chain-plan-");
      withTemporaryEnv({ PATH: "/usr/bin:/bin" }, () => {
        for (const shellPayload of [
          "echo ok && echo done",
          "cd /tmp && echo ok",
          "env PATH+=:. echo ok",
        ]) {
          const prepared = buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", shellPayload],
            rawCommand: `/bin/sh -c ${JSON.stringify(shellPayload)}`,
            cwd: tmp,
          });
          expect(prepared.ok).toBe(true);
          if (!prepared.ok) {
            throw new Error("unreachable");
          }
          expect(prepared.plan.mutableFileOperand).toBeUndefined();
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies shell approval plans that cd before relative executables",
    () => {
      const tmp = createFixtureDir("openclaw-shell-cd-relative-script-plan-");
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
      fs.chmodSync(path.join(otherDir, "run.sh"), 0o755);

      for (const shellPayload of [
        "cd other && ./run.sh",
        "builtin cd other && ./run.sh",
        "FOO=bar cd other && ./run.sh",
        'eval "cd other" && ./run.sh',
        "cd other && env ./run.sh",
        "cd other && sh -c ./run.sh",
        "cd other && source run.sh",
        "cd other && . run.sh",
      ]) {
        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", shellPayload],
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies shell approval plans that defer relative script execution",
    () => {
      const tmp = createFixtureDir("openclaw-shell-deferred-script-plan-");
      const scriptsDir = path.join(tmp, "scripts");
      fs.mkdirSync(scriptsDir);
      const runScript = path.join(scriptsDir, "run");
      fs.writeFileSync(runScript, "#!/bin/sh\necho deferred\n");
      fs.chmodSync(runScript, 0o755);

      for (const shellPayload of [
        "trap './scripts/run' EXIT; echo ok",
        "trap ./scripts/run EXIT; echo ok",
        "hash -p ./scripts/run run; run",
        "builtin hash -p ./scripts/run run; run",
      ]) {
        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", shellPayload],
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies shell approval plans that cd before bare command lookup",
    () => {
      const tmp = createFixtureDir("openclaw-shell-cd-bare-path-plan-");
      const otherDir = path.join(tmp, "other");
      fs.mkdirSync(otherDir);
      const runScript = path.join(otherDir, "run");
      fs.writeFileSync(runScript, "#!/bin/sh\necho other\n");
      fs.chmodSync(runScript, 0o755);

      withTemporaryEnv({ PATH: `.${path.delimiter}${process.env.PATH ?? ""}` }, () => {
        for (const shellPayload of [
          "cd other && run",
          "builtin cd other && run",
          "FOO=bar cd other && run",
          'eval "cd other" && run',
        ]) {
          runNamedCase(shellPayload, () => {
            expect(
              buildSystemRunApprovalPlan({
                command: ["/bin/sh", "-c", shellPayload],
                cwd: tmp,
              }),
            ).toEqual(DENIED_RUNTIME_APPROVAL);
          });
        }
      });

      withTemporaryEnv({ PATH: "/usr/bin:/bin" }, () => {
        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", "cd other; env PATH=.:/usr/bin /bin/sh -c run"],
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies shell payload approval plans with unquoted comments or line breaks",
    () => {
      const tmp = createFixtureDir("openclaw-shell-unsafe-payload-plan-");

      for (const shellPayload of ["echo ok # comment", "echo ok\necho again"]) {
        expect(
          buildSystemRunApprovalPlan({
            command: ["/bin/sh", "-c", shellPayload],
            cwd: tmp,
          }),
        ).toEqual(DENIED_RUNTIME_APPROVAL);
      }
    },
  );

  it("handles shell payloads that invoke absolute-path native binaries", () => {
    if (process.platform === "win32") {
      return;
    }
    const binaryPath = resolveNativeBinaryFixturePath();
    const prepared = buildSystemRunApprovalPlan({
      command: ["/bin/sh", "-lc", binaryPath],
      rawCommand: binaryPath,
      cwd: process.cwd(),
    });
    if (canMutateNativeBinaryFixturePath(binaryPath)) {
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
      return;
    }
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      throw new Error("unreachable");
    }
    expect(prepared.plan.mutableFileOperand).toBeUndefined();
  });

  it("keeps fail-closed behavior for relative native-binary shell payloads", () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-relative-binary-binding-");
    const binaryPath = resolveNativeBinaryFixturePath();
    const relativeBinaryPath = path.join(tmp, "tool");
    fs.copyFileSync(binaryPath, relativeBinaryPath);
    fs.chmodSync(relativeBinaryPath, 0o755);
    const prepared = buildSystemRunApprovalPlan({
      command: ["/bin/sh", "-lc", "./tool"],
      rawCommand: "./tool",
      cwd: tmp,
    });
    expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
  });

  it("keeps fail-closed behavior for writable absolute native-binary shell payloads", () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-absolute-binary-binding-");
    const binaryPath = resolveNativeBinaryFixturePath();
    const copiedBinaryPath = path.join(tmp, "tool");
    fs.copyFileSync(binaryPath, copiedBinaryPath);
    fs.chmodSync(copiedBinaryPath, 0o755);
    const prepared = buildSystemRunApprovalPlan({
      command: ["/bin/sh", "-lc", copiedBinaryPath],
      rawCommand: copiedBinaryPath,
      cwd: tmp,
    });
    expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
  });

  it("keeps fail-closed behavior for owner-controlled read-only absolute binaries", () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-owned-readonly-binding-");
    const binaryPath = path.join(tmp, "tool");
    try {
      fs.copyFileSync(resolveNativeBinaryFixturePath(), binaryPath);
      fs.chmodSync(binaryPath, 0o555);
      fs.chmodSync(tmp, 0o555);
      const prepared = buildSystemRunApprovalPlan({
        command: ["/bin/sh", "-lc", binaryPath],
        rawCommand: binaryPath,
        cwd: tmp,
      });
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      fs.chmodSync(tmp, 0o755);
    }
  });

  it("keeps fail-closed behavior for symlinked binaries with writable targets", () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-symlink-binary-binding-");
    const stableDir = path.join(tmp, "stable");
    const mutableDir = path.join(tmp, "mutable");
    try {
      const binaryPath = resolveNativeBinaryFixturePath();
      fs.mkdirSync(stableDir);
      fs.mkdirSync(mutableDir);
      const targetBinaryPath = path.join(mutableDir, "tool");
      const symlinkPath = path.join(stableDir, "tool");
      fs.copyFileSync(binaryPath, targetBinaryPath);
      fs.chmodSync(targetBinaryPath, 0o755);
      fs.symlinkSync(targetBinaryPath, symlinkPath);
      fs.chmodSync(stableDir, 0o555);
      const prepared = buildSystemRunApprovalPlan({
        command: ["/bin/sh", "-lc", symlinkPath],
        rawCommand: symlinkPath,
        cwd: tmp,
      });
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      fs.chmodSync(stableDir, 0o755);
    }
  });

  it("keeps fail-closed behavior for mutable or ambiguous shell payload files", () => {
    for (const testCase of [
      {
        tmpPrefix: "openclaw-shell-script-binding-",
        fileName: "run.sh",
        body: "#!/bin/sh\necho SAFE\n",
      },
      {
        tmpPrefix: "openclaw-shell-empty-binding-",
        fileName: "empty",
        body: "",
      },
      {
        tmpPrefix: "openclaw-shell-mz-text-binding-",
        fileName: "mz-script",
        body: "MZ not really a PE file\n",
      },
      {
        tmpPrefix: "openclaw-shell-nul-header-binding-",
        fileName: "nul-script",
        body: "SAFE\u0000maybe-binary\n",
      },
    ]) {
      expectShellPayloadApprovalDenied(testCase);
    }

    const tmp = createFixtureDir("openclaw-shell-carrier-script-binding-");
    const scriptPath = path.join(tmp, "run.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\necho SAFE\n");
    fs.chmodSync(scriptPath, 0o755);

    for (const payload of ["echo ok; command ./run.sh", "echo ok; env ./run.sh"]) {
      expect(
        buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-c", payload],
          rawCommand: payload,
          cwd: tmp,
        }),
      ).toEqual(DENIED_RUNTIME_APPROVAL);
    }
  });

  it("keeps fail-closed behavior when the shell payload probe stops seeing a file", () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-race-binding-");
    const scriptPath = path.join(tmp, "run.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\necho SAFE\n");
    fs.chmodSync(scriptPath, 0o755);
    const realStatSync = fs.statSync;
    let targetStatCalls = 0;
    const statSyncSpy = vi.spyOn(fs, "statSync").mockImplementation((pathLike, options) => {
      const targetPath = typeof pathLike === "string" ? pathLike : pathLike.toString();
      if (targetPath === scriptPath) {
        targetStatCalls += 1;
        if (targetStatCalls === 2) {
          return realStatSync(tmp, options);
        }
      }
      return realStatSync(pathLike, options);
    });
    try {
      const prepared = buildSystemRunApprovalPlan({
        command: ["/bin/sh", "-lc", scriptPath],
        rawCommand: scriptPath,
        cwd: tmp,
      });
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      statSyncSpy.mockRestore();
    }
  });

  it("rejects unsafe runtime invocation forms", () => {
    withFakeRuntimeBins({
      binNames: [...new Set(unsafeRuntimeInvocationCases.map((testCase) => testCase.binName))],
      run: () => {
        for (const testCase of unsafeRuntimeInvocationCases) {
          runNamedCase(testCase.name, () => {
            const tmp = createFixtureDir(testCase.tmpPrefix);
            testCase.setup?.(tmp);
            expectRuntimeApprovalDenied(testCase.command, tmp);
          });
        }
      },
    });
  });

  it("denies pnpm approval plans when pnpm changes cwd", () => {
    withFakeRuntimeBins({
      binNames: ["pnpm", "tsx"],
      run: () => {
        const tmp = createFixtureDir("openclaw-pnpm-exec-cwd-plan-");
        const subDir = path.join(tmp, "sub");
        const appDir = path.join(tmp, "app");
        fs.mkdirSync(subDir);
        fs.mkdirSync(appDir);
        fs.writeFileSync(path.join(tmp, "pnpm-workspace.yaml"), 'packages: ["app"]\n');
        fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"root","version":"1.0.0"}\n');
        fs.writeFileSync(path.join(appDir, "package.json"), '{"name":"app","version":"1.0.0"}\n');
        fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("root");\n');
        fs.writeFileSync(path.join(subDir, "run.ts"), 'console.log("sub");\n');
        fs.writeFileSync(path.join(appDir, "run.ts"), 'console.log("app");\n');

        for (const command of [
          ["pnpm", "-C", "sub", "exec", "tsx", "run.ts"],
          ["pnpm", "-Csub", "exec", "tsx", "run.ts"],
          ["pnpm", "--dir", "sub", "exec", "tsx", "run.ts"],
          ["pnpm", "--dir=sub", "exec", "tsx", "run.ts"],
          ["pnpm", "-F", "app", "exec", "tsx", "run.ts"],
          ["pnpm", "-Fapp", "exec", "tsx", "run.ts"],
          ["pnpm", "--filter", "app", "exec", "tsx", "run.ts"],
          ["env", "pnpm", "-C", "sub", "exec", "tsx", "run.ts"],
          ["pnpm", "-w", "exec", "tsx", "run.ts"],
          ["pnpm", "--workspace-root", "exec", "tsx", "run.ts"],
          ["pnpm", "-r", "exec", "tsx", "run.ts"],
          ["pnpm", "--recursive", "exec", "tsx", "run.ts"],
          ["pnpm", "-C", "sub", "dlx", "tsx", "run.ts"],
          ["pnpm", "-Csub", "dlx", "tsx", "run.ts"],
          ["pnpm", "--dir", "sub", "dlx", "tsx", "run.ts"],
          ["pnpm", "--dir=sub", "dlx", "tsx", "run.ts"],
        ]) {
          const cwd = command.includes("-w") || command.includes("--workspace-root") ? appDir : tmp;
          expect(buildSystemRunApprovalPlan({ command, cwd })).toEqual(DENIED_RUNTIME_APPROVAL);
        }
      },
    });
  });

  it("denies pnpm node approval plans when pnpm changes cwd", () => {
    withFakeRuntimeBins({
      binNames: ["pnpm", "node"],
      run: () => {
        const tmp = createFixtureDir("openclaw-pnpm-node-cwd-plan-");
        const subDir = path.join(tmp, "sub");
        fs.mkdirSync(subDir);
        fs.writeFileSync(path.join(tmp, "run.js"), 'console.log("root");\n');
        fs.writeFileSync(path.join(subDir, "run.js"), 'console.log("sub");\n');

        for (const command of [
          ["pnpm", "-C", "sub", "node", "run.js"],
          ["pnpm", "-Csub", "node", "run.js"],
          ["pnpm", "--dir", "sub", "node", "run.js"],
          ["pnpm", "--dir=sub", "node", "run.js"],
        ]) {
          expect(buildSystemRunApprovalPlan({ command, cwd: tmp })).toEqual(
            DENIED_RUNTIME_APPROVAL,
          );
        }
      },
    });
  });

  it("detects rewritten script operands for pnpm dlx approval plans", () => {
    withFakeRuntimeBins({
      binNames: ["pnpm", "tsx"],
      run: () => {
        withScriptOperandPlanFixture(
          {
            tmpPrefix: "openclaw-pnpm-dlx-approval-",
            fixture: {
              name: "pnpm dlx rewritten script",
              argv: ["pnpm", "dlx", "tsx", "./run.ts"],
              scriptName: "run.ts",
              initialBody: 'console.log("SAFE");\n',
              expectedArgvIndex: 3,
            },
          },
          (fixture, tmp) => {
            const prepared = buildSystemRunApprovalPlan({
              command: fixture.command,
              cwd: tmp,
            });
            expect(prepared.ok).toBe(true);
            if (!prepared.ok) {
              throw new Error("unreachable");
            }
            const mutableFileOperand = prepared.plan.mutableFileOperand;
            if (mutableFileOperand == null) {
              throw new Error("expected mutable file operand snapshot");
            }
            fs.writeFileSync(fixture.scriptPath, 'console.log("PWNED");\n');
            expect(
              revalidateApprovedMutableFileOperand({
                snapshot: mutableFileOperand,
                argv: prepared.plan.argv,
                cwd: prepared.plan.cwd ?? tmp,
              }),
            ).toBe(false);
          },
        );
      },
    });
  });

  it("denies opaque package-manager exec approval plans", () => {
    withFakeRuntimeBins({
      binNames: ["npm", "npx", "pnpm", "tsx"],
      run: () => {
        const tmp = createFixtureDir("openclaw-package-manager-opaque-exec-");
        fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("SAFE");\n');
        for (const command of [
          ["pnpm", "-c", "exec", "tsx ./run.ts"],
          ["pnpm", "--shell-mode", "exec", "tsx ./run.ts"],
          ["pnpm", "exec", "--shell-mode", "tsx ./run.ts"],
          ["pnpm", "exec", "-c", "tsx ./run.ts"],
          ["pnpm", "dlx", "--shell-mode", "tsx ./run.ts"],
          ["pnpm", "dlx", "-c", "tsx ./run.ts"],
          ["npm", "exec", "-c", "tsx ./run.ts"],
          ["npm", "exec", "--call", "tsx ./run.ts"],
          ["npx", "-c", "tsx ./run.ts"],
          ["npx", "--call", "tsx ./run.ts"],
          ["npm", "--workspace", "app", "exec", "tsx", "run.ts"],
          ["npm", "-w", "app", "exec", "tsx", "run.ts"],
          ["npm", "--registry=https://registry.npmjs.org", "exec", "--", "tsx", "run.ts"],
          ["npm", "--registry", "https://registry.npmjs.org", "exec", "--", "tsx", "run.ts"],
        ]) {
          expect(buildSystemRunApprovalPlan({ command, cwd: tmp })).toEqual(
            DENIED_RUNTIME_APPROVAL,
          );
          expect(
            resolveMutableFileOperandSnapshotSync({
              argv: command,
              cwd: tmp,
              shellCommand: null,
            }),
          ).toEqual(DENIED_RUNTIME_APPROVAL);
        }
      },
    });
  });

  it("allows pnpm dlx package binaries that do not bind mutable local files", () => {
    withFakeRuntimeBins({
      binNames: ["pnpm", "eslint"],
      run: () => {
        const cases = [
          {
            prefix: "openclaw-pnpm-dlx-package-bin-",
            command: ["pnpm", "dlx", "cowsay", "hello"],
          },
          {
            prefix: "openclaw-pnpm-dlx-package-runtime-token-",
            command: ["pnpm", "dlx", "cowsay", "node"],
          },
          {
            prefix: "openclaw-pnpm-dlx-package-runtime-token-multi-",
            command: ["pnpm", "dlx", "cowsay", "node", "hello"],
          },
          {
            prefix: "openclaw-pnpm-dlx-package-file-",
            command: ["pnpm", "dlx", "eslint", "src/index.ts"],
            setup: (tmp: string) => {
              fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
              fs.writeFileSync(path.join(tmp, "src", "index.ts"), 'console.log("SAFE");\n');
            },
          },
          {
            prefix: "openclaw-pnpm-dlx-package-data-tail-",
            command: ["pnpm", "dlx", "cowsay", "tsx", "./run.ts"],
            setup: (tmp: string) => {
              fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("SAFE");\n');
            },
          },
        ];
        for (const testCase of cases) {
          const tmp = createFixtureDir(testCase.prefix);
          testCase.setup?.(tmp);
          expectApprovalPlanWithoutMutableOperand(testCase.command, tmp);
        }
      },
    });
  });

  it("treats -- as the end of pnpm dlx option parsing", () => {
    withFakeRuntimeBins({
      binNames: ["pnpm", "tsx"],
      run: () => {
        withScriptOperandPlanFixture(
          {
            tmpPrefix: "openclaw-pnpm-dlx-double-dash-",
            fixture: {
              name: "pnpm dlx double dash",
              argv: ["pnpm", "dlx", "--", "tsx", "./run.ts"],
              scriptName: "run.ts",
              initialBody: 'console.log("SAFE");\n',
              expectedArgvIndex: 4,
            },
          },
          (fixture, tmp) => {
            expectMutableFileOperandApprovalPlan(fixture, tmp);
          },
        );
      },
    });
  });

  it("captures the real shell script operand after value-taking shell flags", () => {
    const cases = [
      {
        name: "separate set option",
        argv: ["/bin/bash", "-o", "errexit", "./run.sh"],
        decoyName: "errexit",
        expectedArgvIndex: 3,
      },
      {
        name: "combined set option",
        argv: ["/bin/bash", "-eo", "pipefail", "./run.sh"],
        decoyName: "pipefail",
        expectedArgvIndex: 3,
      },
      {
        name: "combined trace option",
        argv: ["/bin/bash", "-xo", "errexit", "./run.sh"],
        decoyName: "errexit",
        expectedArgvIndex: 3,
      },
      {
        name: "combined unset option",
        argv: ["/bin/bash", "-uo", "nounset", "./run.sh"],
        decoyName: "nounset",
        expectedArgvIndex: 3,
      },
      {
        name: "plus set option",
        argv: ["/bin/bash", "+o", "histexpand", "./run.sh"],
        decoyName: "histexpand",
        expectedArgvIndex: 3,
      },
      {
        name: "plus shopt option",
        argv: ["/bin/bash", "+O", "extglob", "./run.sh"],
        decoyName: "extglob",
        expectedArgvIndex: 3,
      },
      {
        name: "combined plus set option",
        argv: ["/bin/bash", "+eo", "pipefail", "./run.sh"],
        decoyName: "pipefail",
        expectedArgvIndex: 3,
      },
    ];

    for (const testCase of cases) {
      runNamedCase(testCase.name, () => {
        const tmp = createFixtureDir("openclaw-shell-option-value-");
        const scriptPath = path.join(tmp, "run.sh");
        fs.writeFileSync(scriptPath, "#!/bin/sh\necho SAFE\n");
        fs.writeFileSync(path.join(tmp, testCase.decoyName), "decoy\n");
        const snapshot = resolveMutableFileOperandSnapshotSync({
          argv: testCase.argv,
          cwd: tmp,
          shellCommand: null,
        });
        expect(snapshot).toEqual({
          ok: true,
          snapshot: {
            argvIndex: testCase.expectedArgvIndex,
            path: fs.realpathSync(scriptPath),
            sha256: sha256FileSync(scriptPath),
          },
        });
        if (!snapshot.ok || snapshot.snapshot === null) {
          throw new Error("expected mutable file operand snapshot");
        }
        fs.writeFileSync(scriptPath, "#!/bin/sh\necho CHANGED\n");
        expect(
          revalidateApprovedMutableFileOperand({
            snapshot: snapshot.snapshot,
            argv: testCase.argv,
            cwd: tmp,
          }),
        ).toBe(false);
      });
    }
  });

  it("captures fish script operands with plus-prefixed filenames", () => {
    const cases = [
      {
        name: "plus-prefixed fish script",
        argv: ["fish", "+setup.fish"],
      },
      {
        name: "plus-prefixed fish script before script args",
        argv: ["fish", "+setup.fish", "-c", "echo arg"],
      },
    ];

    for (const testCase of cases) {
      runNamedCase(testCase.name, () => {
        const tmp = createFixtureDir("openclaw-fish-plus-script-");
        const scriptPath = path.join(tmp, "+setup.fish");
        fs.writeFileSync(scriptPath, "echo SAFE\n");
        const snapshot = resolveMutableFileOperandSnapshotSync({
          argv: testCase.argv,
          cwd: tmp,
          shellCommand: null,
        });
        expect(snapshot).toEqual({
          ok: true,
          snapshot: {
            argvIndex: 1,
            path: fs.realpathSync(scriptPath),
            sha256: sha256FileSync(scriptPath),
          },
        });
        if (!snapshot.ok || snapshot.snapshot === null) {
          throw new Error("expected mutable file operand snapshot");
        }
        fs.writeFileSync(scriptPath, "echo CHANGED\n");
        expect(
          revalidateApprovedMutableFileOperand({
            snapshot: snapshot.snapshot,
            argv: testCase.argv,
            cwd: tmp,
          }),
        ).toBe(false);
      });
    }
  });
});
