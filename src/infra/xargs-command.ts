import { normalizeExecutableToken } from "./exec-wrapper-tokens.js";

export type XargsCommandArgv = {
  commandArgv: string[];
  commandArgvStartIndex: number | null;
  argFile: string | null;
  readsStdin: boolean;
  unparsed: boolean;
};

const XARGS_STANDALONE_OPTIONS = new Set([
  "-0",
  "-o",
  "-p",
  "-r",
  "-t",
  "-x",
  "--exit",
  "--interactive",
  "--no-run-if-empty",
  "--null",
  "--open-tty",
  "--verbose",
]);

const XARGS_OPTIONS_WITH_VALUE = new Set([
  "-a",
  "-d",
  "-E",
  "-I",
  "-i",
  "-J",
  "-L",
  "-n",
  "-P",
  "-s",
  "--arg-file",
  "--delimiter",
  "--eof",
  "--max-args",
  "--max-chars",
  "--max-lines",
  "--max-procs",
  "--process-slot-var",
  "--replace",
]);

const XARGS_STDIN_REPLACING_OPTIONS = new Set(["-a", "--arg-file"]);
const XARGS_REPLACEMENT_OPTIONS = new Set(["-I", "-i", "-J", "--replace"]);

function unparsedXargsCommand(params: {
  argFile: string | null;
  readsStdin: boolean;
}): XargsCommandArgv {
  return {
    commandArgv: [],
    commandArgvStartIndex: null,
    argFile: params.argFile,
    readsStdin: params.readsStdin,
    unparsed: true,
  };
}

function optionName(token: string): string {
  return token.split("=", 1)[0] ?? token;
}

function consumesInlineShortValue(token: string, option: string): boolean {
  return token.startsWith(option) && token.length > option.length;
}

function xargsShortValueOption(token: string): string | null {
  for (const option of XARGS_OPTIONS_WITH_VALUE) {
    if (option.startsWith("--")) {
      continue;
    }
    if (token === option || consumesInlineShortValue(token, option)) {
      return option;
    }
  }
  return null;
}

function xargsLongOption(token: string): string | null {
  if (!token.startsWith("--")) {
    return null;
  }
  const name = optionName(token);
  return XARGS_STANDALONE_OPTIONS.has(name) || XARGS_OPTIONS_WITH_VALUE.has(name) ? name : null;
}

function isXargsStandaloneShortOptionGroup(token: string): boolean {
  if (!/^-[A-Za-z0-9]+$/u.test(token) || token.startsWith("--")) {
    return false;
  }
  return Array.from(token.slice(1)).every((char) => XARGS_STANDALONE_OPTIONS.has(`-${char}`));
}

export function resolveXargsCommandArgv(argv: readonly string[]): XargsCommandArgv | null {
  if (normalizeExecutableToken(argv[0] ?? "") !== "xargs") {
    return null;
  }

  let argFile: string | null = null;
  let readsStdin = true;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      return {
        commandArgv: Array.from(argv.slice(index + 1)),
        commandArgvStartIndex: index + 1,
        argFile,
        readsStdin,
        unparsed: false,
      };
    }
    if (!token.startsWith("-") || token === "-") {
      return {
        commandArgv: Array.from(argv.slice(index)),
        commandArgvStartIndex: index,
        argFile,
        readsStdin,
        unparsed: false,
      };
    }

    const longOption = xargsLongOption(token);
    if (longOption) {
      if (XARGS_REPLACEMENT_OPTIONS.has(longOption)) {
        return unparsedXargsCommand({ argFile, readsStdin });
      }
      if (XARGS_STDIN_REPLACING_OPTIONS.has(longOption)) {
        readsStdin = false;
        argFile = token.includes("=")
          ? (token.split("=", 2)[1] ?? null)
          : (argv[index + 1] ?? null);
      }
      if (XARGS_OPTIONS_WITH_VALUE.has(longOption) && !token.includes("=")) {
        index += 1;
      }
      continue;
    }

    const shortValueOption = xargsShortValueOption(token);
    if (shortValueOption) {
      if (XARGS_REPLACEMENT_OPTIONS.has(shortValueOption)) {
        return unparsedXargsCommand({ argFile, readsStdin });
      }
      if (XARGS_STDIN_REPLACING_OPTIONS.has(shortValueOption)) {
        readsStdin = false;
        argFile = consumesInlineShortValue(token, shortValueOption)
          ? token.slice(shortValueOption.length)
          : (argv[index + 1] ?? null);
      }
      if (!consumesInlineShortValue(token, shortValueOption)) {
        index += 1;
      }
      continue;
    }

    if (isXargsStandaloneShortOptionGroup(token)) {
      continue;
    }

    return {
      commandArgv: [],
      commandArgvStartIndex: null,
      argFile,
      readsStdin,
      unparsed: true,
    };
  }

  return {
    commandArgv: [],
    commandArgvStartIndex: null,
    argFile,
    readsStdin,
    unparsed: false,
  };
}
