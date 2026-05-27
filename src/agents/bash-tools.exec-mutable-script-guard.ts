import fs from "node:fs";
import path from "node:path";
import {
  envAssignmentName,
  envInvocationChangesPath,
  parseEnvInvocationPrelude,
  resolveCarrierCommandArgv,
  shellAssignmentName,
} from "../infra/command-carriers.js";
import { analyzeShellCommand, type ExecCommandSegment } from "../infra/exec-approvals-analysis.js";
import type { SystemRunApprovalFileOperand } from "../infra/exec-approvals.js";
import {
  extractShellWrapperInlineCommand,
  normalizeExecutableToken,
  POSIX_SHELL_WRAPPERS,
  unwrapKnownDispatchWrapperInvocation,
} from "../infra/exec-wrapper-resolution.js";
import {
  commandArgvLooksLikeMutableScriptInvocation,
  shellPayloadLooksLikeMutableScriptInvocation,
} from "../infra/mutable-script-invocation-detection.js";
import { unwrapKnownPackageManagerExecInvocation } from "../infra/package-manager-exec-wrapper.js";
import { detectShellSegmentStateMutation } from "../infra/shell-state-mutation.js";
import { resolveXargsCommandArgv } from "../infra/xargs-command.js";
import {
  commandArgvHasReadOnlyInterpreterInfoShape,
  resolveMutableFileOperandSnapshotSync,
  resolvePosixShellScriptOperandIndex,
} from "../node-host/invoke-system-run-plan.js";
import { splitShellArgs } from "../utils/shell-argv.js";

export type MutableScriptApprovalBinding = {
  argv: string[];
  snapshot: SystemRunApprovalFileOperand;
};

function normalizeCommandName(value: string | undefined): string {
  return normalizeExecutableToken(value ?? "");
}

function directSegmentReferencesExistingFile(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  for (const token of argv.slice(1)) {
    const trimmed = token.trim();
    if (!trimmed || trimmed === "-" || trimmed === "--") {
      continue;
    }
    const candidates = trimmed.includes("=")
      ? [trimmed, trimmed.slice(trimmed.indexOf("=") + 1)]
      : [trimmed];
    for (const candidate of candidates) {
      if (!candidate || candidate.startsWith("-")) {
        continue;
      }
      try {
        if (fs.statSync(path.resolve(cwd ?? process.cwd(), candidate)).isFile()) {
          return true;
        }
      } catch {
        // Non-file arguments do not require script binding.
      }
    }
  }
  return false;
}

function tokenLooksLikeMutableScriptOperand(token: string): boolean {
  const lower = token.toLowerCase();
  return (
    token.includes("/") ||
    token.includes("\\") ||
    /\.(?:[cm]?js|jsx|tsx?|py|rb|pl|php|lua|sh|bash|zsh|fish|mjs|cjs)$/i.test(lower)
  );
}

const MUTABLE_SCRIPT_RUNNER_COMMANDS = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "ruby",
  "perl",
  "php",
  "lua",
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);
const POSIX_SHELL_WRAPPER_COMMANDS: ReadonlySet<string> = POSIX_SHELL_WRAPPERS;
const SHELL_PATH_ASSIGNMENT_BUILTINS = new Set([
  "declare",
  "export",
  "local",
  "readonly",
  "typeset",
]);
const SHELL_CONTROL_FLOW_COMMANDS = new Set([
  "!",
  "function",
  "{",
  "}",
  "case",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "if",
  "select",
  "then",
  "until",
  "while",
]);

function directSegmentUsesMutableScriptRunner(argv: readonly string[]): boolean {
  const command = normalizeCommandName(argv[0]);
  return (
    MUTABLE_SCRIPT_RUNNER_COMMANDS.has(command) ||
    POSIX_SHELL_WRAPPER_COMMANDS.has(command) ||
    /^python\d*(?:\.\d+)?$/.test(command)
  );
}

function directSegmentLooksLikeScriptInvocation(argv: readonly string[]): boolean {
  const command = normalizeCommandName(argv[0]);
  if (!command) {
    return false;
  }
  if (command === "python" || /^python\d+(?:\.\d+)?$/.test(command)) {
    return argv.slice(1).some((token) => {
      const trimmed = token.trim();
      return trimmed && !trimmed.startsWith("-") && tokenLooksLikeMutableScriptOperand(trimmed);
    });
  }
  if (["node", "nodejs", "bun", "deno", "ruby", "perl", "php", "lua"].includes(command)) {
    return argv.slice(1).some((token) => {
      const trimmed = token.trim();
      return trimmed && !trimmed.startsWith("-") && tokenLooksLikeMutableScriptOperand(trimmed);
    });
  }
  return false;
}

function assignmentName(
  token: string | undefined,
  allowShellAppendAssignment: boolean,
): string | null {
  const name = allowShellAppendAssignment
    ? shellAssignmentName(token ?? "")
    : envAssignmentName(token ?? "");
  return name?.toUpperCase() ?? null;
}

function pathAssignmentName(
  token: string | undefined,
  allowShellAppendAssignment: boolean,
): string | null {
  return assignmentName(token, allowShellAppendAssignment) === "PATH" ? "PATH" : null;
}

function segmentPersistentlyMutatesShellPath(argv: readonly string[]): boolean {
  if (pathAssignmentName(argv[0], true) === "PATH") {
    return argv.length === 1;
  }
  const command = normalizeCommandName(argv[0]);
  if (!SHELL_PATH_ASSIGNMENT_BUILTINS.has(command)) {
    return false;
  }
  return argv.slice(1).some((token) => pathAssignmentName(token, true) === "PATH");
}

function segmentOnlyMutatesShellPath(argv: readonly string[]): boolean {
  if (pathAssignmentName(argv[0], true) === "PATH") {
    return argv.length === 1;
  }
  return SHELL_PATH_ASSIGNMENT_BUILTINS.has(normalizeCommandName(argv[0]));
}

function commandTokenResolvesThroughPath(token: string | undefined): boolean {
  const trimmed = token?.trim();
  return Boolean(
    trimmed && !path.isAbsolute(trimmed) && !trimmed.includes("/") && !trimmed.includes("\\"),
  );
}

function stripShellAssignmentPrefixes(
  argv: readonly string[],
  allowShellAppendAssignment: boolean,
): string[] {
  let commandIndex = 0;
  while (assignmentName(argv[commandIndex], allowShellAppendAssignment) !== null) {
    commandIndex += 1;
  }
  return Array.from(argv.slice(commandIndex));
}

function stripShellAssignmentPrefixesAndTrackPath(
  argv: readonly string[],
  allowShellAppendAssignment: boolean,
): {
  argv: string[];
  pathAssignmentSeen: boolean;
} {
  let commandIndex = 0;
  let pathAssignmentSeen = false;
  while (assignmentName(argv[commandIndex], allowShellAppendAssignment) !== null) {
    pathAssignmentSeen =
      pathAssignmentSeen ||
      pathAssignmentName(argv[commandIndex], allowShellAppendAssignment) === "PATH";
    commandIndex += 1;
  }
  return {
    argv: Array.from(argv.slice(commandIndex)),
    pathAssignmentSeen,
  };
}

function resolveBarePathCommandArgv(argv: readonly string[]): string[] {
  let commandArgv = stripShellAssignmentPrefixes(argv, true);
  for (let depth = 0; depth < 4; depth += 1) {
    const carriedArgv = resolveCarrierCommandArgv(commandArgv, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      commandArgv = stripShellAssignmentPrefixes(carriedArgv, false);
      continue;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(commandArgv);
    if (dispatchUnwrap.kind === "unwrapped" && dispatchUnwrap.argv.length > 0) {
      commandArgv = stripShellAssignmentPrefixes(dispatchUnwrap.argv, false);
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(commandArgv);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      commandArgv = stripShellAssignmentPrefixes(packageManagerUnwrap, false);
      continue;
    }
    return commandArgv;
  }
  return commandArgv;
}

function shellPayloadRunsBarePathCommand(shellCommand: string, depth: number): boolean {
  if (depth > 4) {
    return true;
  }
  const analysis = analyzeShellCommand({
    command: shellCommand,
    cwd: undefined,
    platform: process.platform,
  });
  if (!analysis.ok) {
    return true;
  }
  return analysis.segments.some((segment) => segmentRunsBarePathCommand(segment.argv, depth + 1));
}

function segmentRunsBarePathCommand(argv: readonly string[], depth = 0): boolean {
  const shellCommand = extractShellWrapperInlineCommand(Array.from(argv));
  if (shellCommand !== null) {
    return shellPayloadRunsBarePathCommand(shellCommand, depth + 1);
  }
  return commandTokenResolvesThroughPath(resolveBarePathCommandArgv(argv)[0]);
}

function commandArgvUsesPathMutationForBareCommand(argv: readonly string[], depth = 0): boolean {
  if (depth > 4) {
    return true;
  }
  let current = Array.from(argv);
  let pathAssignmentSeen = false;
  let allowShellAppendAssignment = true;
  for (let unwrapDepth = 0; unwrapDepth < 4; unwrapDepth += 1) {
    const stripped = stripShellAssignmentPrefixesAndTrackPath(current, allowShellAppendAssignment);
    current = stripped.argv;
    pathAssignmentSeen = pathAssignmentSeen || stripped.pathAssignmentSeen;
    allowShellAppendAssignment = false;
    if (current.length === 0) {
      return false;
    }
    const envPrelude = parseEnvInvocationPrelude(current);
    if (envPrelude) {
      pathAssignmentSeen =
        pathAssignmentSeen ||
        envPrelude.assignmentKeys.some((key) => key.toUpperCase() === "PATH") ||
        envInvocationChangesPath(current);
      current = envPrelude.splitArgv ?? current.slice(envPrelude.commandIndex);
      continue;
    }
    const carriedArgv = resolveCarrierCommandArgv(current, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      current = carriedArgv;
      continue;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(current);
    if (dispatchUnwrap.kind === "unwrapped" && dispatchUnwrap.argv.length > 0) {
      current = dispatchUnwrap.argv;
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(current);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      current = packageManagerUnwrap;
      continue;
    }
    const shellCommand = extractShellWrapperInlineCommand(current);
    if (shellCommand !== null) {
      if (pathAssignmentSeen) {
        return shellPayloadRunsBarePathCommand(shellCommand, depth + 1);
      }
      const shellArgv = splitShellArgs(shellCommand);
      return shellArgv !== null
        ? commandArgvUsesPathMutationForBareCommand(shellArgv, depth + 1)
        : true;
    }
    return pathAssignmentSeen && commandTokenResolvesThroughPath(current[0]);
  }
  return pathAssignmentSeen && commandTokenResolvesThroughPath(current[0]);
}

function segmentUsesPathMutationForBareCommand(argv: readonly string[]): boolean {
  return commandArgvUsesPathMutationForBareCommand(argv);
}

function segmentRunsDynamicCommandToken(params: {
  argv: readonly string[];
  shellCommand: string | null;
  depth?: number;
}): boolean {
  const depth = params.depth ?? 0;
  if (depth > 4) {
    return true;
  }
  if (params.shellCommand !== null) {
    const analysis = analyzeShellCommand({
      command: params.shellCommand,
      cwd: undefined,
      platform: process.platform,
    });
    if (!analysis.ok) {
      return true;
    }
    return analysis.segments.some((segment) =>
      segmentRunsDynamicCommandToken({
        argv: segment.argv,
        shellCommand: null,
        depth: depth + 1,
      }),
    );
  }
  const commandToken = resolveBarePathCommandArgv(params.argv)[0]?.trim();
  return Boolean(commandToken && (commandToken.includes("$") || commandToken.includes("`")));
}

function segmentStartsShellControlFlow(argv: readonly string[]): boolean {
  return SHELL_CONTROL_FLOW_COMMANDS.has(normalizeCommandName(resolveBarePathCommandArgv(argv)[0]));
}

function segmentReferencesExistingFileOperand(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveBarePathCommandArgv(argv);
  let afterDoubleDash = false;
  for (const token of commandArgv.slice(1)) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    if (!afterDoubleDash && trimmed === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (trimmed === "-" || trimmed.startsWith("-"))) {
      continue;
    }
    try {
      if (fs.statSync(path.resolve(cwd ?? process.cwd(), trimmed)).isFile()) {
        return true;
      }
    } catch {
      // Non-file arguments do not feed mutable script contents.
    }
  }
  return false;
}

function posixShellMayExecuteStdinScript(commandArgv: string[], command: string): boolean {
  return (
    extractShellWrapperInlineCommand(commandArgv) === null &&
    resolvePosixShellScriptOperandIndex(commandArgv, command) === null
  );
}

function mutableScriptRunnerMayExecuteStdin(
  commandArgv: string[],
  cwd: string | undefined,
): boolean {
  if (commandArgvHasReadOnlyInterpreterInfoShape(commandArgv)) {
    return false;
  }
  const command = normalizeCommandName(commandArgv[0]);
  if (
    !command ||
    (!MUTABLE_SCRIPT_RUNNER_COMMANDS.has(command) && !/^python\d*(?:\.\d+)?$/.test(command))
  ) {
    return false;
  }
  const snapshot = resolveMutableFileOperandSnapshotSync({
    argv: commandArgv,
    cwd,
    shellCommand: null,
  });
  return !snapshot.ok || snapshot.snapshot === null;
}

function segmentMayExecuteStdinScript(argv: readonly string[], cwd: string | undefined): boolean {
  const commandArgv = resolveBarePathCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (xargsCommand) {
    if (!xargsCommand.readsStdin && xargsCommand.argFile === null) {
      return false;
    }
    if (xargsCommand.unparsed) {
      return true;
    }
    const xargsCommandArgv = resolveBarePathCommandArgv(xargsCommand.commandArgv);
    const xargsCommandName = normalizeCommandName(xargsCommandArgv[0]);
    const xargsShellReadsStdin =
      xargsCommandName && POSIX_SHELL_WRAPPER_COMMANDS.has(xargsCommandName)
        ? resolvePosixShellScriptOperandIndex(xargsCommandArgv, xargsCommandName) === null
        : false;
    return Boolean(
      xargsCommandName &&
      (xargsShellReadsStdin ||
        mutableScriptRunnerMayExecuteStdin(xargsCommandArgv, cwd) ||
        segmentMayExecuteStdinScript(xargsCommandArgv, cwd)),
    );
  }
  const command = normalizeCommandName(commandArgv[0]);
  if (POSIX_SHELL_WRAPPER_COMMANDS.has(command)) {
    return posixShellMayExecuteStdinScript(commandArgv, command);
  }
  return mutableScriptRunnerMayExecuteStdin(commandArgv, cwd);
}

function segmentMayExecuteXargsArgFileScript(argv: readonly string[]): boolean {
  const commandArgv = resolveBarePathCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (!xargsCommand?.argFile) {
    return false;
  }
  if (xargsCommand.unparsed) {
    return true;
  }
  const xargsCommandArgv = resolveBarePathCommandArgv(xargsCommand.commandArgv);
  const xargsCommandName = normalizeCommandName(xargsCommandArgv[0]);
  return Boolean(
    xargsCommandName &&
    (POSIX_SHELL_WRAPPER_COMMANDS.has(xargsCommandName) ||
      MUTABLE_SCRIPT_RUNNER_COMMANDS.has(xargsCommandName) ||
      /^python\d*(?:\.\d+)?$/.test(xargsCommandName) ||
      segmentMayExecuteXargsArgFileScript(xargsCommandArgv)),
  );
}

function segmentReadsXargsStdinIntoUnboundInterpreter(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveBarePathCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (!xargsCommand?.readsStdin) {
    return false;
  }
  if (xargsCommand.unparsed) {
    return true;
  }
  const xargsCommandArgv = resolveBarePathCommandArgv(xargsCommand.commandArgv);
  if (commandArgvHasReadOnlyInterpreterInfoShape(xargsCommandArgv)) {
    return false;
  }
  const snapshot = resolveMutableFileOperandSnapshotSync({
    argv: xargsCommandArgv,
    cwd,
    shellCommand: null,
  });
  if (snapshot.ok && snapshot.snapshot) {
    return false;
  }
  return segmentMayExecuteStdinScript(xargsCommandArgv, cwd);
}

function resolveXargsMutableScriptApprovalBinding(
  argv: readonly string[],
  cwd: string | undefined,
): MutableScriptApprovalBinding | null {
  const commandArgv = resolveBarePathCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (xargsCommand?.unparsed || xargsCommand?.commandArgvStartIndex === null) {
    return null;
  }
  if (!xargsCommand) {
    return null;
  }
  const snapshot = resolveMutableFileOperandSnapshotSync({
    argv: xargsCommand.commandArgv,
    cwd,
    shellCommand: null,
  });
  if (!snapshot.ok || snapshot.snapshot === null) {
    return null;
  }
  return {
    argv: commandArgv,
    snapshot: {
      ...snapshot.snapshot,
      argvIndex: xargsCommand.commandArgvStartIndex + snapshot.snapshot.argvIndex,
    },
  };
}

function pipelineFeedsMutableFileIntoInterpreter(params: {
  cwd: string | undefined;
  segments: Array<Pick<ExecCommandSegment, "argv">>;
}): boolean {
  let upstreamFileSeen = false;
  for (const segment of params.segments) {
    if (segmentReadsXargsStdinIntoUnboundInterpreter(segment.argv, params.cwd)) {
      return true;
    }
    if (upstreamFileSeen && segmentMayExecuteStdinScript(segment.argv, params.cwd)) {
      return true;
    }
    upstreamFileSeen =
      upstreamFileSeen || segmentReferencesExistingFileOperand(segment.argv, params.cwd);
  }
  return false;
}

function segmentLooksLikeMutableScriptInvocation(params: {
  argv: readonly string[];
  raw: string | undefined;
  shellCommand: string | null;
}): boolean {
  if (params.shellCommand !== null) {
    return shellPayloadLooksLikeMutableScriptInvocation(params.shellCommand);
  }
  return (
    commandArgvLooksLikeMutableScriptInvocation(params.argv) ||
    segmentMayExecuteXargsArgFileScript(params.argv) ||
    (params.raw ? shellPayloadLooksLikeMutableScriptInvocation(params.raw) : false)
  );
}

function directSegmentMayRunLocalPythonModule(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const command = normalizeCommandName(argv[0]);
  if (!/^python(?:\d+(?:\.\d+)?)?$/.test(command)) {
    return false;
  }
  const moduleFlagIndex = argv.findIndex((token) => token.trim() === "-m");
  if (moduleFlagIndex < 0) {
    return false;
  }
  const moduleName = argv[moduleFlagIndex + 1]?.trim();
  if (!moduleName || moduleName.startsWith("-")) {
    return false;
  }
  const modulePath = moduleName.replaceAll(".", path.sep);
  const baseDir = cwd ?? process.cwd();
  return [
    path.resolve(baseDir, `${modulePath}.py`),
    path.resolve(baseDir, modulePath, "__main__.py"),
  ].some((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

export function resolveMutableScriptApprovalBindings(params: {
  cwd: string | undefined;
  segments: Array<Pick<ExecCommandSegment, "argv" | "raw">>;
  segmentGroups?: Array<Array<Pick<ExecCommandSegment, "argv">>>;
}): { ok: true; bindings: MutableScriptApprovalBinding[] } | { ok: false; message: string } {
  const bindings: MutableScriptApprovalBinding[] = [];
  let shellCwdMayHaveChanged = false;
  let shellPathMayHaveChanged = false;
  const pipelineGroups = params.segmentGroups ?? [params.segments];
  if (
    pipelineGroups.some((segments) =>
      pipelineFeedsMutableFileIntoInterpreter({ cwd: params.cwd, segments }),
    )
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
    };
  }
  for (const segment of params.segments) {
    if (segmentStartsShellControlFlow(segment.argv)) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
      };
    }
    const stateMutation = detectShellSegmentStateMutation(segment.argv);
    if (stateMutation.requiresStableBinding) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
      };
    }
    if (stateMutation.cwdMayHaveChanged) {
      shellCwdMayHaveChanged = true;
    }
    const pathMayHaveChanged =
      stateMutation.pathMayHaveChanged || segmentPersistentlyMutatesShellPath(segment.argv);
    if (pathMayHaveChanged) {
      shellPathMayHaveChanged = true;
    }
    const shellCommand = extractShellWrapperInlineCommand(segment.argv);
    const looksLikeMutableScriptInvocation = segmentLooksLikeMutableScriptInvocation({
      argv: segment.argv,
      raw: segment.raw,
      shellCommand,
    });
    if (segmentMayExecuteXargsArgFileScript(segment.argv)) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
      };
    }
    if (
      (stateMutation.cwdMayHaveChanged && stateMutation.stateMutationOnly) ||
      pathMayHaveChanged
    ) {
      if (
        (stateMutation.stateMutationOnly || segmentOnlyMutatesShellPath(segment.argv)) &&
        !looksLikeMutableScriptInvocation
      ) {
        continue;
      }
    }
    const pathMutatedBareCommand =
      segmentUsesPathMutationForBareCommand(segment.argv) ||
      (shellPathMayHaveChanged && segmentRunsBarePathCommand(segment.argv));
    if (pathMutatedBareCommand) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
      };
    }
    const xargsBinding = resolveXargsMutableScriptApprovalBinding(segment.argv, params.cwd);
    if (xargsBinding) {
      if (shellCwdMayHaveChanged) {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
        };
      }
      bindings.push(xargsBinding);
      continue;
    }
    const snapshot = resolveMutableFileOperandSnapshotSync({
      argv: segment.argv,
      cwd: params.cwd,
      shellCommand,
    });
    if (!snapshot.ok) {
      if (
        (shellCwdMayHaveChanged && directSegmentUsesMutableScriptRunner(segment.argv)) ||
        shellCommand !== null ||
        directSegmentReferencesExistingFile(segment.argv, params.cwd) ||
        directSegmentLooksLikeScriptInvocation(segment.argv) ||
        looksLikeMutableScriptInvocation ||
        directSegmentMayRunLocalPythonModule(segment.argv, params.cwd)
      ) {
        return snapshot;
      }
      continue;
    }
    if (snapshot.snapshot) {
      if (shellCwdMayHaveChanged) {
        return {
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
        };
      }
      bindings.push({ argv: segment.argv, snapshot: snapshot.snapshot });
      continue;
    }
    if (
      segmentRunsDynamicCommandToken({ argv: segment.argv, shellCommand }) ||
      ((shellCwdMayHaveChanged || pathMayHaveChanged) && looksLikeMutableScriptInvocation)
    ) {
      return {
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval requires an existing script operand",
      };
    }
  }
  return { ok: true, bindings };
}

export function commandRequiresMutableScriptApproval(params: {
  cwd: string | undefined;
  segments: Array<Pick<ExecCommandSegment, "argv" | "raw">>;
  segmentGroups?: Array<Array<Pick<ExecCommandSegment, "argv">>>;
}): boolean {
  const bindings = resolveMutableScriptApprovalBindings(params);
  return !bindings.ok || bindings.bindings.length > 0;
}
