import { describe, expect, it } from "vitest";
import {
  commandArgvLooksLikeMutableScriptInvocation,
  shellPayloadLooksLikeMutableScriptInvocation,
} from "./mutable-script-invocation-detection.js";

describe("mutable script invocation detection", () => {
  it("detects shell PATH append assignments before bare commands", () => {
    expect(commandArgvLooksLikeMutableScriptInvocation(["PATH+=:.", "run"])).toBe(true);
    expect(shellPayloadLooksLikeMutableScriptInvocation("PATH+=:. run")).toBe(true);
  });

  it("does not treat env PATH+ variables as shell PATH append assignments", () => {
    expect(commandArgvLooksLikeMutableScriptInvocation(["env", "PATH+=:.", "run"])).toBe(false);
    expect(shellPayloadLooksLikeMutableScriptInvocation("env PATH+=:. run")).toBe(false);
  });

  it("detects pnpm exec scripts after short value options", () => {
    expect(
      commandArgvLooksLikeMutableScriptInvocation(["pnpm", "-F", "app", "exec", "tsx", "run.ts"]),
    ).toBe(true);
    expect(
      commandArgvLooksLikeMutableScriptInvocation(["pnpm", "-C", "sub", "exec", "tsx", "run.ts"]),
    ).toBe(true);
    expect(
      commandArgvLooksLikeMutableScriptInvocation(["pnpm", "-Csub", "exec", "tsx", "run.ts"]),
    ).toBe(true);
    expect(
      commandArgvLooksLikeMutableScriptInvocation(["pnpm", "-Fapp", "exec", "tsx", "run.ts"]),
    ).toBe(true);
  });

  it("fails closed for opaque package-manager exec forms", () => {
    for (const argv of [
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
      expect(commandArgvLooksLikeMutableScriptInvocation(argv)).toBe(true);
    }
  });
});
