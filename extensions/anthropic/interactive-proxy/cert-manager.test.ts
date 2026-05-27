import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveInteractiveProxyStateDir } from "./cert-manager.js";

// resolveInteractiveProxyStateDir is the state-dir resolver used to decide
// where the per-user proxy CA + leaf key cache lands. It must mirror
// src/utils.ts:resolveConfigDir so an operator who runs the gateway with
// OPENCLAW_STATE_DIR also sees the cert cache land under that root —
// keeping per-profile / multi-instance state-dir isolation working for
// security-sensitive signing material. Tested inline here because the
// wrapper child can't import src/utils.ts at runtime; the resolver is
// duplicated and these tests lock the behaviour in.
describe("resolveInteractiveProxyStateDir", () => {
  it("returns homedir()/.openclaw when OPENCLAW_STATE_DIR is unset", () => {
    expect(resolveInteractiveProxyStateDir({})).toBe(join(homedir(), ".openclaw"));
  });

  it("returns homedir()/.openclaw when OPENCLAW_STATE_DIR is an empty string", () => {
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: "" })).toBe(
      join(homedir(), ".openclaw"),
    );
  });

  it("returns homedir()/.openclaw when OPENCLAW_STATE_DIR is whitespace-only", () => {
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: "   " })).toBe(
      join(homedir(), ".openclaw"),
    );
  });

  it("honours an absolute OPENCLAW_STATE_DIR override verbatim", () => {
    const abs = process.platform === "win32" ? "D:\\openclaw-state" : "/var/lib/openclaw-state";
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: abs })).toBe(abs);
  });

  it("expands `~` to homedir()", () => {
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: "~" })).toBe(homedir());
  });

  it("expands `~/Documents/openclaw` to homedir()/Documents/openclaw", () => {
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: "~/Documents/openclaw" })).toBe(
      join(homedir(), "Documents/openclaw"),
    );
  });

  it("resolves a relative OPENCLAW_STATE_DIR against cwd, mirroring resolveConfigDir", () => {
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_STATE_DIR: "relative/state-dir" })).toBe(
      resolve("relative/state-dir"),
    );
  });

  // P1 fix: mirror resolveConfigDir's OPENCLAW_CONFIG_PATH fallback so users who
  // isolate OpenClaw with a custom config path get the proxy CA/keys under that
  // profile's dir, not ~/.openclaw.
  it("falls back to dirname(OPENCLAW_CONFIG_PATH) when OPENCLAW_STATE_DIR is unset", () => {
    const cfg =
      process.platform === "win32" ? "D:\\iso\\profile\\config.json5" : "/iso/profile/config.json5";
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_CONFIG_PATH: cfg })).toBe(dirname(cfg));
  });

  it("expands `~` in OPENCLAW_CONFIG_PATH before taking its dirname", () => {
    expect(
      resolveInteractiveProxyStateDir({ OPENCLAW_CONFIG_PATH: "~/iso/profile/config.json5" }),
    ).toBe(join(homedir(), "iso/profile"));
  });

  it("prefers OPENCLAW_STATE_DIR over OPENCLAW_CONFIG_PATH", () => {
    const abs = process.platform === "win32" ? "D:\\state" : "/state";
    expect(
      resolveInteractiveProxyStateDir({
        OPENCLAW_STATE_DIR: abs,
        OPENCLAW_CONFIG_PATH: "/iso/profile/config.json5",
      }),
    ).toBe(abs);
  });

  it("honours OPENCLAW_HOME for the default and `~` expansion", () => {
    const altHome = process.platform === "win32" ? "D:\\alt-home" : "/alt-home";
    expect(resolveInteractiveProxyStateDir({ OPENCLAW_HOME: altHome })).toBe(
      join(altHome, ".openclaw"),
    );
    expect(
      resolveInteractiveProxyStateDir({ OPENCLAW_HOME: altHome, OPENCLAW_STATE_DIR: "~/s" }),
    ).toBe(join(altHome, "s"));
  });
});
