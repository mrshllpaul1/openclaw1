import path from "node:path";
import { splitShellArgs } from "../utils/shell-argv.js";
import {
  envAssignmentName,
  envInvocationChangesPath,
  resolveCarrierCommandArgv,
  shellAssignmentName,
} from "./command-carriers.js";
import {
  MAX_DISPATCH_WRAPPER_DEPTH,
  unwrapKnownDispatchWrapperInvocation,
} from "./dispatch-wrapper-resolution.js";
import { analyzeShellCommand } from "./exec-approvals-analysis.js";
import {
  extractShellWrapperInlineCommand,
  normalizeExecutableToken,
  POSIX_SHELL_WRAPPERS,
} from "./exec-wrapper-resolution.js";
import {
  packageManagerExecInvocationNeedsFailClosedBinding,
  pnpmExecInvocationChangesCwd,
  unwrapKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";

const POSIX_SHELL_WRAPPER_COMMANDS: ReadonlySet<string> = POSIX_SHELL_WRAPPERS;
const MAX_INLINE_SCRIPT_CHECK_DEPTH = MAX_DISPATCH_WRAPPER_DEPTH;
const MUTABLE_SCRIPT_EXTENSION_PATTERN =
  /\.(?:[cm]?js|jsx|tsx?|py|rb|pl|php|lua|sh|bash|zsh|fish|mjs|cjs)$/i;
const GENERIC_MUTABLE_SCRIPT_RUNNERS = new Set([
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);

function normalizeCommandName(value: string | undefined): string {
  return normalizeExecutableToken(value ?? "");
}

function tokenLooksLikeMutableScriptOperand(token: string): boolean {
  const lower = token.toLowerCase();
  return (
    token.includes("/") || token.includes("\\") || MUTABLE_SCRIPT_EXTENSION_PATTERN.test(lower)
  );
}

function tokenHasShellDynamicExpansion(token: string): boolean {
  return token.includes("$") || token.includes("`");
}

function pathAssignmentSeenInEnvKeys(keys: readonly string[]): boolean {
  return keys.some((key) => key.toUpperCase() === "PATH");
}

function assignmentName(
  token: string | undefined,
  allowShellAppendAssignment: boolean,
): string | null {
  return allowShellAppendAssignment
    ? shellAssignmentName(token ?? "")
    : envAssignmentName(token ?? "");
}

function pathAssignmentSeenInShellAssignments(
  argv: readonly string[],
  endIndex: number,
  allowShellAppendAssignment: boolean,
): boolean {
  return pathAssignmentSeenInEnvKeys(
    argv.slice(0, endIndex).map((token) => assignmentName(token, allowShellAppendAssignment) ?? ""),
  );
}

function commandTokenResolvesThroughPath(token: string): boolean {
  return Boolean(token) && !path.isAbsolute(token) && !token.includes("/") && !token.includes("\\");
}

function shellCommandHasDynamicExpansion(command: string): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (!inDoubleQuote || next === "\\" || next === '"' || next === "$" || next === "`") {
        escaped = true;
        continue;
      }
    }
    if (char === "'") {
      inSingleQuote = true;
      continue;
    }
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (char === "$" || char === "`") {
      return true;
    }
  }

  return false;
}

function findProcessSubstitutionEnd(command: string, startIndex: number): number | null {
  let depth = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let index = startIndex; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (!inDoubleQuote || next === "\\" || next === '"' || next === "$" || next === "`") {
        escaped = true;
        continue;
      }
    }
    if (char === "'") {
      inSingleQuote = true;
      continue;
    }
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (inDoubleQuote) {
      continue;
    }
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  return null;
}

function shellProcessSubstitutionRunsScriptInvocation(command: string, depth: number): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (!inDoubleQuote || next === "\\" || next === '"' || next === "$" || next === "`") {
        escaped = true;
        continue;
      }
    }
    if (char === "'") {
      inSingleQuote = true;
      continue;
    }
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (!inDoubleQuote && (char === "<" || char === ">") && command[index + 1] === "(") {
      const payloadStart = index + 2;
      const payloadEnd = findProcessSubstitutionEnd(command, payloadStart);
      if (payloadEnd === null) {
        return true;
      }
      if (
        shellPayloadLooksLikeMutableScriptInvocation(
          command.slice(payloadStart, payloadEnd),
          depth + 1,
        )
      ) {
        return true;
      }
      index = payloadEnd;
    }
  }

  return false;
}

function shellCommandSubstitutionRunsScriptInvocation(command: string, depth: number): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (!inDoubleQuote || next === "\\" || next === '"' || next === "$" || next === "`") {
        escaped = true;
        continue;
      }
    }
    if (char === "'") {
      inSingleQuote = true;
      continue;
    }
    if (char === '"') {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (char === "$" && command[index + 1] === "(") {
      const payloadStart = index + 2;
      const payloadEnd = findProcessSubstitutionEnd(command, payloadStart);
      if (payloadEnd === null) {
        return true;
      }
      if (
        shellPayloadLooksLikeMutableScriptInvocation(
          command.slice(payloadStart, payloadEnd),
          depth + 1,
        )
      ) {
        return true;
      }
      index = payloadEnd;
      continue;
    }
    if (char === "`") {
      let payloadEnd: number | null = null;
      for (let cursor = index + 1; cursor < command.length; cursor += 1) {
        if (command[cursor] === "\\") {
          cursor += 1;
          continue;
        }
        if (command[cursor] === "`") {
          payloadEnd = cursor;
          break;
        }
      }
      if (payloadEnd === null) {
        return true;
      }
      if (
        shellPayloadLooksLikeMutableScriptInvocation(
          command.slice(index + 1, payloadEnd),
          depth + 1,
        )
      ) {
        return true;
      }
      index = payloadEnd;
    }
  }

  return false;
}

function commandTokenLooksLikeMutableScriptInvocation(token: string): boolean {
  const lower = token.toLowerCase();
  if (MUTABLE_SCRIPT_EXTENSION_PATTERN.test(lower)) {
    return true;
  }
  if (path.isAbsolute(token)) {
    return false;
  }
  return token.startsWith(".") || token.includes("/") || token.includes("\\");
}

function directSegmentLooksLikeShellScriptInvocation(argv: readonly string[]): boolean {
  const command = normalizeCommandName(argv[0]);
  if (!POSIX_SHELL_WRAPPER_COMMANDS.has(command)) {
    return false;
  }
  if (extractShellWrapperInlineCommand(Array.from(argv)) !== null) {
    return false;
  }
  return argv.slice(1).some((token) => {
    const trimmed = token.trim();
    return trimmed && !trimmed.startsWith("-") && tokenLooksLikeMutableScriptOperand(trimmed);
  });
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
  if (
    ["node", "nodejs", "bun", "deno", "ruby", "perl", "php", "lua"].includes(command) ||
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(command)
  ) {
    return argv.slice(1).some((token) => {
      const trimmed = token.trim();
      return trimmed && !trimmed.startsWith("-") && tokenLooksLikeMutableScriptOperand(trimmed);
    });
  }
  return false;
}

function commandCanRunScriptOperand(command: string): boolean {
  return (
    command === "python" ||
    /^python\d+(?:\.\d+)?$/.test(command) ||
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(command) ||
    ["node", "nodejs", "bun", "deno", "ruby", "perl", "php", "lua"].includes(command) ||
    POSIX_SHELL_WRAPPER_COMMANDS.has(command)
  );
}

function shellCommandArgvUsesDynamicScriptOperand(
  argv: readonly string[],
  rawCommand: string,
): boolean {
  if (!shellCommandHasDynamicExpansion(rawCommand)) {
    return false;
  }
  const normalized = normalizeCommandArgvForInlineScriptCheck(argv);
  const commandArgv = normalized.argv;
  const commandToken = commandArgv[0]?.trim();
  if (!commandToken) {
    return false;
  }
  if (normalized.pathAssignmentSeen && commandTokenResolvesThroughPath(commandToken)) {
    return true;
  }
  if (tokenHasShellDynamicExpansion(commandToken)) {
    return true;
  }
  const command = normalizeCommandName(commandToken);
  if (!commandCanRunScriptOperand(command)) {
    return false;
  }
  if (
    POSIX_SHELL_WRAPPER_COMMANDS.has(command) &&
    extractShellWrapperInlineCommand(Array.from(commandArgv)) !== null
  ) {
    return false;
  }
  return commandArgv.slice(1).some((token) => {
    const trimmed = token.trim();
    return trimmed && !trimmed.startsWith("-") && tokenHasShellDynamicExpansion(trimmed);
  });
}

function shellCommandArgvLooksLikeMutableScriptInvocation(params: {
  argv: readonly string[];
  rawCommand: string;
  depth: number;
}): boolean {
  return (
    commandArgvLooksLikeMutableScriptInvocation(params.argv, params.depth) ||
    shellCommandArgvUsesDynamicScriptOperand(params.argv, params.rawCommand)
  );
}

function unwrapDispatchWrappersForInlineScriptCheck(argv: readonly string[]): string[] {
  let commandArgv = Array.from(argv);
  for (let depth = 0; depth < MAX_DISPATCH_WRAPPER_DEPTH; depth += 1) {
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(commandArgv);
    if (dispatchUnwrap.kind !== "unwrapped" || dispatchUnwrap.argv.length === 0) {
      break;
    }
    commandArgv = dispatchUnwrap.argv;
  }
  return commandArgv;
}

type InlineScriptCheckArgv = {
  argv: string[];
  packageManagerNeedsFailClosedBinding: boolean;
  pathAssignmentSeen: boolean;
};

function stripShellAssignmentPrefixes(
  argv: readonly string[],
  pathAssignmentSeen: boolean,
  allowShellAppendAssignment: boolean,
): InlineScriptCheckArgv {
  let commandIndex = 0;
  while (assignmentName(argv[commandIndex], allowShellAppendAssignment) !== null) {
    commandIndex += 1;
  }
  return {
    argv: Array.from(argv.slice(commandIndex)),
    packageManagerNeedsFailClosedBinding: false,
    pathAssignmentSeen:
      pathAssignmentSeen ||
      pathAssignmentSeenInShellAssignments(argv, commandIndex, allowShellAppendAssignment),
  };
}

function carrierInvocationChangesPath(argv: readonly string[]): boolean {
  return envInvocationChangesPath(argv);
}

function normalizeCommandArgvForInlineScriptCheck(argv: readonly string[]): InlineScriptCheckArgv {
  let commandArgv: InlineScriptCheckArgv = {
    argv: Array.from(argv),
    packageManagerNeedsFailClosedBinding: false,
    pathAssignmentSeen: false,
  };
  let allowShellAppendAssignment = true;
  for (let depth = 0; depth < MAX_INLINE_SCRIPT_CHECK_DEPTH; depth += 1) {
    commandArgv = stripShellAssignmentPrefixes(
      commandArgv.argv,
      commandArgv.pathAssignmentSeen,
      allowShellAppendAssignment,
    );
    allowShellAppendAssignment = false;
    if (commandArgv.argv.length === 0) {
      return commandArgv;
    }
    const carriedArgv = resolveCarrierCommandArgv(commandArgv.argv, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      commandArgv = {
        argv: carriedArgv,
        packageManagerNeedsFailClosedBinding: commandArgv.packageManagerNeedsFailClosedBinding,
        pathAssignmentSeen:
          commandArgv.pathAssignmentSeen || carrierInvocationChangesPath(commandArgv.argv),
      };
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(commandArgv.argv);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      commandArgv = {
        argv: packageManagerUnwrap,
        packageManagerNeedsFailClosedBinding: commandArgv.packageManagerNeedsFailClosedBinding,
        pathAssignmentSeen: commandArgv.pathAssignmentSeen,
      };
      continue;
    }
    if (packageManagerExecInvocationNeedsFailClosedBinding(commandArgv.argv)) {
      return {
        argv: commandArgv.argv,
        packageManagerNeedsFailClosedBinding: true,
        pathAssignmentSeen: commandArgv.pathAssignmentSeen,
      };
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(commandArgv.argv);
    if (dispatchUnwrap.kind !== "unwrapped" || dispatchUnwrap.argv.length === 0) {
      return commandArgv;
    }
    commandArgv = {
      argv: dispatchUnwrap.argv,
      packageManagerNeedsFailClosedBinding: commandArgv.packageManagerNeedsFailClosedBinding,
      pathAssignmentSeen: commandArgv.pathAssignmentSeen,
    };
  }
  return stripShellAssignmentPrefixes(commandArgv.argv, commandArgv.pathAssignmentSeen, false);
}

function shellBuiltinRunsScriptInvocation(argv: readonly string[]): boolean {
  const builtin = normalizeCommandName(argv[0]);
  if (builtin !== "exec" && builtin !== "command") {
    return false;
  }

  let commandIndex = 1;
  while (commandIndex < argv.length) {
    const token = argv[commandIndex]?.trim();
    if (!token) {
      commandIndex += 1;
      continue;
    }
    if (token === "--") {
      commandIndex += 1;
      break;
    }
    if (token === "-a") {
      if (builtin !== "exec") {
        return false;
      }
      commandIndex += 2;
      continue;
    }
    if (builtin === "exec" && (token === "-c" || token === "-l")) {
      commandIndex += 1;
      continue;
    }
    if (builtin === "command" && token === "-p") {
      commandIndex += 1;
      continue;
    }
    if (builtin === "command" && (token === "-v" || token === "-V")) {
      return false;
    }
    if (token.startsWith("-")) {
      return false;
    }
    break;
  }

  const normalized = normalizeCommandArgvForInlineScriptCheck(argv.slice(commandIndex));
  const commandArgv = unwrapDispatchWrappersForInlineScriptCheck(normalized.argv);
  const commandToken = commandArgv[0]?.trim();
  if (normalized.packageManagerNeedsFailClosedBinding) {
    return true;
  }
  if (!commandToken) {
    return false;
  }
  return (
    (normalized.pathAssignmentSeen && commandTokenResolvesThroughPath(commandToken)) ||
    commandTokenLooksLikeMutableScriptInvocation(commandToken) ||
    directSegmentLooksLikeScriptInvocation(commandArgv) ||
    directSegmentLooksLikeShellScriptInvocation(commandArgv)
  );
}

function shellSourceBuiltinReadsScript(argv: readonly string[]): boolean {
  const builtin = normalizeCommandName(argv[0]);
  if (builtin !== "." && builtin !== "source") {
    return false;
  }
  let scriptIndex = 1;
  while (scriptIndex < argv.length) {
    const token = argv[scriptIndex]?.trim();
    if (!token) {
      scriptIndex += 1;
      continue;
    }
    if (token === "--") {
      scriptIndex += 1;
      break;
    }
    if (builtin === "source" && token === "-p") {
      scriptIndex += 1;
      continue;
    }
    break;
  }
  while (scriptIndex < argv.length && !argv[scriptIndex]?.trim()) {
    scriptIndex += 1;
  }
  return Boolean(argv[scriptIndex]?.trim());
}

function shellEvalPayloadHasDynamicExpansion(payload: string): boolean {
  return payload.includes("$") || payload.includes("`");
}

function shellEvalRunsScriptInvocation(argv: readonly string[], depth: number): boolean {
  const command = normalizeCommandName(argv[0]);
  if (command !== "eval") {
    return false;
  }
  const payload = argv.slice(1).join(" ").trim();
  return payload
    ? shellEvalPayloadHasDynamicExpansion(payload) ||
        shellPayloadLooksLikeMutableScriptInvocation(payload, depth + 1)
    : false;
}

function shellWrapperInlinePayloadRunsScript(argv: readonly string[], depth: number): boolean {
  const shellCommand = extractShellWrapperInlineCommand(Array.from(argv));
  return shellCommand
    ? shellPayloadLooksLikeMutableScriptInvocation(shellCommand, depth + 1)
    : false;
}

export function commandArgvLooksLikeMutableScriptInvocation(
  argv: readonly string[],
  depth = 0,
): boolean {
  if (depth > MAX_INLINE_SCRIPT_CHECK_DEPTH) {
    return true;
  }
  const normalized = normalizeCommandArgvForInlineScriptCheck(argv);
  const commandArgv = normalized.argv;
  const firstToken = commandArgv[0]?.trim();
  if (normalized.packageManagerNeedsFailClosedBinding) {
    return true;
  }
  if (!firstToken) {
    return false;
  }
  return (
    (normalized.pathAssignmentSeen && commandTokenResolvesThroughPath(firstToken)) ||
    tokenHasShellDynamicExpansion(firstToken) ||
    commandTokenLooksLikeMutableScriptInvocation(firstToken) ||
    pnpmExecInvocationChangesCwd(commandArgv) ||
    directSegmentLooksLikeScriptInvocation(commandArgv) ||
    directSegmentLooksLikeShellScriptInvocation(commandArgv) ||
    shellBuiltinRunsScriptInvocation(commandArgv) ||
    shellSourceBuiltinReadsScript(commandArgv) ||
    shellEvalRunsScriptInvocation(commandArgv, depth) ||
    shellWrapperInlinePayloadRunsScript(commandArgv, depth)
  );
}

export function shellPayloadLooksLikeMutableScriptInvocation(
  shellCommand: string,
  depth = 0,
): boolean {
  if (depth > MAX_INLINE_SCRIPT_CHECK_DEPTH) {
    return true;
  }
  if (
    shellProcessSubstitutionRunsScriptInvocation(shellCommand, depth) ||
    shellCommandSubstitutionRunsScriptInvocation(shellCommand, depth)
  ) {
    return true;
  }
  const argv = splitShellArgs(shellCommand);
  if (!argv) {
    return true;
  }
  if (
    shellCommandArgvLooksLikeMutableScriptInvocation({
      argv,
      rawCommand: shellCommand,
      depth,
    })
  ) {
    return true;
  }
  const analysis = analyzeShellCommand({
    command: shellCommand,
    platform: process.platform,
  });
  return analysis.ok
    ? analysis.segments.some((segment) =>
        shellCommandArgvLooksLikeMutableScriptInvocation({
          argv: segment.argv,
          rawCommand: segment.raw,
          depth,
        }),
      )
    : false;
}
