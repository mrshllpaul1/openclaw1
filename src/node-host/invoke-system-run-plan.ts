import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  envAssignmentName,
  envInvocationChangesPath,
  parseEnvInvocationPrelude,
  resolveCarrierCommandArgv,
  shellAssignmentName,
} from "../infra/command-carriers.js";
import { analyzeShellCommand } from "../infra/exec-approvals-analysis.js";
import type {
  SystemRunApprovalFileOperand,
  SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import { resolveCommandResolutionFromArgv } from "../infra/exec-command-resolution.js";
import { isInterpreterLikeSafeBin } from "../infra/exec-safe-bin-runtime-policy.js";
import {
  isBlockedShellWrapperCommand,
  POSIX_SHELL_WRAPPERS,
  extractShellWrapperInlineCommand,
  extractStartupFreeShellWrapperInlineCommand,
  hasEnvManipulationBeforeShellWrapper,
  normalizeExecutableToken,
  resolveShellWrapperTransportArgv,
  unwrapKnownDispatchWrapperInvocation,
  unwrapKnownShellMultiplexerInvocation,
} from "../infra/exec-wrapper-resolution.js";
import { sameFileIdentity } from "../infra/fs-safe-advanced.js";
import {
  commandArgvLooksLikeMutableScriptInvocation,
  shellPayloadLooksLikeMutableScriptInvocation,
} from "../infra/mutable-script-invocation-detection.js";
import {
  packageManagerExecInvocationNeedsFailClosedBinding,
  normalizePackageManagerExecToken,
  pnpmExecInvocationChangesCwd,
  PNPM_DLX_OPTIONS_WITH_VALUE,
  PNPM_FLAG_OPTIONS,
  PNPM_OPTIONS_WITH_VALUE,
  unwrapKnownPackageManagerExecInvocation,
} from "../infra/package-manager-exec-wrapper.js";
import {
  advancePosixInlineOptionScan,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
} from "../infra/shell-inline-command.js";
import { detectShellSegmentStateMutation } from "../infra/shell-state-mutation.js";
import { formatExecCommand, resolveSystemRunCommandRequest } from "../infra/system-run-command.js";
import { resolveXargsCommandArgv } from "../infra/xargs-command.js";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeNullableString,
} from "../shared/string-coerce.js";
import { splitShellArgs } from "../utils/shell-argv.js";

export type ApprovedCwdSnapshot = {
  cwd: string;
  stat: fs.Stats;
};

const APPROVAL_SCRIPT_OPERAND_UNSAFE_BINDING_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command";
const SHELL_STARTUP_ENV_KEYS = ["BASH_ENV", "ENV", "ZDOTDIR"] as const;

const MUTABLE_ARGV1_INTERPRETER_PATTERNS = [
  /^(?:node|nodejs)$/,
  /^perl$/,
  /^php$/,
  /^python(?:\d+(?:\.\d+)*)?$/,
  /^ruby$/,
] as const;

const GENERIC_MUTABLE_SCRIPT_RUNNERS = new Set([
  "esno",
  "jiti",
  "ts-node",
  "ts-node-esm",
  "tsx",
  "vite-node",
]);

const OPAQUE_MUTABLE_SCRIPT_RUNNERS = new Set(["busybox", "toybox"]);

const BUN_SUBCOMMANDS = new Set([
  "add",
  "audit",
  "completions",
  "create",
  "exec",
  "help",
  "init",
  "install",
  "link",
  "outdated",
  "patch",
  "pm",
  "publish",
  "remove",
  "repl",
  "run",
  "test",
  "unlink",
  "update",
  "upgrade",
  "x",
]);

const BUN_OPTIONS_WITH_VALUE = new Set([
  "--backend",
  "--bunfig",
  "--conditions",
  "--config",
  "--console-depth",
  "--cwd",
  "--define",
  "--elide-lines",
  "--env-file",
  "--extension-order",
  "--filter",
  "--hot",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--install",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--loader",
  "--origin",
  "--port",
  "--preload",
  "--smol",
  "--tsconfig-override",
  "-c",
  "-e",
  "-p",
  "-r",
]);

const DENO_RUN_OPTIONS_WITH_VALUE = new Set([
  "--cached-only",
  "--cert",
  "--config",
  "--env-file",
  "--ext",
  "--harmony-import-attributes",
  "--import-map",
  "--inspect",
  "--inspect-brk",
  "--inspect-wait",
  "--location",
  "--log-level",
  "--lock",
  "--node-modules-dir",
  "--no-check",
  "--preload",
  "--reload",
  "--seed",
  "--strace-ops",
  "--unstable-bare-node-builtins",
  "--v8-flags",
  "--watch",
  "--watch-exclude",
  "-L",
]);

const NODE_OPTIONS_WITH_FILE_VALUE = new Set([
  "-r",
  "--experimental-loader",
  "--import",
  "--loader",
  "--require",
]);

const RUBY_UNSAFE_APPROVAL_FLAGS = new Set(["-I", "-r", "--require"]);
const PERL_UNSAFE_APPROVAL_FLAGS = new Set(["-I", "-M", "-m"]);

function normalizeOptionFlag(token: string): string {
  return normalizeLowercaseStringOrEmpty(token.split("=", 1)[0]);
}

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

const POSIX_SHELL_OPTIONS_WITH_VALUE = new Set([
  "--init-file",
  "--rcfile",
  "--startup-script",
  "-O",
  "-o",
  "+O",
  "+o",
]);

const POSIX_SHELLS_WITH_PLUS_OPTIONS = new Set(["ash", "bash", "dash", "ksh", "sh", "zsh"]);

function isPosixShellOptionToken(token: string, supportsPlusOptions: boolean): boolean {
  return token.startsWith("-") || (supportsPlusOptions && token.startsWith("+"));
}

type FileOperandCollection = {
  hits: number[];
  sawOptionValueFile: boolean;
};

function pathComponentsFromRootSync(targetPath: string): string[] {
  const absolute = path.resolve(targetPath);
  const parts: string[] = [];
  let cursor = absolute;
  while (true) {
    parts.unshift(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return parts;
    }
    cursor = parent;
  }
}

function isOwnedByCurrentProcessSync(candidate: string): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return false;
  }
  try {
    return fs.statSync(candidate).uid === process.getuid();
  } catch {
    return false;
  }
}

function isMutableByCurrentProcessSync(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.W_OK);
    return true;
  } catch {
    return isOwnedByCurrentProcessSync(candidate);
  }
}

function hasMutableSymlinkPathComponentSync(targetPath: string): boolean {
  for (const component of pathComponentsFromRootSync(targetPath)) {
    try {
      if (!fs.lstatSync(component).isSymbolicLink()) {
        continue;
      }
      const parentDir = path.dirname(component);
      if (isMutableByCurrentProcessSync(parentDir)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function pathLooksMutableForShellPayloadSync(targetPath: string): boolean {
  if (
    isMutableByCurrentProcessSync(targetPath) ||
    isMutableByCurrentProcessSync(path.dirname(targetPath)) ||
    hasMutableSymlinkPathComponentSync(targetPath)
  ) {
    return true;
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(targetPath);
  } catch {
    return true;
  }
  return (
    isMutableByCurrentProcessSync(realPath) ||
    isMutableByCurrentProcessSync(path.dirname(realPath)) ||
    hasMutableSymlinkPathComponentSync(realPath)
  );
}

function shouldPinExecutableForApproval(params: {
  shellCommand: string | null;
  wrapperChain: string[] | undefined;
}): boolean {
  if (params.shellCommand !== null) {
    return false;
  }
  return (params.wrapperChain?.length ?? 0) === 0;
}

function hashFileContentsSync(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function looksLikePathToken(token: string): boolean {
  return (
    token.startsWith(".") ||
    token.startsWith("/") ||
    token.startsWith("\\") ||
    token.includes("/") ||
    token.includes("\\") ||
    path.extname(token).length > 0
  );
}

function resolvesToExistingFileSync(rawOperand: string, cwd: string | undefined): boolean {
  if (!rawOperand) {
    return false;
  }
  try {
    return fs.statSync(path.resolve(cwd ?? process.cwd(), rawOperand)).isFile();
  } catch {
    return false;
  }
}

function isKnownBinaryExecutableHeader(buffer: Buffer): boolean {
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    return true;
  }
  if (
    buffer.length >= 4 &&
    (buffer.subarray(0, 4).equals(Buffer.from([0xfe, 0xed, 0xfa, 0xce])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xce, 0xfa, 0xed, 0xfe])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xfe, 0xed, 0xfa, 0xcf])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xca, 0xfe, 0xba, 0xbe])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xbe, 0xba, 0xfe, 0xca])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xca, 0xfe, 0xba, 0xbf])) ||
      buffer.subarray(0, 4).equals(Buffer.from([0xbf, 0xba, 0xfe, 0xca])))
  ) {
    return true;
  }
  if (buffer.length < 0x40 || !buffer.subarray(0, 2).equals(Buffer.from([0x4d, 0x5a]))) {
    return false;
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  return (
    peOffset >= 0 &&
    peOffset <= buffer.length - 4 &&
    buffer.subarray(peOffset, peOffset + 4).equals(Buffer.from([0x50, 0x45, 0x00, 0x00]))
  );
}

function isLikelyScriptLikePathSync(targetPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return true;
  }
  if (!stat.isFile()) {
    return true;
  }
  let header: Buffer;
  try {
    const fd = fs.openSync(targetPath, "r");
    try {
      header = Buffer.alloc(1024);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      header = header.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true;
  }
  if (header.length === 0) {
    return true;
  }
  if (header.subarray(0, 2).equals(Buffer.from("#!"))) {
    return true;
  }
  if (isKnownBinaryExecutableHeader(header)) {
    return false;
  }
  return true;
}

function resolvesToCurrentNodeExecutableSync(executablePath: string): boolean {
  try {
    return fs.realpathSync(executablePath) === fs.realpathSync(process.execPath);
  } catch {
    return false;
  }
}

export function commandArgvResolvesToTrustedNativeExecutableSync(params: {
  argv: readonly string[];
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
  rejectMutableSymlinkPath?: boolean;
}): boolean {
  const resolution = resolveCommandResolutionFromArgv(
    Array.from(params.argv),
    params.cwd,
    params.env,
  );
  const executablePath = resolution?.execution.resolvedPath;
  if (!executablePath || isLikelyScriptLikePathSync(executablePath)) {
    return false;
  }
  if (params.rejectMutableSymlinkPath && hasMutableSymlinkPathComponentSync(executablePath)) {
    return false;
  }
  const executableTrustPath = resolution.execution.resolvedRealPath ?? executablePath;
  if (!pathLooksMutableForShellPayloadSync(executableTrustPath)) {
    return true;
  }
  const command = normalizeExecutableToken(params.argv[0] ?? "");
  return (
    (command === "node" || command === "nodejs") &&
    resolvesToCurrentNodeExecutableSync(executableTrustPath)
  );
}

const READ_ONLY_INTERPRETER_INFO_COMMANDS = new Set([
  "node",
  "nodejs",
  "python",
  "python2",
  "python3",
  "ruby",
  "perl",
  "php",
  "lua",
  "bun",
  "deno",
]);

const VERSIONED_READ_ONLY_INTERPRETER_INFO_COMMANDS = [
  /^python\d+(?:\.\d+)?$/,
  /^ruby\d+(?:\.\d+)?$/,
  /^perl\d+(?:\.\d+)?$/,
  /^php\d+(?:\.\d+)?$/,
  /^node\d+(?:\.\d+)?$/,
];

function commandIsReadOnlyInterpreterInfoCommand(command: string): boolean {
  return (
    READ_ONLY_INTERPRETER_INFO_COMMANDS.has(command) ||
    VERSIONED_READ_ONLY_INTERPRETER_INFO_COMMANDS.some((pattern) => pattern.test(command))
  );
}

function commandIsPythonInterpreterInfoCommand(command: string): boolean {
  return /^python(?:\d+(?:\.\d+)?)?$/.test(command);
}

function normalizeReadOnlyInterpreterCommand(rawCommand: string): string {
  const command = rawCommand.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return process.platform === "win32" ? command.replace(/\.(?:bat|cmd|com|exe)$/i, "") : command;
}

export function shellPayloadHasUnquotedCommentOrLineBreak(shellPayload: string): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let index = 0; index < shellPayload.length; index += 1) {
    const char = shellPayload[index];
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
    if (inDoubleQuote) {
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'") {
      inSingleQuote = true;
      continue;
    }
    if (char === '"') {
      inDoubleQuote = true;
      continue;
    }
    if (char === "\n" || char === "\r") {
      return true;
    }
    if (char === "#" && (index === 0 || /\s/.test(shellPayload[index - 1] ?? ""))) {
      return true;
    }
  }

  return escaped || inSingleQuote || inDoubleQuote;
}

export function commandArgvHasReadOnlyInterpreterInfoShape(argv: readonly string[]): boolean {
  if (argv.length !== 2) {
    return false;
  }
  const rawCommand = argv[0] ?? "";
  if (!rawCommand) {
    return false;
  }
  const command = normalizeReadOnlyInterpreterCommand(rawCommand);
  if (!commandIsReadOnlyInterpreterInfoCommand(command)) {
    return false;
  }
  const flag = argv[1];
  if (flag === undefined || flag.length === 0 || flag !== flag.trim()) {
    return false;
  }
  const allowedFlags = commandIsPythonInterpreterInfoCommand(command)
    ? ["--version", "-V"]
    : ["--version", "-v", "-V", "--help", "-h"];
  return allowedFlags.includes(flag);
}

export function shellPayloadHasReadOnlyInterpreterInfoShape(shellPayload: string): boolean {
  if (shellPayloadHasUnquotedCommentOrLineBreak(shellPayload)) {
    return false;
  }
  const argv = splitShellArgs(shellPayload);
  if (argv === null || !commandArgvHasReadOnlyInterpreterInfoShape(argv)) {
    return false;
  }
  const [command, flag] = argv;
  return (
    command !== undefined &&
    flag !== undefined &&
    shellPayload === `${command} ${flag}` &&
    !shellPayloadLooksLikeMutableScriptInvocation(shellPayload)
  );
}

function commandArgvIsTrustedReadOnlyInterpreterInfo(params: {
  argv: readonly string[];
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
  rejectMutableSymlinkPath?: boolean;
}): boolean {
  return (
    commandArgvHasReadOnlyInterpreterInfoShape(params.argv) &&
    !commandArgvLooksLikeMutableScriptInvocation(params.argv) &&
    commandArgvResolvesToTrustedNativeExecutableSync(params)
  );
}

function shellPayloadIsTrustedReadOnlyInterpreterInfo(params: {
  shellPayload: string;
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!shellPayloadHasReadOnlyInterpreterInfoShape(params.shellPayload)) {
    return false;
  }
  const argv = splitShellArgs(params.shellPayload);
  return (
    argv !== null &&
    commandArgvIsTrustedReadOnlyInterpreterInfo({
      argv,
      cwd: params.cwd,
      env: params.env,
      rejectMutableSymlinkPath: true,
    })
  );
}

function shellWrapperTransportIsTrustedNativeExecutable(params: {
  argv: readonly string[];
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const argv = Array.from(params.argv);
  if (shellWrapperTransportUsesShellMultiplexer(argv)) {
    return false;
  }
  const transportArgv = resolveShellWrapperTransportArgv(argv);
  return (
    transportArgv !== null &&
    commandArgvResolvesToTrustedNativeExecutableSync({
      argv: transportArgv,
      cwd: params.cwd,
      env: params.env,
      rejectMutableSymlinkPath: true,
    })
  );
}

function shellWrapperTransportUsesShellMultiplexer(argv: string[]): boolean {
  let current = argv;
  for (let depth = 0; depth < 4; depth += 1) {
    const shellMultiplexerUnwrap = unwrapKnownShellMultiplexerInvocation(current);
    if (shellMultiplexerUnwrap.kind !== "not-wrapper") {
      return true;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(current);
    if (dispatchUnwrap.kind !== "unwrapped" || dispatchUnwrap.argv.length === 0) {
      return false;
    }
    current = dispatchUnwrap.argv;
  }
  return unwrapKnownShellMultiplexerInvocation(current).kind !== "not-wrapper";
}

function shellWrapperHasStartupFreeReadOnlyInterpreterInfoPayload(params: {
  argv: readonly string[];
  shellPayload: string;
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const startupFreePayload = extractStartupFreeShellWrapperInlineCommand(Array.from(params.argv));
  return (
    startupFreePayload === params.shellPayload &&
    shellPayloadIsTrustedReadOnlyInterpreterInfo({
      shellPayload: params.shellPayload,
      cwd: params.cwd,
      env: params.env,
    })
  );
}

function shellWrapperEnvCanRunStartupScript(env: NodeJS.ProcessEnv | undefined): boolean {
  const source = env ?? process.env;
  return SHELL_STARTUP_ENV_KEYS.some((key) => source[key]?.trim());
}

export function systemRunCanSkipStableScriptBindingFailure(params: {
  argv: readonly string[];
  cwd: string | undefined;
  env?: NodeJS.ProcessEnv;
  shellPayload: string | null;
}): boolean {
  if (params.shellPayload !== null) {
    return (
      !shellWrapperEnvCanRunStartupScript(params.env) &&
      !hasEnvManipulationBeforeShellWrapper(Array.from(params.argv)) &&
      shellWrapperTransportIsTrustedNativeExecutable(params) &&
      shellWrapperHasStartupFreeReadOnlyInterpreterInfoPayload({
        argv: params.argv,
        shellPayload: params.shellPayload,
        cwd: params.cwd,
        env: params.env,
      })
    );
  }
  return commandArgvIsTrustedReadOnlyInterpreterInfo({
    argv: params.argv,
    cwd: params.cwd,
    env: params.env,
    rejectMutableSymlinkPath: true,
  });
}

function unwrapArgvForMutableOperand(argv: string[]): {
  argv: string[];
  baseIndex: number;
  opaqueMultiplexerSeen: boolean;
} {
  let current = argv;
  let baseIndex = 0;
  let opaqueMultiplexerSeen = false;
  while (true) {
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(current);
    if (dispatchUnwrap.kind === "unwrapped") {
      baseIndex += current.length - dispatchUnwrap.argv.length;
      current = dispatchUnwrap.argv;
      continue;
    }
    const shellMultiplexerUnwrap = unwrapKnownShellMultiplexerInvocation(current);
    if (shellMultiplexerUnwrap.kind === "unwrapped") {
      if (OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(shellMultiplexerUnwrap.wrapper)) {
        opaqueMultiplexerSeen = true;
      }
      baseIndex += current.length - shellMultiplexerUnwrap.argv.length;
      current = shellMultiplexerUnwrap.argv;
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(current);
    if (packageManagerUnwrap) {
      baseIndex += current.length - packageManagerUnwrap.length;
      current = packageManagerUnwrap;
      continue;
    }
    return { argv: current, baseIndex, opaqueMultiplexerSeen };
  }
}

export function resolvePosixShellScriptOperandIndex(
  argv: string[],
  executable: string,
): number | null {
  const supportsPlusOptions = POSIX_SHELLS_WITH_PLUS_OPTIONS.has(executable);
  if (
    resolveInlineCommandMatch(argv, POSIX_INLINE_COMMAND_FLAGS, {
      allowCombinedC: true,
      isOptionToken: (token) => isPosixShellOptionToken(token, supportsPlusOptions),
      stopAtFirstNonOption: true,
    }).valueTokenIndex !== null
  ) {
    return null;
  }
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i += 1) {
    const token = readTrimmedArgToken(argv, i);
    if (!token) {
      continue;
    }
    if (token === "-") {
      return null;
    }
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token === "-s") {
      return null;
    }
    if (!afterDoubleDash && isPosixShellOptionToken(token, supportsPlusOptions)) {
      const flag = normalizeOptionFlag(token);
      if (POSIX_SHELL_OPTIONS_WITH_VALUE.has(flag)) {
        if (!token.includes("=")) {
          i += 1;
        }
        continue;
      }
      i += advancePosixInlineOptionScan(token) - 1;
      continue;
    }
    return i;
  }
  return null;
}

function resolveOptionFilteredFileOperandIndex(params: {
  argv: string[];
  startIndex: number;
  cwd: string | undefined;
  optionsWithValue?: ReadonlySet<string>;
}): number | null {
  let afterDoubleDash = false;
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = readTrimmedArgToken(params.argv, i);
    if (!token) {
      continue;
    }
    if (afterDoubleDash) {
      return resolvesToExistingFileSync(token, params.cwd) ? i : null;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return null;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && params.optionsWithValue?.has(token)) {
        i += 1;
      }
      continue;
    }
    return resolvesToExistingFileSync(token, params.cwd) ? i : null;
  }
  return null;
}

function resolveOptionFilteredPositionalIndex(params: {
  argv: string[];
  startIndex: number;
  optionsWithValue?: ReadonlySet<string>;
}): number | null {
  let afterDoubleDash = false;
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = readTrimmedArgToken(params.argv, i);
    if (!token) {
      continue;
    }
    if (afterDoubleDash) {
      return i;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return null;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && params.optionsWithValue?.has(token)) {
        i += 1;
      }
      continue;
    }
    return i;
  }
  return null;
}

function collectExistingFileOperandIndexes(params: {
  argv: string[];
  startIndex: number;
  cwd: string | undefined;
  optionsWithFileValue?: ReadonlySet<string>;
}): FileOperandCollection {
  let afterDoubleDash = false;
  const hits: number[] = [];
  for (let i = params.startIndex; i < params.argv.length; i += 1) {
    const token = readTrimmedArgToken(params.argv, i);
    if (!token) {
      continue;
    }
    if (afterDoubleDash) {
      if (resolvesToExistingFileSync(token, params.cwd)) {
        hits.push(i);
      }
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-") {
      return { hits: [], sawOptionValueFile: false };
    }
    if (token.startsWith("-")) {
      const [flag, inlineValue] = token.split("=", 2);
      if (params.optionsWithFileValue?.has(normalizeLowercaseStringOrEmpty(flag))) {
        if (inlineValue && resolvesToExistingFileSync(inlineValue, params.cwd)) {
          hits.push(i);
          return { hits, sawOptionValueFile: true };
        }
        const nextToken = readTrimmedArgToken(params.argv, i + 1);
        if (!inlineValue && nextToken && resolvesToExistingFileSync(nextToken, params.cwd)) {
          hits.push(i + 1);
          return { hits, sawOptionValueFile: true };
        }
      }
      continue;
    }
    if (resolvesToExistingFileSync(token, params.cwd)) {
      hits.push(i);
    }
  }
  return { hits, sawOptionValueFile: false };
}

function resolveGenericInterpreterScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
  optionsWithFileValue?: ReadonlySet<string>;
}): number | null {
  const collection = collectExistingFileOperandIndexes({
    argv: params.argv,
    startIndex: 1,
    cwd: params.cwd,
    optionsWithFileValue: params.optionsWithFileValue,
  });
  if (collection.sawOptionValueFile) {
    return null;
  }
  return collection.hits.length === 1 ? collection.hits[0] : null;
}

function resolveBunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): number | null {
  const directIndex = resolveOptionFilteredPositionalIndex({
    argv: params.argv,
    startIndex: 1,
    optionsWithValue: BUN_OPTIONS_WITH_VALUE,
  });
  if (directIndex === null) {
    return null;
  }
  const directToken = readTrimmedArgToken(params.argv, directIndex);
  if (directToken === "run") {
    return resolveOptionFilteredFileOperandIndex({
      argv: params.argv,
      startIndex: directIndex + 1,
      cwd: params.cwd,
      optionsWithValue: BUN_OPTIONS_WITH_VALUE,
    });
  }
  if (BUN_SUBCOMMANDS.has(directToken)) {
    return null;
  }
  if (!looksLikePathToken(directToken)) {
    return null;
  }
  return directIndex;
}

function resolveDenoRunScriptOperandIndex(params: {
  argv: string[];
  cwd: string | undefined;
}): number | null {
  if (readTrimmedArgToken(params.argv, 1) !== "run") {
    return null;
  }
  return resolveOptionFilteredFileOperandIndex({
    argv: params.argv,
    startIndex: 2,
    cwd: params.cwd,
    optionsWithValue: DENO_RUN_OPTIONS_WITH_VALUE,
  });
}

function hasRubyUnsafeApprovalFlag(argv: string[]): boolean {
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i += 1) {
    const token = readTrimmedArgToken(argv, i);
    if (!token) {
      continue;
    }
    if (afterDoubleDash) {
      return false;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-I" || token === "-r") {
      return true;
    }
    if (token.startsWith("-I") || token.startsWith("-r")) {
      return true;
    }
    if (RUBY_UNSAFE_APPROVAL_FLAGS.has(normalizeLowercaseStringOrEmpty(token))) {
      return true;
    }
  }
  return false;
}

function hasPerlUnsafeApprovalFlag(argv: string[]): boolean {
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i += 1) {
    const token = readTrimmedArgToken(argv, i);
    if (!token) {
      continue;
    }
    if (afterDoubleDash) {
      return false;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-I" || token === "-M" || token === "-m") {
      return true;
    }
    if (token.startsWith("-I") || token.startsWith("-M") || token.startsWith("-m")) {
      return true;
    }
    if (PERL_UNSAFE_APPROVAL_FLAGS.has(token)) {
      return true;
    }
  }
  return false;
}

function isMutableScriptRunner(executable: string): boolean {
  return (
    GENERIC_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable) ||
    isInterpreterLikeSafeBin(executable)
  );
}

function resolveMutableFileOperandIndex(argv: string[], cwd: string | undefined): number | null {
  if (pnpmInvocationNeedsFailClosedBinding(argv)) {
    return null;
  }
  const unwrapped = unwrapArgvForMutableOperand(argv);
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (!executable) {
    return null;
  }
  if (unwrapped.opaqueMultiplexerSeen || OPAQUE_MUTABLE_SCRIPT_RUNNERS.has(executable)) {
    return null;
  }
  if ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(executable)) {
    const shellIndex = resolvePosixShellScriptOperandIndex(unwrapped.argv, executable);
    return shellIndex === null ? null : unwrapped.baseIndex + shellIndex;
  }
  if (MUTABLE_ARGV1_INTERPRETER_PATTERNS.some((pattern) => pattern.test(executable))) {
    const operand = readTrimmedArgToken(unwrapped.argv, 1);
    if (operand && operand !== "-" && !operand.startsWith("-")) {
      return unwrapped.baseIndex + 1;
    }
  }
  if (executable === "bun") {
    const bunIndex = resolveBunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (bunIndex !== null) {
      return unwrapped.baseIndex + bunIndex;
    }
  }
  if (executable === "deno") {
    const denoIndex = resolveDenoRunScriptOperandIndex({
      argv: unwrapped.argv,
      cwd,
    });
    if (denoIndex !== null) {
      return unwrapped.baseIndex + denoIndex;
    }
  }
  if (executable === "ruby" && hasRubyUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (executable === "perl" && hasPerlUnsafeApprovalFlag(unwrapped.argv)) {
    return null;
  }
  if (!isMutableScriptRunner(executable)) {
    return null;
  }
  const genericIndex = resolveGenericInterpreterScriptOperandIndex({
    argv: unwrapped.argv,
    cwd,
    optionsWithFileValue:
      executable === "node" || executable === "nodejs" ? NODE_OPTIONS_WITH_FILE_VALUE : undefined,
  });
  return genericIndex === null ? null : unwrapped.baseIndex + genericIndex;
}

function shellPayloadNeedsStableBinding(shellCommand: string, cwd: string | undefined): boolean {
  const argv = splitShellArgs(shellCommand);
  if (!argv || argv.length === 0) {
    return false;
  }
  const analysis = analyzeShellCommand({ command: shellCommand, cwd, platform: process.platform });
  if (!analysis.ok) {
    return true;
  }
  const pipelineGroups =
    analysis.chains ?? (analysis.segments.length > 1 ? [analysis.segments] : []);
  if (
    pipelineGroups.some((segments) => shellPipelineFeedsMutableFileIntoInterpreter(segments, cwd))
  ) {
    return true;
  }
  let shellCwdMayHaveChanged = false;
  let shellPathMayHaveChanged = false;
  for (const segment of analysis.segments) {
    const stateMutation = detectShellSegmentStateMutation(segment.argv);
    if (stateMutation.requiresStableBinding) {
      return true;
    }
    if (stateMutation.cwdMayHaveChanged) {
      shellCwdMayHaveChanged = true;
    }
    const pathMayHaveChanged =
      stateMutation.pathMayHaveChanged || segmentPersistentlyMutatesShellPath(segment.argv);
    if (pathMayHaveChanged) {
      shellPathMayHaveChanged = true;
    }
    if (
      (stateMutation.cwdMayHaveChanged && stateMutation.stateMutationOnly) ||
      (pathMayHaveChanged &&
        (stateMutation.stateMutationOnly || segmentOnlyMutatesShellPath(segment.argv)))
    ) {
      if (!shellPayloadSegmentNeedsStableBinding(segment.argv, cwd)) {
        continue;
      }
      return true;
    }
    if (shellCwdMayHaveChanged && shellSegmentRunsRelativePathExecutable(segment.argv)) {
      return true;
    }
    if (
      shellCwdMayHaveChanged &&
      shellPathSearchMayDependOnCwd() &&
      shellSegmentRunsBarePathCommand(segment.argv)
    ) {
      return true;
    }
    if (shellPathMayHaveChanged && shellSegmentRunsBarePathCommand(segment.argv)) {
      return true;
    }
    if (shellPayloadSegmentNeedsStableBinding(segment.argv, cwd)) {
      return true;
    }
  }
  return false;
}

function shellSourceSegmentNeedsStableBinding(argv: readonly string[]): boolean {
  const executable = normalizeExecutableToken(argv[0] ?? "");
  if (executable !== "." && executable !== "source") {
    return false;
  }
  let operandIndex = 1;
  while (operandIndex < argv.length) {
    const token = readTrimmedArgToken(argv, operandIndex);
    if (!token) {
      operandIndex += 1;
      continue;
    }
    if (token === "--") {
      operandIndex += 1;
      break;
    }
    if (executable === "source" && token === "-p") {
      operandIndex += 1;
      continue;
    }
    break;
  }
  return Boolean(readTrimmedArgToken(argv, operandIndex));
}

function shellEvalSegmentNeedsStableBinding(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  if (normalizeExecutableToken(argv[0] ?? "") !== "eval") {
    return false;
  }
  const payload = argv.slice(1).join(" ").trim();
  return payload ? shellPayloadNeedsStableBinding(payload, cwd) : false;
}

function inlineShellSegmentNeedsStableBinding(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const inlineShellCommand = extractShellWrapperInlineCommand(Array.from(argv));
  return inlineShellCommand !== null && shellPayloadNeedsStableBinding(inlineShellCommand, cwd);
}

function shellSegmentReferencesExistingFileOperand(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveShellSegmentCommandArgv(argv);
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

function shellSegmentMayExecuteStdinScript(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveShellSegmentCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (xargsCommand) {
    if (!xargsCommand.readsStdin && xargsCommand.argFile === null) {
      return false;
    }
    if (xargsCommand.unparsed) {
      return true;
    }
    const xargsCommandArgv = resolveShellSegmentCommandArgv(xargsCommand.commandArgv);
    if (commandArgvHasReadOnlyInterpreterInfoShape(xargsCommandArgv)) {
      return false;
    }
    const xargsExecutable = normalizeExecutableToken(xargsCommandArgv[0] ?? "");
    return Boolean(
      xargsExecutable &&
      ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(xargsExecutable) ||
        isMutableScriptRunner(xargsExecutable) ||
        shellSegmentMayExecuteStdinScript(xargsCommandArgv, cwd)),
    );
  }
  if (commandArgvHasReadOnlyInterpreterInfoShape(commandArgv)) {
    return false;
  }
  const executable = normalizeExecutableToken(commandArgv[0] ?? "");
  if (!executable) {
    return false;
  }
  if ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(executable)) {
    return (
      extractShellWrapperInlineCommand(commandArgv) === null &&
      resolvePosixShellScriptOperandIndex(commandArgv, executable) === null
    );
  }
  return (
    isMutableScriptRunner(executable) && resolveMutableFileOperandIndex(commandArgv, cwd) === null
  );
}

function shellSegmentMayExecuteXargsArgFileScript(argv: readonly string[]): boolean {
  const commandArgv = resolveShellSegmentCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (!xargsCommand?.argFile) {
    return false;
  }
  if (xargsCommand.unparsed) {
    return true;
  }
  const xargsCommandArgv = resolveShellSegmentCommandArgv(xargsCommand.commandArgv);
  const xargsExecutable = normalizeExecutableToken(xargsCommandArgv[0] ?? "");
  return Boolean(
    xargsExecutable &&
    ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(xargsExecutable) ||
      isMutableScriptRunner(xargsExecutable) ||
      shellSegmentMayExecuteXargsArgFileScript(xargsCommandArgv)),
  );
}

function shellSegmentReadsXargsStdinIntoUnboundInterpreter(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveShellSegmentCommandArgv(argv);
  const xargsCommand = resolveXargsCommandArgv(commandArgv);
  if (!xargsCommand?.readsStdin) {
    return false;
  }
  if (xargsCommand.unparsed) {
    return true;
  }
  const xargsCommandArgv = resolveShellSegmentCommandArgv(xargsCommand.commandArgv);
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
  return shellSegmentMayExecuteStdinScript(xargsCommandArgv, cwd);
}

function shellPipelineFeedsMutableFileIntoInterpreter(
  segments: ReadonlyArray<{ argv: string[] }>,
  cwd: string | undefined,
): boolean {
  let upstreamFileSeen = false;
  for (const segment of segments) {
    if (shellSegmentReadsXargsStdinIntoUnboundInterpreter(segment.argv, cwd)) {
      return true;
    }
    if (upstreamFileSeen && shellSegmentMayExecuteStdinScript(segment.argv, cwd)) {
      return true;
    }
    upstreamFileSeen =
      upstreamFileSeen || shellSegmentReferencesExistingFileOperand(segment.argv, cwd);
  }
  return false;
}

function shellPayloadSegmentNeedsStableBinding(
  argv: readonly string[],
  cwd: string | undefined,
): boolean {
  const commandArgv = resolveShellSegmentCommandArgv(argv);
  if (
    commandArgvStartsShellControlFlow(commandArgv) ||
    commandArgvHasDynamicCommandToken(commandArgv) ||
    inlineShellSegmentNeedsStableBinding(commandArgv, cwd) ||
    shellEvalSegmentNeedsStableBinding(commandArgv, cwd) ||
    shellSourceSegmentNeedsStableBinding(commandArgv) ||
    shellSegmentMayExecuteXargsArgFileScript(commandArgv) ||
    shellSegmentUsesPathMutationForBareCommand(argv)
  ) {
    return true;
  }
  const snapshot = resolveMutableFileOperandSnapshotSync({
    argv: commandArgv,
    cwd,
    shellCommand: null,
  });
  if (!snapshot.ok) {
    return true;
  }
  if (snapshot.snapshot) {
    return true;
  }
  const firstToken = readTrimmedArgToken(commandArgv, 0);
  if (!resolvesToExistingFileSync(firstToken, cwd)) {
    return false;
  }
  if (!path.isAbsolute(firstToken)) {
    return true;
  }
  const resolvedPath = path.resolve(cwd ?? process.cwd(), firstToken);
  if (pathLooksMutableForShellPayloadSync(resolvedPath)) {
    return true;
  }
  return isLikelyScriptLikePathSync(resolvedPath);
}

function requiresStableInterpreterApprovalBindingWithShellCommand(params: {
  argv: string[];
  shellCommand: string | null;
  cwd: string | undefined;
}): boolean {
  const unwrapped = unwrapArgvForMutableOperand(params.argv);
  if (unwrapped.opaqueMultiplexerSeen) {
    return true;
  }
  if (params.shellCommand !== null) {
    return shellPayloadNeedsStableBinding(params.shellCommand, params.cwd);
  }
  if (
    packageManagerExecInvocationNeedsFailClosedBinding(params.argv) ||
    packageManagerExecInvocationNeedsFailClosedBinding(unwrapped.argv) ||
    pnpmInvocationNeedsFailClosedBinding(params.argv) ||
    pnpmInvocationNeedsFailClosedBinding(unwrapped.argv) ||
    pnpmDlxInvocationNeedsFailClosedBinding(params.argv, params.cwd) ||
    pnpmDlxInvocationNeedsFailClosedBinding(unwrapped.argv, params.cwd)
  ) {
    return true;
  }
  const executable = normalizeExecutableToken(unwrapped.argv[0] ?? "");
  if (!executable) {
    return false;
  }
  if ((POSIX_SHELL_WRAPPERS as ReadonlySet<string>).has(executable)) {
    return false;
  }
  return isMutableScriptRunner(executable);
}

function pnpmInvocationNeedsFailClosedBinding(argv: string[]): boolean {
  return pnpmExecInvocationChangesCwd(argv);
}

function pnpmDlxInvocationNeedsFailClosedBinding(argv: string[], cwd: string | undefined): boolean {
  if (normalizePackageManagerExecToken(argv[0] ?? "") !== "pnpm") {
    return false;
  }

  let idx = 1;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      idx += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (token !== "dlx") {
        return false;
      }
      return pnpmDlxTailNeedsFailClosedBinding(argv.slice(idx + 1), cwd);
    }
    const flag = normalizeOptionFlag(token);
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return true;
  }

  return false;
}

function pnpmDlxTailNeedsFailClosedBinding(argv: string[], cwd: string | undefined): boolean {
  let idx = 0;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      return pnpmDlxTailMayNeedStableBinding(argv.slice(idx + 1), cwd);
    }
    if (!token.startsWith("-")) {
      return pnpmDlxTailMayNeedStableBinding(argv.slice(idx), cwd);
    }
    const flag = normalizeOptionFlag(token);
    if (flag === "-c" || flag === "--shell-mode") {
      return false;
    }
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return true;
  }

  return true;
}

function pnpmDlxTailMayNeedStableBinding(argv: string[], cwd: string | undefined): boolean {
  const snapshot = resolveMutableFileOperandSnapshotSync({
    argv,
    cwd,
    shellCommand: null,
  });
  return snapshot.ok && snapshot.snapshot !== null;
}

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

function assignmentName(
  token: string | undefined,
  allowShellAppendAssignment: boolean,
): string | null {
  const name = allowShellAppendAssignment
    ? shellAssignmentName(token ?? "")
    : envAssignmentName(token ?? "");
  return name?.toUpperCase() ?? null;
}

function tokenAssignsShellPath(
  token: string | undefined,
  allowShellAppendAssignment: boolean,
): boolean {
  return assignmentName(token, allowShellAppendAssignment) === "PATH";
}

function segmentPersistentlyMutatesShellPath(argv: readonly string[]): boolean {
  if (tokenAssignsShellPath(argv[0], true)) {
    return argv.length === 1;
  }
  const command = normalizeExecutableToken(argv[0] ?? "");
  if (!SHELL_PATH_ASSIGNMENT_BUILTINS.has(command)) {
    return false;
  }
  return argv.slice(1).some((token) => tokenAssignsShellPath(token, true));
}

function segmentOnlyMutatesShellPath(argv: readonly string[]): boolean {
  if (tokenAssignsShellPath(argv[0], true)) {
    return argv.length === 1;
  }
  return SHELL_PATH_ASSIGNMENT_BUILTINS.has(normalizeExecutableToken(argv[0] ?? ""));
}

function stripShellAssignmentPrefix(
  argv: readonly string[],
  allowShellAppendAssignment = true,
): string[] {
  let commandIndex = 0;
  while (assignmentName(argv[commandIndex], allowShellAppendAssignment) !== null) {
    commandIndex += 1;
  }
  return Array.from(argv.slice(commandIndex));
}

function stripShellAssignmentPrefixAndTrackPath(
  argv: readonly string[],
  allowShellAppendAssignment = true,
): {
  argv: string[];
  pathAssignmentSeen: boolean;
} {
  let commandIndex = 0;
  let pathAssignmentSeen = false;
  while (assignmentName(argv[commandIndex], allowShellAppendAssignment) !== null) {
    pathAssignmentSeen =
      pathAssignmentSeen || tokenAssignsShellPath(argv[commandIndex], allowShellAppendAssignment);
    commandIndex += 1;
  }
  return {
    argv: Array.from(argv.slice(commandIndex)),
    pathAssignmentSeen,
  };
}

function resolveShellSegmentCommandArgv(argv: readonly string[]): string[] {
  let commandArgv = stripShellAssignmentPrefix(argv);
  for (let depth = 0; depth < 4; depth += 1) {
    const carriedArgv = resolveCarrierCommandArgv(commandArgv, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      commandArgv = stripShellAssignmentPrefix(carriedArgv, false);
      continue;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(commandArgv);
    if (dispatchUnwrap.kind === "unwrapped" && dispatchUnwrap.argv.length > 0) {
      commandArgv = stripShellAssignmentPrefix(dispatchUnwrap.argv, false);
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(commandArgv);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      commandArgv = stripShellAssignmentPrefix(packageManagerUnwrap, false);
      continue;
    }
    return commandArgv;
  }
  return commandArgv;
}

function commandTokenResolvesThroughPath(token: string | undefined): boolean {
  const trimmed = token?.trim();
  return Boolean(
    trimmed && !path.isAbsolute(trimmed) && !trimmed.includes("/") && !trimmed.includes("\\"),
  );
}

function shellPathSearchMayDependOnCwd(pathValue = process.env.PATH): boolean {
  return (pathValue ?? "").split(path.delimiter).some((entry) => !entry || !path.isAbsolute(entry));
}

function commandArgvHasDynamicCommandToken(argv: readonly string[]): boolean {
  const commandToken = stripShellAssignmentPrefix(argv)[0]?.trim();
  return Boolean(commandToken && (commandToken.includes("$") || commandToken.includes("`")));
}

function commandArgvStartsShellControlFlow(argv: readonly string[]): boolean {
  return SHELL_CONTROL_FLOW_COMMANDS.has(normalizeExecutableToken(argv[0] ?? ""));
}

function resolveBarePathCommandArgv(argv: readonly string[]): string[] {
  let commandArgv = stripShellAssignmentPrefix(argv);
  for (let depth = 0; depth < 4; depth += 1) {
    const carriedArgv = resolveCarrierCommandArgv(commandArgv, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      commandArgv = stripShellAssignmentPrefix(carriedArgv, false);
      continue;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(commandArgv);
    if (dispatchUnwrap.kind === "unwrapped" && dispatchUnwrap.argv.length > 0) {
      commandArgv = stripShellAssignmentPrefix(dispatchUnwrap.argv, false);
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(commandArgv);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      commandArgv = stripShellAssignmentPrefix(packageManagerUnwrap, false);
      continue;
    }
    return commandArgv;
  }
  return commandArgv;
}

function commandArgvUsesPathMutationForBareCommand(argv: readonly string[], depth = 0): boolean {
  if (depth > 4) {
    return true;
  }
  let current = Array.from(argv);
  let pathAssignmentSeen = false;
  let allowShellAppendAssignment = true;
  for (let unwrapDepth = 0; unwrapDepth < 4; unwrapDepth += 1) {
    const stripped = stripShellAssignmentPrefixAndTrackPath(current, allowShellAppendAssignment);
    current = stripped.argv;
    pathAssignmentSeen = pathAssignmentSeen || stripped.pathAssignmentSeen;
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
      allowShellAppendAssignment = false;
      continue;
    }
    const carriedArgv = resolveCarrierCommandArgv(current, 0, { includeExec: true });
    if (carriedArgv && carriedArgv.length > 0) {
      current = stripShellAssignmentPrefix(carriedArgv, false);
      allowShellAppendAssignment = false;
      continue;
    }
    const dispatchUnwrap = unwrapKnownDispatchWrapperInvocation(current);
    if (dispatchUnwrap.kind === "unwrapped" && dispatchUnwrap.argv.length > 0) {
      current = stripShellAssignmentPrefix(dispatchUnwrap.argv, false);
      allowShellAppendAssignment = false;
      continue;
    }
    const packageManagerUnwrap = unwrapKnownPackageManagerExecInvocation(current);
    if (packageManagerUnwrap && packageManagerUnwrap.length > 0) {
      current = stripShellAssignmentPrefix(packageManagerUnwrap, false);
      allowShellAppendAssignment = false;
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

function shellSegmentUsesPathMutationForBareCommand(argv: readonly string[]): boolean {
  return commandArgvUsesPathMutationForBareCommand(argv);
}

function shellPayloadRunsBarePathCommand(shellCommand: string, depth = 0): boolean {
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
  return analysis.segments.some((segment) =>
    shellSegmentRunsBarePathCommand(segment.argv, depth + 1),
  );
}

function shellSegmentRunsBarePathCommand(argv: readonly string[], depth = 0): boolean {
  const inlineShellCommand = extractShellWrapperInlineCommand(Array.from(argv));
  if (inlineShellCommand !== null) {
    return shellPayloadRunsBarePathCommand(inlineShellCommand, depth + 1);
  }
  return commandTokenResolvesThroughPath(resolveBarePathCommandArgv(argv)[0]);
}

function shellPayloadRunsRelativePathExecutable(shellCommand: string, depth = 0): boolean {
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
  return analysis.segments.some((segment) =>
    shellSegmentRunsRelativePathExecutable(segment.argv, depth + 1),
  );
}

function shellSegmentRunsRelativePathExecutable(argv: readonly string[], depth = 0): boolean {
  const inlineShellCommand = extractShellWrapperInlineCommand(Array.from(argv));
  if (inlineShellCommand !== null) {
    return shellPayloadRunsRelativePathExecutable(inlineShellCommand, depth + 1);
  }
  const commandArgv = resolveShellSegmentCommandArgv(argv);
  const executable = readTrimmedArgToken(commandArgv, 0);
  return Boolean(executable && looksLikePathToken(executable) && !path.isAbsolute(executable));
}

export function resolveMutableFileOperandSnapshotSync(params: {
  argv: string[];
  cwd: string | undefined;
  shellCommand: string | null;
}): { ok: true; snapshot: SystemRunApprovalFileOperand | null } | { ok: false; message: string } {
  const argvIndex = resolveMutableFileOperandIndex(params.argv, params.cwd);
  if (argvIndex === null) {
    if (
      requiresStableInterpreterApprovalBindingWithShellCommand({
        argv: params.argv,
        shellCommand: params.shellCommand,
        cwd: params.cwd,
      })
    ) {
      return {
        ok: false,
        message: APPROVAL_SCRIPT_OPERAND_UNSAFE_BINDING_DENIED_MESSAGE,
      };
    }
    return { ok: true, snapshot: null };
  }
  const rawOperand = readTrimmedArgToken(params.argv, argvIndex);
  if (!rawOperand) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable script operand",
    };
  }
  const resolvedPath = path.resolve(params.cwd ?? process.cwd(), rawOperand);
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(resolvedPath);
    stat = fs.statSync(realPath);
  } catch {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires an existing script operand",
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a file script operand",
    };
  }
  return {
    ok: true,
    snapshot: {
      argvIndex,
      path: realPath,
      sha256: hashFileContentsSync(realPath),
    },
  };
}

function resolveCanonicalApprovalCwdSync(cwd: string):
  | {
      ok: true;
      snapshot: ApprovedCwdSnapshot;
    }
  | { ok: false; message: string } {
  const requestedCwd = path.resolve(cwd);
  let cwdLstat: fs.Stats;
  let cwdStat: fs.Stats;
  let cwdReal: string;
  let cwdRealStat: fs.Stats;
  try {
    cwdLstat = fs.lstatSync(requestedCwd);
    cwdStat = fs.statSync(requestedCwd);
    cwdReal = fs.realpathSync(requestedCwd);
    cwdRealStat = fs.statSync(cwdReal);
  } catch {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires an existing canonical cwd",
    };
  }
  if (!cwdStat.isDirectory()) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires cwd to be a directory",
    };
  }
  if (hasMutableSymlinkPathComponentSync(requestedCwd)) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires canonical cwd (no symlink path components)",
    };
  }
  if (cwdLstat.isSymbolicLink()) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires canonical cwd (no symlink cwd)",
    };
  }
  if (
    !sameFileIdentity(cwdStat, cwdLstat) ||
    !sameFileIdentity(cwdStat, cwdRealStat) ||
    !sameFileIdentity(cwdLstat, cwdRealStat)
  ) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval cwd identity mismatch",
    };
  }
  return {
    ok: true,
    snapshot: {
      cwd: cwdReal,
      stat: cwdStat,
    },
  };
}

export function revalidateApprovedCwdSnapshot(params: { snapshot: ApprovedCwdSnapshot }): boolean {
  const current = resolveCanonicalApprovalCwdSync(params.snapshot.cwd);
  if (!current.ok) {
    return false;
  }
  return sameFileIdentity(params.snapshot.stat, current.snapshot.stat);
}

export function revalidateApprovedMutableFileOperand(params: {
  snapshot: SystemRunApprovalFileOperand;
  argv: string[];
  cwd: string | undefined;
}): boolean {
  const operand = params.argv[params.snapshot.argvIndex]?.trim();
  if (!operand) {
    return false;
  }
  const resolvedPath = path.resolve(params.cwd ?? process.cwd(), operand);
  let realPath: string;
  try {
    realPath = fs.realpathSync(resolvedPath);
  } catch {
    return false;
  }
  if (realPath !== params.snapshot.path) {
    return false;
  }
  try {
    return hashFileContentsSync(realPath) === params.snapshot.sha256;
  } catch {
    return false;
  }
}

export function hardenApprovedExecutionPaths(params: {
  approvedByAsk: boolean;
  argv: string[];
  shellCommand: string | null;
  cwd: string | undefined;
}):
  | {
      ok: true;
      argv: string[];
      argvChanged: boolean;
      cwd: string | undefined;
      approvedCwdSnapshot: ApprovedCwdSnapshot | undefined;
    }
  | { ok: false; message: string } {
  if (!params.approvedByAsk) {
    return {
      ok: true,
      argv: params.argv,
      argvChanged: false,
      cwd: params.cwd,
      approvedCwdSnapshot: undefined,
    };
  }

  let hardenedCwd = params.cwd;
  let approvedCwdSnapshot: ApprovedCwdSnapshot | undefined;
  if (hardenedCwd) {
    const canonicalCwd = resolveCanonicalApprovalCwdSync(hardenedCwd);
    if (!canonicalCwd.ok) {
      return canonicalCwd;
    }
    hardenedCwd = canonicalCwd.snapshot.cwd;
    approvedCwdSnapshot = canonicalCwd.snapshot;
  }

  if (params.argv.length === 0) {
    return {
      ok: true,
      argv: params.argv,
      argvChanged: false,
      cwd: hardenedCwd,
      approvedCwdSnapshot,
    };
  }

  const resolution = resolveCommandResolutionFromArgv(params.argv, hardenedCwd);
  if (
    !shouldPinExecutableForApproval({
      shellCommand: params.shellCommand,
      wrapperChain: resolution?.wrapperChain,
    })
  ) {
    // Preserve wrapper semantics for approval-based execution. Pinning the
    // effective executable while keeping wrapper argv shape can shift positional
    // arguments and execute a different command than approved.
    return {
      ok: true,
      argv: params.argv,
      argvChanged: false,
      cwd: hardenedCwd,
      approvedCwdSnapshot,
    };
  }

  const pinnedExecutable =
    resolution?.execution.resolvedRealPath ?? resolution?.execution.resolvedPath;
  if (!pinnedExecutable) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a stable executable path",
    };
  }

  if (pinnedExecutable === params.argv[0]) {
    return {
      ok: true,
      argv: params.argv,
      argvChanged: false,
      cwd: hardenedCwd,
      approvedCwdSnapshot,
    };
  }

  const argv = [...params.argv];
  argv[0] = pinnedExecutable;
  return {
    ok: true,
    argv,
    argvChanged: true,
    cwd: hardenedCwd,
    approvedCwdSnapshot,
  };
}

export function buildSystemRunApprovalPlan(params: {
  command?: unknown;
  rawCommand?: unknown;
  cwd?: unknown;
  agentId?: unknown;
  sessionKey?: unknown;
}): { ok: true; plan: SystemRunApprovalPlan } | { ok: false; message: string } {
  const command = resolveSystemRunCommandRequest({
    command: params.command,
    rawCommand: params.rawCommand,
  });
  if (!command.ok) {
    return { ok: false, message: command.message };
  }
  if (command.argv.length === 0) {
    return { ok: false, message: "command required" };
  }
  if (command.shellPayload === null && isBlockedShellWrapperCommand(command.argv)) {
    return {
      ok: false,
      message: APPROVAL_SCRIPT_OPERAND_UNSAFE_BINDING_DENIED_MESSAGE,
    };
  }
  const hardening = hardenApprovedExecutionPaths({
    approvedByAsk: true,
    argv: command.argv,
    shellCommand: command.shellPayload,
    cwd: normalizeNullableString(params.cwd) ?? undefined,
  });
  if (!hardening.ok) {
    return { ok: false, message: hardening.message };
  }
  const commandText = formatExecCommand(hardening.argv);
  const commandPreview =
    command.previewText?.trim() && command.previewText.trim() !== commandText
      ? command.previewText.trim()
      : null;
  const mutableFileOperand = resolveMutableFileOperandSnapshotSync({
    argv: hardening.argv,
    cwd: hardening.cwd,
    shellCommand: command.shellPayload,
  });
  if (!mutableFileOperand.ok) {
    if (
      systemRunCanSkipStableScriptBindingFailure({
        argv: hardening.argv,
        cwd: hardening.cwd,
        shellPayload: command.shellPayload,
      })
    ) {
      return {
        ok: true,
        plan: {
          argv: hardening.argv,
          cwd: hardening.cwd ?? null,
          commandText,
          commandPreview,
          agentId: normalizeNullableString(params.agentId),
          sessionKey: normalizeNullableString(params.sessionKey),
          mutableFileOperand: undefined,
        },
      };
    }
    return { ok: false, message: mutableFileOperand.message };
  }
  if (
    mutableFileOperand.snapshot === null &&
    command.shellPayload !== null &&
    shellPayloadHasUnquotedCommentOrLineBreak(command.shellPayload)
  ) {
    return {
      ok: false,
      message: APPROVAL_SCRIPT_OPERAND_UNSAFE_BINDING_DENIED_MESSAGE,
    };
  }
  return {
    ok: true,
    plan: {
      argv: hardening.argv,
      cwd: hardening.cwd ?? null,
      commandText,
      commandPreview,
      agentId: normalizeNullableString(params.agentId),
      sessionKey: normalizeNullableString(params.sessionKey),
      mutableFileOperand: mutableFileOperand.snapshot ?? undefined,
    },
  };
}
