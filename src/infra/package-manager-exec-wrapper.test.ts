import { describe, expect, it } from "vitest";
import {
  packageManagerExecInvocationNeedsFailClosedBinding,
  pnpmExecInvocationChangesCwd,
  unwrapKnownPackageManagerExecInvocation,
} from "./package-manager-exec-wrapper.js";

describe("unwrapKnownPackageManagerExecInvocation", () => {
  it("unwraps pnpm exec after short value options", () => {
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-F", "app", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-C", "sub", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-Csub", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--filter", "app", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-Fapp", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--dir", "sub", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-w", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation([
        "pnpm",
        "--workspace-root",
        "exec",
        "tsx",
        "run.ts",
      ]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-r", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--recursive", "exec", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation([
        "pnpm",
        "--reporter",
        "silent",
        "exec",
        "tsx",
        "run.ts",
      ]),
    ).toEqual(["tsx", "run.ts"]);
  });

  it("does not unwrap pnpm node when pnpm changes cwd", () => {
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-C", "sub", "node", "run.js"]),
    ).toBeNull();
    expect(unwrapKnownPackageManagerExecInvocation(["pnpm", "-Csub", "node", "run.js"])).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--dir", "sub", "node", "run.js"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--dir=sub", "node", "run.js"]),
    ).toBeNull();
  });

  it("does not unwrap pnpm dlx when pnpm changes cwd", () => {
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-C", "sub", "dlx", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "-Csub", "dlx", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--dir", "sub", "dlx", "tsx", "run.ts"]),
    ).toBeNull();
    expect(
      unwrapKnownPackageManagerExecInvocation(["pnpm", "--dir=sub", "dlx", "tsx", "run.ts"]),
    ).toBeNull();
  });
});

describe("pnpmExecInvocationChangesCwd", () => {
  it("detects pnpm modes that run from workspace-selected cwd", () => {
    expect(pnpmExecInvocationChangesCwd(["pnpm", "-w", "exec", "tsx", "run.ts"])).toBe(true);
    expect(
      pnpmExecInvocationChangesCwd(["pnpm", "--workspace-root", "exec", "tsx", "run.ts"]),
    ).toBe(true);
    expect(pnpmExecInvocationChangesCwd(["pnpm", "-r", "exec", "tsx", "run.ts"])).toBe(true);
    expect(pnpmExecInvocationChangesCwd(["pnpm", "--recursive", "exec", "tsx", "run.ts"])).toBe(
      true,
    );
    expect(pnpmExecInvocationChangesCwd(["pnpm", "-C", "sub", "dlx", "tsx", "run.ts"])).toBe(true);
    expect(pnpmExecInvocationChangesCwd(["pnpm", "--dir=sub", "dlx", "tsx", "run.ts"])).toBe(true);
    expect(pnpmExecInvocationChangesCwd(["pnpm", "--reporter", "silent", "exec", "tsx"])).toBe(
      false,
    );
  });
});

describe("packageManagerExecInvocationNeedsFailClosedBinding", () => {
  it("fails closed for pnpm exec shell-mode", () => {
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding(["pnpm", "-c", "exec", "node run.js"]),
    ).toBe(true);
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding([
        "pnpm",
        "exec",
        "--shell-mode",
        "node run.js",
      ]),
    ).toBe(true);
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding(["pnpm", "exec", "-c", "node run.js"]),
    ).toBe(true);
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding([
        "pnpm",
        "--shell-mode",
        "exec",
        "node run.js",
      ]),
    ).toBe(true);
  });

  it("fails closed for npm exec after unparsed global options", () => {
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding([
        "npm",
        "--registry=https://registry.npmjs.org",
        "exec",
        "--",
        "tsx",
        "run.ts",
      ]),
    ).toBe(true);
    expect(
      packageManagerExecInvocationNeedsFailClosedBinding([
        "npm",
        "--registry",
        "https://registry.npmjs.org",
        "exec",
        "--",
        "tsx",
        "run.ts",
      ]),
    ).toBe(true);
  });
});
