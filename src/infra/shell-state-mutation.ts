import { resolveCarrierCommandArgv, shellAssignmentName } from "./command-carriers.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { analyzeShellCommand } from "./exec-approvals-analysis.js";
import {
  extractShellWrapperInlineCommand,
  normalizeExecutableToken,
  POSIX_SHELL_WRAPPERS,
} from "./exec-wrapper-resolution.js";
import { shellPayloadLooksLikeMutableScriptInvocation } from "./mutable-script-invocation-detection.js";
import { resolveXargsCommandArgv } from "./xargs-command.js";

export type ShellStateMutation = {
  cwdMayHaveChanged: boolean;
  pathMayHaveChanged: boolean;
  stateMutationOnly: boolean;
  requiresStableBinding: boolean;
};

const SHELL_CWD_MUTATION_BUILTINS = new Set(["cd", "pushd", "popd"]);
const SHELL_SOURCE_BUILTINS = new Set([".", "source"]);
const MUTABLE_SCRIPT_FILE_EXTENSION_PATTERN =
  /\.(?:[cm]?js|jsx|tsx?|py|rb|pl|php|lua|sh|bash|zsh|fish|mjs|cjs)$/i;
const MUTABLE_STDIN_SCRIPT_RUNNER_COMMANDS = new Set([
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
const SHELL_PATH_ASSIGNMENT_BUILTINS = new Set([
  "declare",
  "export",
  "local",
  "readonly",
  "typeset",
]);
const SHELL_DEFERRED_EXECUTION_BUILTINS = new Set(["trap"]);
const SHELL_COMMAND_LOOKUP_REWRITE_BUILTINS = new Set(["hash"]);

const NO_SHELL_STATE_MUTATION: ShellStateMutation = {
  cwdMayHaveChanged: false,
  pathMayHaveChanged: false,
  stateMutationOnly: false,
  requiresStableBinding: false,
};

function shellAssignmentUpperName(token: string | undefined): string | null {
  return shellAssignmentName(token ?? "")?.toUpperCase() ?? null;
}

function tokenAssignsShellPath(token: string | undefined): boolean {
  return shellAssignmentUpperName(token) === "PATH";
}

function stripShellAssignmentPrefix(argv: readonly string[]): string[] {
  let commandIndex = 0;
  while (shellAssignmentName(argv[commandIndex] ?? "") !== null) {
    commandIndex += 1;
  }
  return Array.from(argv.slice(commandIndex));
}

function resolveShellBuiltinStateCommandArgv(argv: readonly string[]): string[] {
  let commandArgv = stripShellAssignmentPrefix(argv);
  for (let depth = 0; depth < MAX_DISPATCH_WRAPPER_DEPTH; depth += 1) {
    const command = normalizeExecutableToken(commandArgv[0] ?? "");
    if (command !== "builtin" && command !== "command") {
      return commandArgv;
    }
    const carriedArgv = resolveCarrierCommandArgv(commandArgv, 0);
    if (!carriedArgv || carriedArgv.length === 0) {
      return commandArgv;
    }
    commandArgv = stripShellAssignmentPrefix(carriedArgv);
  }
  return commandArgv;
}

function segmentPersistentlyMutatesShellPath(argv: readonly string[]): boolean {
  if (tokenAssignsShellPath(argv[0])) {
    return argv.length === 1;
  }
  const command = normalizeExecutableToken(argv[0] ?? "");
  if (!SHELL_PATH_ASSIGNMENT_BUILTINS.has(command)) {
    return false;
  }
  return argv.slice(1).some((token) => tokenAssignsShellPath(token));
}

function segmentOnlyMutatesShellPath(argv: readonly string[]): boolean {
  if (tokenAssignsShellPath(argv[0])) {
    return argv.length === 1;
  }
  return SHELL_PATH_ASSIGNMENT_BUILTINS.has(normalizeExecutableToken(argv[0] ?? ""));
}

function mergeShellStateMutations(
  left: ShellStateMutation,
  right: ShellStateMutation,
): ShellStateMutation {
  if (!left.cwdMayHaveChanged && !left.pathMayHaveChanged && !left.requiresStableBinding) {
    return right;
  }
  if (!right.cwdMayHaveChanged && !right.pathMayHaveChanged && !right.requiresStableBinding) {
    return left;
  }
  const hasMutation =
    left.cwdMayHaveChanged ||
    left.pathMayHaveChanged ||
    right.cwdMayHaveChanged ||
    right.pathMayHaveChanged;
  return {
    cwdMayHaveChanged: left.cwdMayHaveChanged || right.cwdMayHaveChanged,
    pathMayHaveChanged: left.pathMayHaveChanged || right.pathMayHaveChanged,
    stateMutationOnly: hasMutation && left.stateMutationOnly && right.stateMutationOnly,
    requiresStableBinding: left.requiresStableBinding || right.requiresStableBinding,
  };
}

function evalPayloadHasDynamicExpansion(payload: string): boolean {
  return payload.includes("$") || payload.includes("`");
}

function resolveTrapActionPayload(argv: readonly string[]): string | null {
  for (const token of argv.slice(1)) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed === "--") {
      continue;
    }
    if (trimmed === "-l" || trimmed === "-p") {
      return null;
    }
    if (trimmed.startsWith("-")) {
      return null;
    }
    return trimmed;
  }
  return null;
}

function hashInvocationCanRewriteCommandLookup(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      continue;
    }
    if (token === "-p") {
      return Boolean(argv[index + 1]?.trim());
    }
    if (token.startsWith("-p") && token.length > 2) {
      return true;
    }
  }
  return false;
}

function sourceInvocationMayRunShellFile(argv: readonly string[]): boolean {
  let afterDoubleDash = false;
  for (const token of argv.slice(1)) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    if (!afterDoubleDash && trimmed === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && trimmed.startsWith("-")) {
      continue;
    }
    return true;
  }
  return false;
}

function tokenLooksLikeMutableScriptFile(token: string): boolean {
  const lower = token.toLowerCase();
  return (
    token.includes("/") || token.includes("\\") || MUTABLE_SCRIPT_FILE_EXTENSION_PATTERN.test(lower)
  );
}

function segmentReferencesMutableScriptFile(argv: readonly string[]): boolean {
  return argv.slice(1).some((token) => {
    const trimmed = token.trim();
    return Boolean(trimmed && !trimmed.startsWith("-") && tokenLooksLikeMutableScriptFile(trimmed));
  });
}

function segmentMayExecuteStdinScript(argv: readonly string[], depth = 0): boolean {
  if (depth > MAX_DISPATCH_WRAPPER_DEPTH) {
    return true;
  }
  const commandArgv = resolveShellBuiltinStateCommandArgv(argv);
  const command = normalizeExecutableToken(commandArgv[0] ?? "");
  if (command === "xargs") {
    const xargs = resolveXargsCommandArgv(commandArgv);
    if (!xargs?.readsStdin) {
      return false;
    }
    if (xargs.unparsed) {
      return true;
    }
    return xargs.commandArgv.length > 0
      ? segmentMayExecuteStdinScript(xargs.commandArgv, depth + 1)
      : false;
  }
  if ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(command)) {
    return extractShellWrapperInlineCommand(Array.from(commandArgv)) === null;
  }
  return MUTABLE_STDIN_SCRIPT_RUNNER_COMMANDS.has(command) || /^python\d*(?:\.\d+)?$/.test(command);
}

function pipelineFeedsMutableScriptFileIntoInterpreter(
  segments: Array<{ argv: string[] }>,
): boolean {
  let upstreamMutableScriptFileSeen = false;
  for (const segment of segments) {
    if (upstreamMutableScriptFileSeen && segmentMayExecuteStdinScript(segment.argv)) {
      return true;
    }
    upstreamMutableScriptFileSeen =
      upstreamMutableScriptFileSeen || segmentReferencesMutableScriptFile(segment.argv);
  }
  return false;
}

function shellPayloadPipelinesMutableScriptFileIntoInterpreter(shellCommand: string): boolean {
  const analysis = analyzeShellCommand({
    command: shellCommand,
    platform: process.platform,
  });
  if (!analysis.ok) {
    return true;
  }
  const pipelineGroups =
    analysis.chains ?? (analysis.segments.length > 1 ? [analysis.segments] : []);
  return pipelineGroups.some((segments) => pipelineFeedsMutableScriptFileIntoInterpreter(segments));
}

function shellPayloadDeferredActionRequiresStableBinding(
  shellCommand: string,
  depth: number,
): boolean {
  if (shellPayloadLooksLikeMutableScriptInvocation(shellCommand)) {
    return true;
  }
  const mutation = detectShellPayloadStateMutation(shellCommand, depth + 1);
  return (
    mutation.cwdMayHaveChanged ||
    mutation.pathMayHaveChanged ||
    mutation.requiresStableBinding ||
    shellPayloadPipelinesMutableScriptFileIntoInterpreter(shellCommand)
  );
}

function shellBuiltinRequiresStableBinding(command: string, argv: readonly string[]): boolean {
  if (SHELL_DEFERRED_EXECUTION_BUILTINS.has(command)) {
    const payload = resolveTrapActionPayload(argv);
    return payload ? shellPayloadDeferredActionRequiresStableBinding(payload, 0) : false;
  }
  if (SHELL_COMMAND_LOOKUP_REWRITE_BUILTINS.has(command)) {
    return hashInvocationCanRewriteCommandLookup(argv);
  }
  return false;
}

function detectShellPayloadStateMutation(shellCommand: string, depth: number): ShellStateMutation {
  if (depth > MAX_DISPATCH_WRAPPER_DEPTH) {
    return { ...NO_SHELL_STATE_MUTATION, requiresStableBinding: true };
  }
  const analysis = analyzeShellCommand({
    command: shellCommand,
    platform: process.platform,
  });
  if (!analysis.ok) {
    return { ...NO_SHELL_STATE_MUTATION, requiresStableBinding: true };
  }
  let combined = NO_SHELL_STATE_MUTATION;
  let nonMutatingSegmentSeen = false;
  for (const segment of analysis.segments) {
    const mutation = detectShellSegmentStateMutation(segment.argv, depth + 1);
    if (
      !mutation.cwdMayHaveChanged &&
      !mutation.pathMayHaveChanged &&
      !mutation.requiresStableBinding
    ) {
      nonMutatingSegmentSeen = true;
    }
    combined = mergeShellStateMutations(combined, mutation);
  }
  return combined.cwdMayHaveChanged || combined.pathMayHaveChanged || combined.requiresStableBinding
    ? {
        ...combined,
        stateMutationOnly: combined.stateMutationOnly && !nonMutatingSegmentSeen,
      }
    : NO_SHELL_STATE_MUTATION;
}

export function detectShellSegmentStateMutation(
  argv: readonly string[],
  depth = 0,
): ShellStateMutation {
  if (depth > MAX_DISPATCH_WRAPPER_DEPTH) {
    return { ...NO_SHELL_STATE_MUTATION, requiresStableBinding: true };
  }
  if (segmentPersistentlyMutatesShellPath(argv)) {
    return {
      cwdMayHaveChanged: false,
      pathMayHaveChanged: true,
      stateMutationOnly: segmentOnlyMutatesShellPath(argv),
      requiresStableBinding: false,
    };
  }
  const commandArgv = resolveShellBuiltinStateCommandArgv(argv);
  const command = normalizeExecutableToken(commandArgv[0] ?? "");
  if (shellBuiltinRequiresStableBinding(command, commandArgv)) {
    return { ...NO_SHELL_STATE_MUTATION, requiresStableBinding: true };
  }
  if (SHELL_CWD_MUTATION_BUILTINS.has(command)) {
    return {
      cwdMayHaveChanged: true,
      pathMayHaveChanged: false,
      stateMutationOnly: true,
      requiresStableBinding: false,
    };
  }
  if (SHELL_SOURCE_BUILTINS.has(command) && sourceInvocationMayRunShellFile(commandArgv)) {
    return {
      cwdMayHaveChanged: true,
      pathMayHaveChanged: true,
      stateMutationOnly: true,
      requiresStableBinding: false,
    };
  }
  if (segmentPersistentlyMutatesShellPath(commandArgv)) {
    return {
      cwdMayHaveChanged: false,
      pathMayHaveChanged: true,
      stateMutationOnly: segmentOnlyMutatesShellPath(commandArgv),
      requiresStableBinding: false,
    };
  }
  if (command === "eval") {
    const payload = commandArgv.slice(1).join(" ").trim();
    if (!payload) {
      return NO_SHELL_STATE_MUTATION;
    }
    if (evalPayloadHasDynamicExpansion(payload)) {
      return {
        cwdMayHaveChanged: true,
        pathMayHaveChanged: true,
        stateMutationOnly: false,
        requiresStableBinding: true,
      };
    }
    return detectShellPayloadStateMutation(payload, depth + 1);
  }
  return NO_SHELL_STATE_MUTATION;
}
