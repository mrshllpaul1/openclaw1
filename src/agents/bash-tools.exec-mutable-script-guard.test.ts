import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  commandRequiresMutableScriptApproval,
  resolveMutableScriptApprovalBindings,
} from "./bash-tools.exec-mutable-script-guard.js";

function withCwdChangedScriptFixture<T>(run: (tmp: string) => T): T {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-mutable-script-guard-"));
  try {
    const otherDir = path.join(tmp, "other");
    fs.mkdirSync(otherDir);
    fs.writeFileSync(path.join(otherDir, "run"), "echo other\n");
    fs.chmodSync(path.join(otherDir, "run"), 0o755);
    fs.writeFileSync(path.join(otherDir, "run.sh"), "#!/bin/sh\necho other\n");
    return run(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function requiresApprovalAfterCwdChange(tmp: string, payload: string): boolean {
  return commandRequiresMutableScriptApproval({
    cwd: tmp,
    segments: [
      { raw: "cd other", argv: ["cd", "other"] },
      { raw: `sh -c ${payload}`, argv: ["sh", "-c", payload] },
    ],
  });
}

function requiresApprovalForDirectSegmentAfterCwdChange(tmp: string, argv: string[]): boolean {
  return commandRequiresMutableScriptApproval({
    cwd: tmp,
    segments: [
      { raw: "cd other", argv: ["cd", "other"] },
      { raw: argv.join(" "), argv },
    ],
  });
}

function requiresApprovalAfterCwdAndPathChange(tmp: string, pathSegment: string[]): boolean {
  return commandRequiresMutableScriptApproval({
    cwd: tmp,
    segments: [
      { raw: "cd other", argv: ["cd", "other"] },
      { raw: pathSegment.join(" "), argv: pathSegment },
      { raw: "run", argv: ["run"] },
    ],
  });
}

function requiresApprovalForSegments(
  tmp: string,
  segments: Array<{ raw: string; argv: string[] }>,
): boolean {
  return commandRequiresMutableScriptApproval({
    cwd: tmp,
    segments,
  });
}

function expectFailsClosedForSegments(
  tmp: string,
  segments: Array<{ raw: string; argv: string[] }>,
): void {
  expect(
    resolveMutableScriptApprovalBindings({
      cwd: tmp,
      segments,
    }),
  ).toEqual({
    ok: false,
    message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
  });
}

describe("commandRequiresMutableScriptApproval", () => {
  it("fails closed for cwd-changing direct carrier script segments", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["env", "./run.sh"])).toBe(true);
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["command", "./run.sh"])).toBe(
        true,
      );
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["env", "node", "run.js"])).toBe(
        true,
      );
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["node.exe", "run.js"])).toBe(
        true,
      );
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["sh.exe", "run.sh"])).toBe(true);
    });
  });

  it("fails closed for cwd-changing package-manager exec script segments", () => {
    withCwdChangedScriptFixture((tmp) => {
      const packageManagerCommands = [
        ["pnpm", "exec", "tsx", "run.ts"],
        ["pnpm", "--reporter", "silent", "exec", "tsx", "run.ts"],
        ["pnpm", "-F", "app", "exec", "tsx", "run.ts"],
        ["pnpm", "-C", "sub", "exec", "tsx", "run.ts"],
        ["pnpm", "dlx", "tsx", "run.ts"],
        ["npm", "exec", "--", "tsx", "run.ts"],
        ["npm", "exec", "--package", "tsx", "--", "tsx", "run.ts"],
        ["npx", "tsx", "run.ts"],
        ["npx", "--package", "tsx", "--", "tsx", "run.ts"],
        ["bunx", "tsx", "run.ts"],
        ["pnpm", "exec", "./run.sh"],
      ];
      for (const command of packageManagerCommands) {
        expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, command)).toBe(true);
      }

      expect(requiresApprovalAfterCwdChange(tmp, "pnpm exec tsx run.ts")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "npm exec -- tsx run.ts")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "npx --package tsx -- tsx run.ts")).toBe(true);
    });
  });

  it("fails closed for package-manager cwd options without shell cwd changes", () => {
    withCwdChangedScriptFixture((tmp) => {
      const appDir = path.join(tmp, "app");
      fs.mkdirSync(appDir);
      fs.writeFileSync(path.join(tmp, "pnpm-workspace.yaml"), 'packages: ["app"]\n');
      fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"root","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(appDir, "package.json"), '{"name":"app","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(appDir, "run.ts"), 'console.log("app");\n');

      for (const command of [
        ["pnpm", "-C", "app", "exec", "tsx", "run.ts"],
        ["pnpm", "--dir", "app", "exec", "tsx", "run.ts"],
        ["pnpm", "--dir=app", "exec", "tsx", "run.ts"],
        ["pnpm", "-F", "app", "exec", "tsx", "run.ts"],
        ["pnpm", "--filter", "app", "exec", "tsx", "run.ts"],
        ["env", "pnpm", "-C", "app", "exec", "tsx", "run.ts"],
        ["pnpm", "-w", "exec", "tsx", "run.ts"],
        ["pnpm", "--workspace-root", "exec", "tsx", "run.ts"],
        ["pnpm", "-r", "exec", "tsx", "run.ts"],
        ["pnpm", "--recursive", "exec", "tsx", "run.ts"],
      ]) {
        expect(requiresApprovalForSegments(tmp, [{ raw: command.join(" "), argv: command }])).toBe(
          true,
        );
      }
    });
  });

  it("fails closed for opaque package-manager exec segments", () => {
    withCwdChangedScriptFixture((tmp) => {
      for (const command of [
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
        expect(requiresApprovalForSegments(tmp, [{ raw: command.join(" "), argv: command }])).toBe(
          true,
        );
      }
    });
  });

  it("fails closed for shell control-flow segments", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "if true", argv: ["if", "true"] },
          { raw: "then ./run.sh", argv: ["then", "./run.sh"] },
          { raw: "fi", argv: ["fi"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "for script in ./run.sh", argv: ["for", "script", "in", "./run.sh"] },
          { raw: 'do "$script"', argv: ["do", "$script"] },
          { raw: "done", argv: ["done"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "{ node run.js", argv: ["{", "node", "run.js"] },
          { raw: "}", argv: ["}"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          {
            raw: "function run_it { node run.js",
            argv: ["function", "run_it", "{", "node", "run.js"],
          },
          { raw: "}", argv: ["}"] },
          { raw: "run_it", argv: ["run_it"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [{ raw: "! node run.js", argv: ["!", "node", "run.js"] }]),
      ).toBe(true);
    });
  });

  it("fails closed for pipelines that feed mutable files into interpreters", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "-run.sh"), "#!/bin/sh\necho dash\n");
      fs.chmodSync(path.join(tmp, "-run.sh"), 0o755);
      fs.writeFileSync(path.join(tmp, "hook.js"), 'console.log("hook");\n');
      fs.writeFileSync(path.join(tmp, "safe.js"), 'console.log("safe");\n');

      for (const sink of [
        ["sh"],
        ["nice", "sh"],
        ["timeout", "10", "sh"],
        ["pnpm", "exec", "sh"],
        ["xargs", "-I{}", "sh", "-c", "{}"],
      ]) {
        expect(
          requiresApprovalForSegments(tmp, [
            { raw: "cat other/run.sh", argv: ["cat", "other/run.sh"] },
            { raw: sink.join(" "), argv: sink },
          ]),
        ).toBe(true);
      }
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cat -- -run.sh", argv: ["cat", "--", "-run.sh"] },
          { raw: "sh", argv: ["sh"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "printf ./run.sh", argv: ["printf", "./run.sh"] },
          { raw: "xargs sh", argv: ["xargs", "sh"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "printf ./hook.js", argv: ["printf", "./hook.js"] },
          {
            raw: "xargs -I{} node --require {} safe.js",
            argv: ["xargs", "-I{}", "node", "--require", "{}", "safe.js"],
          },
        ]),
      ).toBe(true);
    });
  });

  it("allows pipelines into shells with bindable script operands", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "input.txt"), "hello\n");

      const result = resolveMutableScriptApprovalBindings({
        cwd: tmp,
        segments: [
          { raw: "cat input.txt", argv: ["cat", "input.txt"] },
          { raw: "sh other/run.sh", argv: ["sh", "other/run.sh"] },
        ],
        segmentGroups: [[{ argv: ["cat", "input.txt"] }, { argv: ["sh", "other/run.sh"] }]],
      });

      expect(result).toMatchObject({
        ok: true,
        bindings: [{ argv: ["sh", "other/run.sh"] }],
      });
    });
  });

  it("allows pipelines into runtimes with bindable script operands", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "input.txt"), "hello\n");
      fs.writeFileSync(path.join(tmp, "script.js"), 'console.log("safe");\n');

      const pipelineResult = resolveMutableScriptApprovalBindings({
        cwd: tmp,
        segments: [
          { raw: "cat input.txt", argv: ["cat", "input.txt"] },
          { raw: "node script.js", argv: ["node", "script.js"] },
        ],
        segmentGroups: [[{ argv: ["cat", "input.txt"] }, { argv: ["node", "script.js"] }]],
      });

      expect(pipelineResult).toMatchObject({
        ok: true,
        bindings: [
          {
            argv: ["node", "script.js"],
            snapshot: {
              argvIndex: 1,
              path: fs.realpathSync(path.join(tmp, "script.js")),
            },
          },
        ],
      });

      const xargsResult = resolveMutableScriptApprovalBindings({
        cwd: tmp,
        segments: [
          { raw: "printf data", argv: ["printf", "data"] },
          { raw: "xargs node script.js", argv: ["xargs", "node", "script.js"] },
        ],
        segmentGroups: [[{ argv: ["printf", "data"] }, { argv: ["xargs", "node", "script.js"] }]],
      });

      expect(xargsResult).toMatchObject({
        ok: true,
        bindings: [
          {
            argv: ["xargs", "node", "script.js"],
            snapshot: {
              argvIndex: 2,
              path: fs.realpathSync(path.join(tmp, "script.js")),
            },
          },
        ],
      });
    });
  });

  it("does not carry pipeline file state across shell chain groups", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"fixture"}\n');

      expect(
        commandRequiresMutableScriptApproval({
          cwd: tmp,
          segments: [
            { raw: "cat package.json", argv: ["cat", "package.json"] },
            { raw: "sh", argv: ["sh"] },
          ],
          segmentGroups: [[{ argv: ["cat", "package.json"] }], [{ argv: ["sh"] }]],
        }),
      ).toBe(false);
    });
  });

  it("fails closed when a sourced setup segment can move later relative script binding", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "setenv.sh"), "cd other\n");
      fs.writeFileSync(path.join(tmp, "run.js"), 'console.log("root");\n');
      fs.writeFileSync(path.join(tmp, "other", "run.js"), 'console.log("other");\n');

      expect(
        resolveMutableScriptApprovalBindings({
          cwd: tmp,
          segments: [
            { raw: ". ./setenv.sh", argv: [".", "./setenv.sh"] },
            { raw: "node run.js", argv: ["node", "run.js"] },
          ],
          segmentGroups: [[{ argv: [".", "./setenv.sh"] }], [{ argv: ["node", "run.js"] }]],
        }),
      ).toEqual({
        ok: false,
        message: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
      });
    });
  });

  it("allows pipelines into inline shell payloads that do not read stdin as script", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "package.json"), '{"name":"fixture"}\n');

      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cat package.json", argv: ["cat", "package.json"] },
          { raw: "sh -c 'echo ok'", argv: ["sh", "-c", "echo ok"] },
        ]),
      ).toBe(false);
    });
  });

  it("fails closed for xargs arg-files that feed interpreters", () => {
    withCwdChangedScriptFixture((tmp) => {
      for (const command of [
        ["xargs", "-a", "other/run.sh", "sh", "-c"],
        ["xargs", "--arg-file=other/run.sh", "sh", "-c"],
        ["xargs", "--arg-file", "other/run.sh", "sh", "-c"],
      ]) {
        expect(requiresApprovalForSegments(tmp, [{ raw: command.join(" "), argv: command }])).toBe(
          true,
        );
      }
    });
  });

  it("fails closed for cwd-changing inline shell payloads with assignment prefixes", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalAfterCwdChange(tmp, "FOO=bar ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "FOO=bar sh run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "PATH=. run")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "PATH+=:. run")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "env PATH=. run")).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "FOO=bar cd other", argv: ["FOO=bar", "cd", "other"] },
          { raw: "./run.sh", argv: ["./run.sh"] },
        ]),
      ).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["PATH=."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["PATH+=:."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["export", "PATH=."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["export", "PATH+=:."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["builtin", "export", "PATH=."])).toBe(
        true,
      );
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["declare", "PATH=."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["typeset", "PATH=."])).toBe(true);
      expect(requiresApprovalAfterCwdAndPathChange(tmp, ["readonly", "PATH=."])).toBe(true);
    });
  });

  it("fails closed for PATH-mutated bare command segments without cwd changes", () => {
    withCwdChangedScriptFixture((tmp) => {
      fs.writeFileSync(path.join(tmp, "run.js"), 'console.log("run");\n');

      expect(
        requiresApprovalForSegments(tmp, [{ raw: "PATH=. run", argv: ["PATH=.", "run"] }]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [{ raw: "PATH+=:. run", argv: ["PATH+=:.", "run"] }]),
      ).toBe(true);
      for (const wrapperCase of [
        { raw: "PATH=. /usr/bin/nice run", argv: ["PATH=.", "/usr/bin/nice", "run"] },
        {
          raw: "PATH=. /usr/bin/timeout 10 run",
          argv: ["PATH=.", "/usr/bin/timeout", "10", "run"],
        },
        {
          raw: "PATH=. /usr/bin/stdbuf -o 0 run",
          argv: ["PATH=.", "/usr/bin/stdbuf", "-o", "0", "run"],
        },
      ]) {
        expect(requiresApprovalForSegments(tmp, [wrapperCase])).toBe(true);
      }
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "export PATH=.", argv: ["export", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "builtin export PATH=.", argv: ["builtin", "export", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "export PATH+=:.", argv: ["export", "PATH+=:."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "declare PATH=.", argv: ["declare", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "declare -x PATH=.", argv: ["declare", "-x", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "typeset PATH=.", argv: ["typeset", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "readonly PATH=.", argv: ["readonly", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "env PATH=. run", argv: ["env", "PATH=.", "run"] },
        ]),
      ).toBe(true);
      expectFailsClosedForSegments(tmp, [
        { raw: "env PATH=. node run.js", argv: ["env", "PATH=.", "node", "run.js"] },
      ]);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "env -S 'PATH=. run'", argv: ["env", "-S", "PATH=. run"] },
        ]),
      ).toBe(true);
      expectFailsClosedForSegments(tmp, [
        { raw: "env -S 'PATH=. node run.js'", argv: ["env", "-S", "PATH=. node run.js"] },
      ]);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "export PATH=.", argv: ["export", "PATH=."] },
          { raw: "sh -c 'echo ok; run'", argv: ["sh", "-c", "echo ok; run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cd other", argv: ["cd", "other"] },
          {
            raw: "env PATH=.:/usr/bin /bin/sh -c run",
            argv: ["env", "PATH=.:/usr/bin", "/bin/sh", "-c", "run"],
          },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "env -P . run", argv: ["env", "-P", ".", "run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "env -S '-i PATH=. run'", argv: ["env", "-S", "-i PATH=. run"] },
        ]),
      ).toBe(true);
    });
  });

  it("fails closed for cwd-changing inline shell payloads with evaluators and carriers", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalAfterCwdChange(tmp, "eval ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, 'eval "$SCRIPT"')).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "eval ${SCRIPT}")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "SCRIPT=./run.sh sh -c '$SCRIPT'")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, 'SCRIPT=./run.sh node "$SCRIPT"')).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, 'SCRIPT=./run.sh "$SCRIPT"')).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "sudo ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "builtin source ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, ". -- ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "source -- ./run.sh")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, ". run")).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "source run")).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "builtin cd other", argv: ["builtin", "cd", "other"] },
          { raw: "./run.sh", argv: ["./run.sh"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: 'eval "cd other"', argv: ["eval", "cd other"] },
          { raw: "./run.sh", argv: ["./run.sh"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: 'eval "PATH=."', argv: ["eval", "PATH=."] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cmd=./run.sh", argv: ["cmd=./run.sh"] },
          { raw: "$cmd", argv: ["$cmd"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cmd=./run.sh", argv: ["cmd=./run.sh"] },
          { raw: "env FOO=bar $cmd", argv: ["env", "FOO=bar", "$cmd"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cmd=./run.sh", argv: ["cmd=./run.sh"] },
          { raw: "exec $cmd", argv: ["exec", "$cmd"] },
        ]),
      ).toBe(true);
    });
  });

  it("fails closed for shell builtins that defer or rewrite script execution", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "trap './other/run' EXIT", argv: ["trap", "./other/run", "EXIT"] },
          { raw: "echo ok", argv: ["echo", "ok"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          {
            raw: "trap 'cat other/run.sh | sh' EXIT",
            argv: ["trap", "cat other/run.sh | sh", "EXIT"],
          },
          { raw: "echo ok", argv: ["echo", "ok"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          {
            raw: "trap 'hash -p ./other/run run; run' EXIT",
            argv: ["trap", "hash -p ./other/run run; run", "EXIT"],
          },
          { raw: "echo ok", argv: ["echo", "ok"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "trap 'cd other; run' EXIT", argv: ["trap", "cd other; run", "EXIT"] },
          { raw: "echo ok", argv: ["echo", "ok"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "hash -p ./other/run run", argv: ["hash", "-p", "./other/run", "run"] },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          {
            raw: "builtin hash -p ./other/run run",
            argv: ["builtin", "hash", "-p", "./other/run", "run"],
          },
          { raw: "run", argv: ["run"] },
        ]),
      ).toBe(true);
    });
  });

  it("fails closed for cwd-changing nested process substitutions", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalAfterCwdChange(tmp, 'bash -c "cat <(./run.sh)"')).toBe(true);
    });
  });

  it("fails closed for cwd-changing nested command substitutions", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalAfterCwdChange(tmp, 'bash -c "echo $(./run.sh)"')).toBe(true);
      expect(requiresApprovalAfterCwdChange(tmp, "bash -c 'echo `./run.sh`'")).toBe(true);
      expect(
        requiresApprovalForSegments(tmp, [
          { raw: "cd other", argv: ["cd", "other"] },
          { raw: 'export PATH="$(./run.sh)"', argv: ["export", 'PATH="$(./run.sh)"'] },
        ]),
      ).toBe(true);
    });
  });

  it("does not fail closed for nested inline shell payloads that only mention script paths", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalAfterCwdChange(tmp, "sh -c 'echo ./run.sh'")).toBe(false);
      expect(requiresApprovalAfterCwdChange(tmp, "echo '<(./run.sh)'")).toBe(false);
      expect(requiresApprovalAfterCwdChange(tmp, "echo '$(./run.sh)'")).toBe(false);
    });
  });

  it("does not fail closed for absolute binary commands after cwd changes", () => {
    withCwdChangedScriptFixture((tmp) => {
      expect(requiresApprovalForDirectSegmentAfterCwdChange(tmp, ["/bin/echo", "ok"])).toBe(false);
      expect(requiresApprovalAfterCwdChange(tmp, "/bin/echo ok")).toBe(false);
      expect(
        commandRequiresMutableScriptApproval({
          cwd: tmp,
          segments: [
            { raw: "cd other", argv: ["cd", "other"] },
            { raw: "PATH=. /bin/echo ok", argv: ["PATH=.", "/bin/echo", "ok"] },
            { raw: "echo done", argv: ["echo", "done"] },
          ],
        }),
      ).toBe(false);
      expect(
        commandRequiresMutableScriptApproval({
          cwd: tmp,
          segments: [
            { raw: "cd other", argv: ["cd", "other"] },
            { raw: "export PATH=/usr/bin", argv: ["export", "PATH=/usr/bin"] },
            { raw: "FOO=bar /bin/echo ok", argv: ["FOO=bar", "/bin/echo", "ok"] },
          ],
        }),
      ).toBe(false);
    });
  });
});
