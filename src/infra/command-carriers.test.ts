import { describe, expect, it } from "vitest";
import {
  envInvocationChangesPath,
  isEnvAssignmentToken,
  parseEnvInvocationPrelude,
  shellAssignmentName,
} from "./command-carriers.js";

describe("shell assignment helpers", () => {
  it("recognizes shell append assignments without treating them as env assignments", () => {
    expect(shellAssignmentName("PATH+=:.")).toBe("PATH");
    expect(isEnvAssignmentToken("PATH+=:.")).toBe(false);
  });
});

describe("envInvocationChangesPath", () => {
  it("detects env path lookup changes from direct and split-string forms", () => {
    expect(envInvocationChangesPath(["env", "PATH=.", "run"])).toBe(true);
    expect(envInvocationChangesPath(["env", "-P", ".", "run"])).toBe(true);
    expect(envInvocationChangesPath(["env", "-P.", "run"])).toBe(true);
    expect(envInvocationChangesPath(["env", "-S", "-i PATH=. run"])).toBe(true);
    expect(envInvocationChangesPath(["env", "-S", "FOO=bar", "PATH=.", "run"])).toBe(true);
  });

  it("keeps split-string path mutations after env option processing", () => {
    expect(parseEnvInvocationPrelude(["env", "-S", "-i PATH=. FOO=bar run"])).toMatchObject({
      assignmentKeys: [],
      splitArgv: ["run"],
      pathMutation: true,
    });
  });

  it("does not mark unrelated env modifiers as path mutations", () => {
    expect(envInvocationChangesPath(["env", "-i", "FOO=bar", "run"])).toBe(false);
    expect(envInvocationChangesPath(["env", "-S", "-i FOO=bar run"])).toBe(false);
  });
});
