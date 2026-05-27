import { describe, expect, it } from "vitest";
import { resolveXargsCommandArgv } from "./xargs-command.js";

describe("resolveXargsCommandArgv", () => {
  it("fails closed for replacement-mode xargs commands", () => {
    for (const argv of [
      ["xargs", "-I{}", "node", "--require", "{}", "safe.js"],
      ["xargs", "-I", "{}", "node", "--require", "{}", "safe.js"],
      ["xargs", "-J{}", "node", "--require", "{}", "safe.js"],
      ["xargs", "-i{}", "node", "--require", "{}", "safe.js"],
      ["xargs", "--replace={}", "node", "--require", "{}", "safe.js"],
      ["xargs", "--replace", "node", "--require", "{}", "safe.js"],
    ]) {
      expect(resolveXargsCommandArgv(argv)).toMatchObject({
        commandArgv: [],
        readsStdin: true,
        unparsed: true,
      });
    }
  });

  it("keeps earlier arg-file state when replacement mode appears later", () => {
    expect(
      resolveXargsCommandArgv(["xargs", "-a", "args.txt", "-I{}", "node", "--require", "{}"]),
    ).toMatchObject({
      argFile: "args.txt",
      readsStdin: false,
      unparsed: true,
    });
  });
});
