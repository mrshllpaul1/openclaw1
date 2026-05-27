import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  OPENCLAW_NEXT_TURN_RUNTIME_CONTEXT_HEADER,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  OPENCLAW_RUNTIME_CONTEXT_NOTICE,
  OPENCLAW_RUNTIME_EVENT_HEADER,
} from "../../internal-runtime-context.js";
import type { CurrentInboundPromptContext } from "./params.js";
export { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE };

const OPENCLAW_RUNTIME_EVENT_USER_PROMPT = "Continue the OpenClaw runtime event.";

type RuntimeContextSession = {
  sendCustomMessage: (
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: Record<string, unknown>;
    },
    options?: { deliverAs?: "nextTurn"; triggerTurn?: boolean },
  ) => Promise<void>;
};

type RuntimeContextPromptParts = {
  prompt: string;
  runtimeContext?: string;
  runtimeOnly?: boolean;
  runtimeSystemContext?: string;
};

type EmptyTranscriptMode = "model-prompt" | "runtime-event";

export function buildCurrentInboundPromptContextPrefix(
  context: CurrentInboundPromptContext | undefined,
): string {
  return context?.text.trim() ?? "";
}

export function buildCurrentInboundPrompt(params: {
  context: CurrentInboundPromptContext | undefined;
  prompt: string;
}): string {
  const prefix = buildCurrentInboundPromptContextPrefix(params.context);
  if (!prefix) {
    return params.prompt;
  }
  if (!params.prompt) {
    return prefix;
  }
  return [prefix, params.prompt].join(params.context?.promptJoiner ?? "\n\n");
}

function removeLastPromptOccurrence(text: string, prompt: string): string | null {
  const index = text.lastIndexOf(prompt);
  if (index === -1) {
    return null;
  }
  const before = text.slice(0, index).trimEnd();
  const after = text.slice(index + prompt.length).trimStart();
  return [before, after]
    .filter((part) => part.length > 0)
    .join("\n\n")
    .trim();
}

function findDelimitedRuntimeContextTokenIndex(text: string, token: string, from: number): number {
  let searchFrom = Math.max(0, from);
  for (;;) {
    const tokenIndex = text.indexOf(token, searchFrom);
    if (tokenIndex === -1) {
      return -1;
    }
    const before = tokenIndex === 0 ? "" : text.slice(tokenIndex - 1, tokenIndex);
    const afterIndex = tokenIndex + token.length;
    const after = afterIndex >= text.length ? "" : text.slice(afterIndex, afterIndex + 1);
    const startsOnLine = tokenIndex === 0 || before === "\n";
    const endsOnLine = afterIndex >= text.length || after === "\n" || after === "\r";
    if (startsOnLine && endsOnLine) {
      return tokenIndex;
    }
    searchFrom = afterIndex;
  }
}

function extractMarkedRuntimeContext(text: string): {
  prompt: string;
  runtimeContext?: string;
} {
  let remaining = text;
  const blocks: string[] = [];

  for (;;) {
    const start = findDelimitedRuntimeContextTokenIndex(
      remaining,
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      0,
    );
    if (start === -1) {
      return {
        prompt: remaining.trim(),
        ...(blocks.length > 0 ? { runtimeContext: blocks.join("\n\n") } : {}),
      };
    }
    const end = findDelimitedRuntimeContextTokenIndex(
      remaining,
      INTERNAL_RUNTIME_CONTEXT_END,
      start + INTERNAL_RUNTIME_CONTEXT_BEGIN.length,
    );
    if (end === -1) {
      const before = remaining.slice(0, start).trimEnd();
      return {
        prompt: before,
        ...(blocks.length > 0 ? { runtimeContext: blocks.join("\n\n") } : {}),
      };
    }

    const blockEnd = end + INTERNAL_RUNTIME_CONTEXT_END.length;
    blocks.push(remaining.slice(start, blockEnd).trim());
    const before = remaining.slice(0, start).trimEnd();
    const after = remaining.slice(blockEnd).trimStart();
    remaining = before && after ? `${before}\n\n${after}` : `${before}${after}`;
  }
}

export function resolveRuntimeContextPromptParts(params: {
  effectivePrompt: string;
  transcriptPrompt?: string;
  modelPrompt?: string;
  emptyTranscriptMode?: EmptyTranscriptMode;
}): RuntimeContextPromptParts {
  const transcriptPrompt = params.transcriptPrompt;
  if (transcriptPrompt === undefined && params.modelPrompt === undefined) {
    return { prompt: params.effectivePrompt };
  }

  const extracted = extractMarkedRuntimeContext(params.effectivePrompt);
  const modelPrompt =
    params.modelPrompt === undefined ? undefined : extractMarkedRuntimeContext(params.modelPrompt);
  const prompt = (modelPrompt?.prompt ?? transcriptPrompt ?? extracted.prompt).trim();
  if (!prompt && params.emptyTranscriptMode === "model-prompt") {
    return { prompt: modelPrompt?.prompt ?? extracted.prompt };
  }
  const hiddenRuntimeContext = modelPrompt
    ? removeLastPromptOccurrence(extracted.prompt, modelPrompt.prompt)?.trim()
    : transcriptPrompt
      ? removeLastPromptOccurrence(extracted.prompt, transcriptPrompt)?.trim()
      : undefined;
  const runtimeContext =
    [hiddenRuntimeContext, extracted.runtimeContext]
      .filter((value): value is string => Boolean(value?.trim()))
      .join("\n\n") || (!prompt ? extracted.prompt.trim() : undefined);
  if (!prompt) {
    return runtimeContext
      ? {
          prompt: OPENCLAW_RUNTIME_EVENT_USER_PROMPT,
          runtimeContext,
          runtimeOnly: true,
          runtimeSystemContext: buildRuntimeEventSystemContext(runtimeContext),
        }
      : { prompt: "" };
  }

  return runtimeContext ? { prompt, runtimeContext } : { prompt };
}

function buildRuntimeContextMessageContent(params: {
  runtimeContext: string;
  kind: "next-turn" | "runtime-event";
}): string {
  return [
    params.kind === "runtime-event"
      ? OPENCLAW_RUNTIME_EVENT_HEADER
      : OPENCLAW_NEXT_TURN_RUNTIME_CONTEXT_HEADER,
    OPENCLAW_RUNTIME_CONTEXT_NOTICE,
    "",
    params.runtimeContext,
  ].join("\n");
}

export function buildRuntimeContextSystemContext(runtimeContext: string): string {
  return buildRuntimeContextMessageContent({ runtimeContext, kind: "next-turn" });
}

export function buildRuntimeEventSystemContext(runtimeContext: string): string {
  return buildRuntimeContextMessageContent({ runtimeContext, kind: "runtime-event" });
}

export async function queueRuntimeContextForNextTurn(params: {
  session: RuntimeContextSession;
  runtimeContext?: string;
}): Promise<void> {
  const runtimeContext = params.runtimeContext?.trim();
  if (!runtimeContext) {
    return;
  }
  await params.session.sendCustomMessage(
    {
      customType: OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
      content: runtimeContext,
      display: false,
      details: { source: "openclaw-runtime-context" },
    },
    { deliverAs: "nextTurn" },
  );
}
