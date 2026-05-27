import { normalizeNullableString } from "../shared/string-coerce.js";
import { normalizeExecutableToken } from "./exec-wrapper-resolution.js";

const NPM_EXEC_OPTIONS_WITH_VALUE = new Set([
  "--cache",
  "--package",
  "--prefix",
  "--script-shell",
  "--userconfig",
  "--workspace",
  "-p",
  "-w",
]);

const NPM_EXEC_FLAG_OPTIONS = new Set([
  "--no",
  "--quiet",
  "--ws",
  "--workspaces",
  "--yes",
  "-q",
  "-y",
]);

const NPM_WORKSPACE_OPTIONS = new Set(["--workspace", "--workspaces", "--ws", "-w"]);

export function pnpmOptionChangesExecCwd(token: string): boolean {
  const flag = normalizeOptionFlag(token);
  return (
    token === "-C" ||
    token.startsWith("-C=") ||
    (token.startsWith("-C") && token.length > 2) ||
    token === "-F" ||
    token.startsWith("-F=") ||
    (token.startsWith("-F") && token.length > 2) ||
    flag === "--dir" ||
    flag === "--filter" ||
    flag === "--workspace-root" ||
    flag === "--recursive" ||
    token === "-w" ||
    token === "-r"
  );
}

export function pnpmExecInvocationChangesCwd(argv: readonly string[]): boolean {
  if (normalizePackageManagerExecToken(argv[0] ?? "") !== "pnpm") {
    return false;
  }

  let cwdOptionSeen = false;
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
      return (token === "exec" || token === "node" || token === "dlx") && cwdOptionSeen;
    }
    const flag = normalizeOptionFlag(token);
    if (pnpmOptionChangesExecCwd(token)) {
      cwdOptionSeen = true;
      idx += pnpmOptionConsumesNextValue(token) ? 2 : 1;
      continue;
    }
    if (PNPM_SHELL_MODE_FLAGS.has(flag)) {
      idx += 1;
      continue;
    }
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return false;
  }
  return false;
}

function pnpmOptionConsumesNextValue(token: string): boolean {
  const flag = normalizeOptionFlag(token);
  if (flag === "--workspace-root" || flag === "--recursive" || token === "-w" || token === "-r") {
    return false;
  }
  if (
    (token.startsWith("-C") || token.startsWith("-F")) &&
    token.length > 2 &&
    !token.startsWith("-C=") &&
    !token.startsWith("-F=")
  ) {
    return false;
  }
  return !token.includes("=");
}

export const PNPM_OPTIONS_WITH_VALUE = new Set([
  "--config",
  "--dir",
  "--filter",
  "--reporter",
  "--stream",
  "--test-pattern",
  "--workspace-concurrency",
  "-f",
]);

export const PNPM_SHELL_MODE_FLAGS = new Set(["--shell-mode", "-c"]);

export const PNPM_FLAG_OPTIONS = new Set([
  "--aggregate-output",
  "--color",
  "--parallel",
  "--recursive",
  "--silent",
  "--workspace-root",
  "-r",
  "-s",
  "-w",
]);

export const PNPM_DLX_OPTIONS_WITH_VALUE = new Set(["--allow-build", "--package", "-p"]);

function normalizeOptionFlag(token: string): string {
  return token.split("=", 1)[0]?.toLowerCase() ?? "";
}

function readTrimmedArgToken(argv: readonly string[], index: number): string {
  return normalizeNullableString(argv[index]) ?? "";
}

export function normalizePackageManagerExecToken(token: string): string {
  const normalized = normalizeExecutableToken(token);
  if (!normalized) {
    return normalized;
  }
  // Approval binding only promises best-effort recovery of the effective runtime
  // command for common package-manager shims; it is not full package-manager semantics.
  return normalized.replace(/\.(?:c|m)?js$/i, "");
}

type PackageManagerExecResolution =
  | { kind: "none" }
  | { kind: "opaque" }
  | { kind: "unwrapped"; argv: string[] };

const NO_PACKAGE_MANAGER_EXEC: PackageManagerExecResolution = { kind: "none" };
const OPAQUE_PACKAGE_MANAGER_EXEC: PackageManagerExecResolution = { kind: "opaque" };

export function unwrapKnownPackageManagerExecInvocation(argv: string[]): string[] | null {
  const resolution = resolveKnownPackageManagerExecInvocation(argv);
  return resolution.kind === "unwrapped" ? resolution.argv : null;
}

export function packageManagerExecInvocationNeedsFailClosedBinding(argv: string[]): boolean {
  return resolveKnownPackageManagerExecInvocation(argv).kind === "opaque";
}

function resolveKnownPackageManagerExecInvocation(argv: string[]): PackageManagerExecResolution {
  const executable = normalizePackageManagerExecToken(argv[0] ?? "");
  switch (executable) {
    case "npm":
      return resolveNpmExecInvocation(argv);
    case "npx":
    case "bunx":
      return resolveDirectPackageExecInvocation(argv);
    case "pnpm":
      return resolvePnpmExecInvocation(argv);
    default:
      return NO_PACKAGE_MANAGER_EXEC;
  }
}

function unwrapResult(argv: string[] | null): PackageManagerExecResolution {
  return argv && argv.length > 0 ? { kind: "unwrapped", argv } : OPAQUE_PACKAGE_MANAGER_EXEC;
}

function resolvePnpmExecTail(argv: string[]): PackageManagerExecResolution {
  let idx = 0;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      return unwrapResult(argv.slice(idx + 1));
    }
    if (!token.startsWith("-")) {
      return unwrapResult(argv.slice(idx));
    }
    const flag = normalizeOptionFlag(token);
    if (pnpmOptionChangesExecCwd(token) || PNPM_SHELL_MODE_FLAGS.has(flag)) {
      return OPAQUE_PACKAGE_MANAGER_EXEC;
    }
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return unwrapResult(argv.slice(idx));
  }
  return OPAQUE_PACKAGE_MANAGER_EXEC;
}

function remainingTokensContainNpmExec(argv: readonly string[], startIndex: number): boolean {
  return argv.slice(startIndex).some((token) => token.trim() === "exec");
}

function resolvePnpmExecInvocation(argv: string[]): PackageManagerExecResolution {
  let idx = 1;
  let cwdOptionSeen = false;
  let shellModeSeen = false;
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
      if (token === "exec") {
        if (cwdOptionSeen || shellModeSeen) {
          return OPAQUE_PACKAGE_MANAGER_EXEC;
        }
        if (idx + 1 >= argv.length) {
          return OPAQUE_PACKAGE_MANAGER_EXEC;
        }
        return resolvePnpmExecTail(argv.slice(idx + 1));
      }
      if (token === "dlx") {
        if (cwdOptionSeen || shellModeSeen) {
          return OPAQUE_PACKAGE_MANAGER_EXEC;
        }
        return resolvePnpmDlxInvocation(argv.slice(idx + 1));
      }
      if (token === "node") {
        if (cwdOptionSeen || shellModeSeen) {
          return OPAQUE_PACKAGE_MANAGER_EXEC;
        }
        const tail = argv.slice(idx + 1);
        const normalizedTail = tail[0] === "--" ? tail.slice(1) : tail;
        return unwrapResult(["node", ...normalizedTail]);
      }
      return NO_PACKAGE_MANAGER_EXEC;
    }
    const flag = normalizeOptionFlag(token);
    if (pnpmOptionChangesExecCwd(token)) {
      cwdOptionSeen = true;
      idx += pnpmOptionConsumesNextValue(token) ? 2 : 1;
      continue;
    }
    if (PNPM_SHELL_MODE_FLAGS.has(flag)) {
      shellModeSeen = true;
      idx += 1;
      continue;
    }
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return NO_PACKAGE_MANAGER_EXEC;
  }
  return NO_PACKAGE_MANAGER_EXEC;
}

function resolvePnpmDlxInvocation(argv: string[]): PackageManagerExecResolution {
  let idx = 0;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      const tail = argv.slice(idx + 1);
      return unwrapResult(tail.length > 0 ? tail : null);
    }
    if (!token.startsWith("-")) {
      // Once dlx-specific flags are stripped, the first positional token is the
      // package binary pnpm will execute inside the temporary environment.
      return unwrapResult(argv.slice(idx));
    }
    const flag = normalizeOptionFlag(token);
    if (PNPM_SHELL_MODE_FLAGS.has(flag)) {
      return OPAQUE_PACKAGE_MANAGER_EXEC;
    }
    if (PNPM_OPTIONS_WITH_VALUE.has(flag) || PNPM_DLX_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (PNPM_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return OPAQUE_PACKAGE_MANAGER_EXEC;
  }
  return NO_PACKAGE_MANAGER_EXEC;
}

function resolveDirectPackageExecInvocation(argv: string[]): PackageManagerExecResolution {
  let idx = 1;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (token === "--") {
      const tail = argv.slice(idx + 1);
      return unwrapResult(tail.length > 0 ? tail : null);
    }
    if (!token.startsWith("-")) {
      return unwrapResult(argv.slice(idx));
    }
    const flag = normalizeOptionFlag(token);
    if (NPM_WORKSPACE_OPTIONS.has(flag)) {
      return OPAQUE_PACKAGE_MANAGER_EXEC;
    }
    if (flag === "-c" || flag === "--call") {
      return OPAQUE_PACKAGE_MANAGER_EXEC;
    }
    if (NPM_EXEC_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (NPM_EXEC_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return OPAQUE_PACKAGE_MANAGER_EXEC;
  }
  return NO_PACKAGE_MANAGER_EXEC;
}

function resolveNpmExecInvocation(argv: string[]): PackageManagerExecResolution {
  let idx = 1;
  let workspaceOptionSeen = false;
  while (idx < argv.length) {
    const token = readTrimmedArgToken(argv, idx);
    if (!token) {
      idx += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      if (token !== "exec") {
        return NO_PACKAGE_MANAGER_EXEC;
      }
      if (workspaceOptionSeen) {
        return OPAQUE_PACKAGE_MANAGER_EXEC;
      }
      idx += 1;
      break;
    }
    const flag = normalizeOptionFlag(token);
    if (NPM_WORKSPACE_OPTIONS.has(flag)) {
      workspaceOptionSeen = true;
    }
    if (NPM_EXEC_OPTIONS_WITH_VALUE.has(flag)) {
      idx += token.includes("=") ? 1 : 2;
      continue;
    }
    if (NPM_EXEC_FLAG_OPTIONS.has(flag)) {
      idx += 1;
      continue;
    }
    return remainingTokensContainNpmExec(argv, idx + 1)
      ? OPAQUE_PACKAGE_MANAGER_EXEC
      : NO_PACKAGE_MANAGER_EXEC;
  }
  if (idx >= argv.length) {
    return OPAQUE_PACKAGE_MANAGER_EXEC;
  }
  const tail = argv.slice(idx);
  if (tail[0] === "--") {
    return unwrapResult(tail.length > 1 ? tail.slice(1) : null);
  }
  return resolveDirectPackageExecInvocation(["npx", ...tail]);
}
