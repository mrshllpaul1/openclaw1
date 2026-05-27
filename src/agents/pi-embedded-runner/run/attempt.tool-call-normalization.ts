import { randomUUID } from "node:crypto";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai";
import {
  parseStandalonePlainTextToolCallBlocks,
  type PlainTextToolCallBlock,
} from "../../../plugin-sdk/tool-payload.js";
import { visitObjectContentBlocks } from "../../../shared/message-content-blocks.js";
import { normalizeLowercaseStringOrEmpty } from "../../../shared/string-coerce.js";
import { normalizeStringEntries } from "../../../shared/string-normalization.js";
import { validateAnthropicTurns, validateGeminiTurns } from "../../pi-embedded-helpers.js";
import { sanitizeToolUseResultPairing } from "../../session-transcript-repair.js";
import {
  extractToolCallsFromAssistant,
  extractToolResultIds,
  sanitizeToolCallIdsForCloudCodeAssist,
  type ToolCallIdMode,
} from "../../tool-call-id.js";
import { couldNormalizeToolNamePrefixToAllowedTool, normalizeToolName } from "../../tool-policy.js";
import { shouldAllowProviderOwnedThinkingReplay } from "../../transcript-policy.js";
import type { TranscriptPolicy } from "../../transcript-policy.js";
import { wrapStreamObjectEvents } from "./stream-wrapper.js";

const BLANK_TOOL_CALL_NAME_DESCRIPTION = "blank tool name";
const TEXT_TOOL_CALL_BUFFER_MAX_CHARS = 256_000;
const TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS = TEXT_TOOL_CALL_BUFFER_MAX_CHARS + 64_000;
const TEXT_TOOL_CALL_SUPPRESSED_TAIL_CHARS =
  TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS - TEXT_TOOL_CALL_BUFFER_MAX_CHARS;
const TEXT_TOOL_CALL_SUPPRESSED_MARKER_SCAN_CHARS = 2_048;

type UnknownToolLoopGuardState = {
  lastUnknownToolName?: string;
  count: number;
  countedMessages: WeakSet<object>;
};

function resolveCaseInsensitiveAllowedToolName(
  rawName: string,
  allowedToolNames?: Set<string>,
): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  const folded = normalizeLowercaseStringOrEmpty(rawName);
  let caseInsensitiveMatch: string | null = null;
  for (const name of allowedToolNames) {
    if (normalizeLowercaseStringOrEmpty(name) !== folded) {
      continue;
    }
    if (caseInsensitiveMatch && caseInsensitiveMatch !== name) {
      return null;
    }
    caseInsensitiveMatch = name;
  }
  return caseInsensitiveMatch;
}

function resolveExactAllowedToolName(
  rawName: string,
  allowedToolNames?: Set<string>,
): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  if (allowedToolNames.has(rawName)) {
    return rawName;
  }
  const normalized = normalizeToolName(rawName);
  if (allowedToolNames.has(normalized)) {
    return normalized;
  }
  return (
    resolveCaseInsensitiveAllowedToolName(rawName, allowedToolNames) ??
    resolveCaseInsensitiveAllowedToolName(normalized, allowedToolNames)
  );
}

function buildStructuredToolNameCandidates(rawName: string): string[] {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return [];
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (value: string) => {
    const candidate = value.trim();
    if (!candidate || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    candidates.push(candidate);
  };

  addCandidate(trimmed);
  addCandidate(normalizeToolName(trimmed));

  const normalizedDelimiter = trimmed.replace(/\//g, ".");
  addCandidate(normalizedDelimiter);
  addCandidate(normalizeToolName(normalizedDelimiter));

  const segments = normalizeStringEntries(normalizedDelimiter.split("."));
  if (segments.length > 1) {
    for (let index = 1; index < segments.length; index += 1) {
      const suffix = segments.slice(index).join(".");
      addCandidate(suffix);
      addCandidate(normalizeToolName(suffix));
    }
  }

  return candidates;
}

function resolveStructuredAllowedToolName(
  rawName: string,
  allowedToolNames?: Set<string>,
): string | null {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }

  const candidateNames = buildStructuredToolNameCandidates(rawName);
  for (const candidate of candidateNames) {
    if (allowedToolNames.has(candidate)) {
      return candidate;
    }
  }

  for (const candidate of candidateNames) {
    const caseInsensitiveMatch = resolveCaseInsensitiveAllowedToolName(candidate, allowedToolNames);
    if (caseInsensitiveMatch) {
      return caseInsensitiveMatch;
    }
  }

  return null;
}

function inferToolNameFromToolCallId(
  rawId: string | undefined,
  allowedToolNames?: Set<string>,
): string | null {
  if (!rawId || !allowedToolNames || allowedToolNames.size === 0) {
    return null;
  }
  const id = rawId.trim();
  if (!id) {
    return null;
  }

  const candidateTokens = new Set<string>();
  const addToken = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    candidateTokens.add(trimmed);
    candidateTokens.add(trimmed.replace(/[:._/-]\d+$/, ""));
    candidateTokens.add(trimmed.replace(/\d+$/, ""));

    const normalizedDelimiter = trimmed.replace(/\//g, ".");
    candidateTokens.add(normalizedDelimiter);
    candidateTokens.add(normalizedDelimiter.replace(/[:._-]\d+$/, ""));
    candidateTokens.add(normalizedDelimiter.replace(/\d+$/, ""));

    for (const prefixPattern of [/^functions?[._-]?/i, /^tools?[._-]?/i]) {
      const stripped = normalizedDelimiter.replace(prefixPattern, "");
      if (stripped !== normalizedDelimiter) {
        candidateTokens.add(stripped);
        candidateTokens.add(stripped.replace(/[:._-]\d+$/, ""));
        candidateTokens.add(stripped.replace(/\d+$/, ""));
      }
    }
  };

  const preColon = id.split(":")[0] ?? id;
  for (const seed of [id, preColon]) {
    addToken(seed);
  }

  let singleMatch: string | null = null;
  for (const candidate of candidateTokens) {
    const matched = resolveStructuredAllowedToolName(candidate, allowedToolNames);
    if (!matched) {
      continue;
    }
    if (singleMatch && singleMatch !== matched) {
      return null;
    }
    singleMatch = matched;
  }

  return singleMatch;
}

function looksLikeMalformedToolNameCounter(rawName: string): boolean {
  const normalizedDelimiter = rawName.trim().replace(/\//g, ".");
  return (
    /^(?:functions?|tools?)[._-]?/i.test(normalizedDelimiter) &&
    /(?:[:._-]\d+|\d+)$/.test(normalizedDelimiter)
  );
}

function normalizeToolCallNameForDispatch(
  rawName: string,
  allowedToolNames?: Set<string>,
  rawToolCallId?: string,
): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return inferToolNameFromToolCallId(rawToolCallId, allowedToolNames) ?? rawName;
  }
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return trimmed;
  }

  const exact = resolveExactAllowedToolName(trimmed, allowedToolNames);
  if (exact) {
    return exact;
  }
  const inferredFromName = inferToolNameFromToolCallId(trimmed, allowedToolNames);
  if (inferredFromName) {
    return inferredFromName;
  }

  if (looksLikeMalformedToolNameCounter(trimmed)) {
    return trimmed;
  }

  return resolveStructuredAllowedToolName(trimmed, allowedToolNames) ?? trimmed;
}

function isToolCallBlockType(type: unknown): boolean {
  return type === "toolCall" || type === "toolUse" || type === "functionCall";
}

const REPLAY_TOOL_CALL_NAME_MAX_CHARS = 64;

type ReplayToolCallBlock = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  arguments?: unknown;
};

type ReplayToolCallSanitizeReport = {
  messages: AgentMessage[];
  droppedAssistantMessages: number;
};

type AnthropicToolResultContentBlock = {
  type?: unknown;
  toolUseId?: unknown;
  toolCallId?: unknown;
  tool_use_id?: unknown;
  tool_call_id?: unknown;
};

function isThinkingLikeReplayBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

function isReplaySafeThinkingTurn(content: unknown[], allowedToolNames?: Set<string>): boolean {
  const seenToolCallIds = new Set<string>();
  for (const block of content) {
    if (!isReplayToolCallBlock(block)) {
      continue;
    }
    const replayBlock = block;
    const toolCallId = typeof replayBlock.id === "string" ? replayBlock.id.trim() : "";
    if (!replayToolCallHasInput(replayBlock) || !toolCallId || seenToolCallIds.has(toolCallId)) {
      return false;
    }
    seenToolCallIds.add(toolCallId);
    const rawName = typeof replayBlock.name === "string" ? replayBlock.name : "";
    const resolvedName = resolveReplayToolCallName(rawName, toolCallId, allowedToolNames);
    if (!resolvedName || replayBlock.name !== resolvedName) {
      return false;
    }
  }
  return true;
}

function isReplayToolCallBlock(block: unknown): block is ReplayToolCallBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  return isToolCallBlockType((block as { type?: unknown }).type);
}

function replayToolCallHasInput(block: ReplayToolCallBlock): boolean {
  const hasInput = "input" in block ? block.input !== undefined && block.input !== null : false;
  const hasArguments =
    "arguments" in block ? block.arguments !== undefined && block.arguments !== null : false;
  return hasInput || hasArguments;
}

function collectFollowingToolResults(
  messages: AgentMessage[],
  index: number,
): { ids: Set<string>; displaced: boolean } {
  const ids = new Set<string>();
  let sawNonToolResult = false;
  let displaced = false;
  for (let nextIndex = index + 1; nextIndex < messages.length; nextIndex += 1) {
    const message = messages[nextIndex];
    if (!message || typeof message !== "object") {
      sawNonToolResult = true;
      continue;
    }
    if (message.role === "assistant" && assistantTurnHasReplayToolCall(message)) {
      break;
    }
    if (message.role === "toolResult") {
      const resultIds = extractToolResultIds(message);
      for (const id of resultIds) {
        ids.add(id);
      }
      displaced ||= resultIds.length > 0 && sawNonToolResult;
      continue;
    }
    sawNonToolResult = true;
  }
  return { ids, displaced };
}

function replayToolCallNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveReplayToolCallName(
  rawName: string,
  rawId: string,
  allowedToolNames?: Set<string>,
): string | null {
  if (rawName.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS * 2) {
    return null;
  }
  const normalized = normalizeToolCallNameForDispatch(rawName, allowedToolNames, rawId);
  const trimmed = normalized.trim();
  if (!trimmed || trimmed.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS || /\s/.test(trimmed)) {
    return null;
  }
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return trimmed;
  }
  return resolveExactAllowedToolName(trimmed, allowedToolNames);
}

function sanitizeReplayToolCallInputs(
  messages: AgentMessage[],
  allowedToolNames?: Set<string>,
  allowProviderOwnedThinkingReplay?: boolean,
): ReplayToolCallSanitizeReport {
  let changed = false;
  let droppedAssistantMessages = 0;
  const out: AgentMessage[] = [];
  const preservedThinkingToolCallIds = new Set<string>();
  const priorToolCallIds = new Set<string>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      out.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    if (
      allowProviderOwnedThinkingReplay &&
      message.content.some((block) => isThinkingLikeReplayBlock(block)) &&
      message.content.some((block) => isReplayToolCallBlock(block))
    ) {
      const replaySafeToolCalls = extractToolCallsFromAssistant(message);
      const followingToolResults = collectFollowingToolResults(messages, index);
      if (
        isReplaySafeThinkingTurn(message.content, allowedToolNames) &&
        replaySafeToolCalls.every(
          (toolCall) =>
            !preservedThinkingToolCallIds.has(toolCall.id) &&
            (!followingToolResults.displaced || !priorToolCallIds.has(toolCall.id)) &&
            followingToolResults.ids.has(toolCall.id),
        )
      ) {
        for (const toolCall of replaySafeToolCalls) {
          preservedThinkingToolCallIds.add(toolCall.id);
          priorToolCallIds.add(toolCall.id);
        }
        changed ||= followingToolResults.displaced;
        out.push(message);
      } else {
        changed = true;
        droppedAssistantMessages += 1;
      }
      continue;
    }

    const nextContent: typeof message.content = [];
    let messageChanged = false;

    for (const block of message.content) {
      if (!isReplayToolCallBlock(block)) {
        nextContent.push(block);
        continue;
      }
      const replayBlock = block as ReplayToolCallBlock;

      if (!replayToolCallHasInput(replayBlock) || !replayToolCallNonEmptyString(replayBlock.id)) {
        changed = true;
        messageChanged = true;
        continue;
      }

      const rawName = typeof replayBlock.name === "string" ? replayBlock.name : "";
      const resolvedName = resolveReplayToolCallName(rawName, replayBlock.id, allowedToolNames);
      if (!resolvedName) {
        changed = true;
        messageChanged = true;
        continue;
      }

      if (replayBlock.name !== resolvedName) {
        nextContent.push({ ...(block as object), name: resolvedName } as typeof block);
        changed = true;
        messageChanged = true;
        continue;
      }
      nextContent.push(block);
    }

    if (messageChanged) {
      changed = true;
      if (nextContent.length > 0) {
        const nextMessage = { ...message, content: nextContent };
        for (const toolCall of extractToolCallsFromAssistant(nextMessage)) {
          priorToolCallIds.add(toolCall.id);
        }
        out.push(nextMessage);
      } else {
        droppedAssistantMessages += 1;
      }
      continue;
    }

    for (const toolCall of extractToolCallsFromAssistant(message)) {
      priorToolCallIds.add(toolCall.id);
    }
    out.push(message);
  }

  return {
    messages: changed ? out : messages,
    droppedAssistantMessages,
  };
}

function extractAnthropicReplayToolResultIds(block: AnthropicToolResultContentBlock): string[] {
  const ids: string[] = [];
  for (const value of [block.toolUseId, block.toolCallId, block.tool_use_id, block.tool_call_id]) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed || ids.includes(trimmed)) {
      continue;
    }
    ids.push(trimmed);
  }
  return ids;
}

function isSignedThinkingReplayAssistantSpan(message: AgentMessage | undefined): boolean {
  if (!message || typeof message !== "object" || message.role !== "assistant") {
    return false;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }
  return (
    content.some((block) => isThinkingLikeReplayBlock(block)) &&
    content.some((block) => isReplayToolCallBlock(block))
  );
}

function sanitizeAnthropicReplayToolResults(
  messages: AgentMessage[],
  options?: {
    disallowEmbeddedUserToolResultsForSignedThinkingReplay?: boolean;
  },
): AgentMessage[] {
  let changed = false;
  const out: AgentMessage[] = [];
  const disallowEmbeddedUserToolResultsForSignedThinkingReplay =
    options?.disallowEmbeddedUserToolResultsForSignedThinkingReplay === true;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== "object" || message.role !== "user") {
      out.push(message);
      continue;
    }
    if (!Array.isArray(message.content)) {
      out.push(message);
      continue;
    }

    const previous = messages[index - 1];
    const shouldStripEmbeddedToolResults =
      disallowEmbeddedUserToolResultsForSignedThinkingReplay &&
      isSignedThinkingReplayAssistantSpan(previous);
    const validToolUseIds = new Set<string>();
    if (previous && typeof previous === "object" && previous.role === "assistant") {
      const previousContent = (previous as { content?: unknown }).content;
      if (Array.isArray(previousContent)) {
        for (const block of previousContent) {
          if (!block || typeof block !== "object") {
            continue;
          }
          const typedBlock = block as { type?: unknown; id?: unknown };
          if (!isToolCallBlockType(typedBlock.type) || typeof typedBlock.id !== "string") {
            continue;
          }
          const trimmedId = typedBlock.id.trim();
          if (trimmedId) {
            validToolUseIds.add(trimmedId);
          }
        }
      }
    }

    const nextContent = message.content.filter((block) => {
      if (!block || typeof block !== "object") {
        return true;
      }
      const typedBlock = block as AnthropicToolResultContentBlock;
      if (typedBlock.type !== "toolResult" && typedBlock.type !== "tool") {
        return true;
      }
      if (shouldStripEmbeddedToolResults) {
        changed = true;
        return false;
      }
      const resultIds = extractAnthropicReplayToolResultIds(typedBlock);
      if (resultIds.length === 0) {
        changed = true;
        return false;
      }
      return validToolUseIds.size > 0 && resultIds.some((id) => validToolUseIds.has(id));
    });

    if (nextContent.length === message.content.length) {
      out.push(message);
      continue;
    }

    changed = true;
    if (nextContent.length > 0) {
      out.push({ ...message, content: nextContent });
      continue;
    }

    out.push({
      ...message,
      content: [{ type: "text", text: "[tool results omitted]" }],
    } as AgentMessage);
  }

  return changed ? out : messages;
}

function assistantTurnHasReplayToolCall(message: AgentMessage): boolean {
  if (!message || typeof message !== "object" || message.role !== "assistant") {
    return false;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((block) => isReplayToolCallBlock(block));
}

function stripTrailingAssistantPrefillTurns(messages: AgentMessage[]): AgentMessage[] {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1];
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      break;
    }
    if (assistantTurnHasReplayToolCall(message)) {
      break;
    }
    end -= 1;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

function normalizeToolCallIdsInMessage(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }

  const usedIds = new Set<string>();
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type) || typeof typedBlock.id !== "string") {
      continue;
    }
    const trimmedId = typedBlock.id.trim();
    if (!trimmedId) {
      continue;
    }
    usedIds.add(trimmedId);
  }

  let fallbackIndex = 1;
  const assignedIds = new Set<string>();
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type)) {
      continue;
    }
    if (typeof typedBlock.id === "string") {
      const trimmedId = typedBlock.id.trim();
      if (trimmedId) {
        if (!assignedIds.has(trimmedId)) {
          if (typedBlock.id !== trimmedId) {
            typedBlock.id = trimmedId;
          }
          assignedIds.add(trimmedId);
          continue;
        }
      }
    }

    let fallbackId = "";
    while (!fallbackId || usedIds.has(fallbackId) || assignedIds.has(fallbackId)) {
      fallbackId = `call_auto_${fallbackIndex++}`;
    }
    typedBlock.id = fallbackId;
    usedIds.add(fallbackId);
    assignedIds.add(fallbackId);
  }
}

function trimWhitespaceFromToolCallNamesInMessage(
  message: unknown,
  allowedToolNames?: Set<string>,
): void {
  visitObjectContentBlocks(message, (block) => {
    const typedBlock = block as { type?: unknown; name?: unknown; id?: unknown };
    if (!isToolCallBlockType(typedBlock.type)) {
      return;
    }
    const rawId = typeof typedBlock.id === "string" ? typedBlock.id : undefined;
    if (typeof typedBlock.name === "string") {
      const normalized = normalizeToolCallNameForDispatch(typedBlock.name, allowedToolNames, rawId);
      if (normalized !== typedBlock.name) {
        typedBlock.name = normalized;
      }
      return;
    }
    const inferred = inferToolNameFromToolCallId(rawId, allowedToolNames);
    if (inferred) {
      typedBlock.name = inferred;
    }
  });
  normalizeToolCallIdsInMessage(message);
}

function classifyToolCallMessage(
  message: unknown,
  allowedToolNames?: Set<string>,
):
  | { kind: "none" }
  | { kind: "allowed" }
  | { kind: "incomplete" }
  | { kind: "malformed"; toolName: string }
  | { kind: "unknown"; toolName: string } {
  if (!message || typeof message !== "object") {
    return { kind: "none" };
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return { kind: "none" };
  }

  let unknownToolName: string | undefined;
  let sawToolCall = false;
  let sawAllowedToolCall = false;
  let sawIncompleteToolCall = false;
  let sawBlankStringToolCall = false;
  const hasAllowedToolNames = Boolean(allowedToolNames && allowedToolNames.size > 0);
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; name?: unknown };
    if (!isToolCallBlockType(typedBlock.type)) {
      continue;
    }
    sawToolCall = true;
    const rawBlockName = typedBlock.name;
    const hasStringName = typeof rawBlockName === "string";
    const rawName = hasStringName ? rawBlockName.trim() : "";
    if (!rawName) {
      if (hasStringName) {
        sawBlankStringToolCall = true;
      } else {
        sawIncompleteToolCall = true;
      }
      continue;
    }
    if (!hasAllowedToolNames) {
      continue;
    }
    if (resolveExactAllowedToolName(rawName, allowedToolNames)) {
      sawAllowedToolCall = true;
      continue;
    }
    const normalizedUnknownToolName = normalizeToolName(rawName);
    if (!unknownToolName) {
      unknownToolName = normalizedUnknownToolName;
      continue;
    }
    if (unknownToolName !== normalizedUnknownToolName) {
      sawIncompleteToolCall = true;
    }
  }

  if (!sawToolCall) {
    return { kind: "none" };
  }
  if (!hasAllowedToolNames) {
    return sawBlankStringToolCall
      ? { kind: "malformed", toolName: BLANK_TOOL_CALL_NAME_DESCRIPTION }
      : { kind: "none" };
  }
  if (sawAllowedToolCall) {
    return { kind: "allowed" };
  }
  if (sawBlankStringToolCall && !sawIncompleteToolCall && unknownToolName === undefined) {
    return { kind: "malformed", toolName: BLANK_TOOL_CALL_NAME_DESCRIPTION };
  }
  if (sawIncompleteToolCall) {
    return { kind: "incomplete" };
  }
  return unknownToolName ? { kind: "unknown", toolName: unknownToolName } : { kind: "incomplete" };
}

function rewriteUnknownToolLoopMessage(message: unknown, toolName: string): void {
  if (!message || typeof message !== "object") {
    return;
  }
  (message as { content?: unknown }).content = [
    {
      type: "text",
      text: `I can't use the tool "${toolName}" here because it isn't available. I need to stop retrying it and answer without that tool.`,
    },
  ];
}

function guardUnknownToolLoopInMessage(
  message: unknown,
  state: UnknownToolLoopGuardState,
  params: {
    allowedToolNames?: Set<string>;
    threshold?: number;
    countAttempt: boolean;
    resetOnAllowedTool?: boolean;
    resetOnMissingUnknownTool?: boolean;
    rewriteMalformedBlankToolName?: boolean;
  },
): boolean {
  const toolCallState = classifyToolCallMessage(message, params.allowedToolNames);
  if (toolCallState.kind === "allowed") {
    if (params.resetOnAllowedTool === true) {
      state.lastUnknownToolName = undefined;
      state.count = 0;
    }
    return false;
  }
  if (toolCallState.kind === "malformed") {
    if (params.rewriteMalformedBlankToolName === true) {
      rewriteUnknownToolLoopMessage(message, toolCallState.toolName);
      return true;
    }
    if (params.countAttempt && params.resetOnMissingUnknownTool !== false) {
      state.lastUnknownToolName = undefined;
      state.count = 0;
    }
    return false;
  }
  const threshold = params.threshold;
  if (threshold === undefined || threshold <= 0) {
    return false;
  }
  if (toolCallState.kind !== "unknown") {
    if (params.countAttempt && params.resetOnMissingUnknownTool !== false) {
      state.lastUnknownToolName = undefined;
      state.count = 0;
    }
    return false;
  }
  const unknownToolName = toolCallState.toolName;

  if (!params.countAttempt) {
    if (state.lastUnknownToolName === unknownToolName && state.count > threshold) {
      rewriteUnknownToolLoopMessage(message, unknownToolName);
    }
    return false;
  }

  if (message && typeof message === "object") {
    if (state.countedMessages.has(message)) {
      if (state.lastUnknownToolName === unknownToolName && state.count > threshold) {
        rewriteUnknownToolLoopMessage(message, unknownToolName);
      }
      return true;
    }
    state.countedMessages.add(message);
  }

  if (state.lastUnknownToolName === unknownToolName) {
    state.count += 1;
  } else {
    state.lastUnknownToolName = unknownToolName;
    state.count = 1;
  }

  if (state.count > threshold) {
    rewriteUnknownToolLoopMessage(message, unknownToolName);
  }
  return true;
}

type PromotedTextToolCallBlock = {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  partialArgs: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function createStandaloneTextToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function createPromotedTextToolCallBlock(
  block: PlainTextToolCallBlock,
  name: string,
): PromotedTextToolCallBlock {
  return {
    type: "toolCall",
    id: createStandaloneTextToolCallId(),
    name,
    arguments: block.arguments,
    partialArgs: JSON.stringify(block.arguments),
  };
}

function isRetainableNonVisibleBlock(block: Record<string, unknown>): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

const STANDALONE_TEXT_TOOL_CALL_PROMOTION_STOP_REASONS = new Set<unknown>(["stop"]);
const STANDALONE_TEXT_TOOL_CALL_SCRUB_STOP_REASONS = new Set<unknown>(["stop", "length"]);

function extractStandaloneTextToolCallCandidate(message: unknown):
  | {
      retainedContent: Array<Record<string, unknown>>;
      text: string;
    }
  | undefined {
  return extractStandaloneTextToolCallCandidateForStopReasons(
    message,
    STANDALONE_TEXT_TOOL_CALL_PROMOTION_STOP_REASONS,
  );
}

function extractStandaloneTextToolCallCandidateForStopReasons(
  message: unknown,
  allowedStopReasons: ReadonlySet<unknown>,
):
  | {
      retainedContent: Array<Record<string, unknown>>;
      text: string;
    }
  | undefined {
  const record = asRecord(message);
  if (!record || record.role !== "assistant" || !allowedStopReasons.has(record.stopReason)) {
    return undefined;
  }

  const content = record.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text ? { retainedContent: [], text } : undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }

  const retainedContent: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  for (const block of content) {
    const blockRecord = asRecord(block);
    if (!blockRecord) {
      return undefined;
    }
    if (blockRecord.type === "text") {
      if (typeof blockRecord.text !== "string") {
        return undefined;
      }
      if (blockRecord.text.trim()) {
        textParts.push(blockRecord.text);
      }
      continue;
    }
    if (isRetainableNonVisibleBlock(blockRecord)) {
      retainedContent.push(blockRecord);
      continue;
    }
    return undefined;
  }

  const text = textParts.join("\n").trim();
  return text ? { retainedContent, text } : undefined;
}

function promoteStandaloneTextToolCallMessage(
  message: unknown,
  allowedToolNames?: Set<string>,
): Record<string, unknown> | undefined {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return undefined;
  }
  const candidate = extractStandaloneTextToolCallCandidate(message);
  if (!candidate) {
    return undefined;
  }
  const parsedBlocks = parseStandalonePlainTextToolCallBlocks(candidate.text);
  if (!parsedBlocks) {
    return undefined;
  }

  const toolCalls: PromotedTextToolCallBlock[] = [];
  for (const block of parsedBlocks) {
    const resolvedName = resolveExactAllowedToolName(block.name, allowedToolNames);
    if (!resolvedName) {
      return undefined;
    }
    toolCalls.push(createPromotedTextToolCallBlock(block, resolvedName));
  }

  return {
    ...(message as Record<string, unknown>),
    content: [...candidate.retainedContent, ...toolCalls],
    stopReason: "toolUse",
  };
}

function matchesLiteralPrefix(text: string, literal: string): boolean {
  return literal.startsWith(text) || text.startsWith(literal);
}

function isPlainTextToolNameChar(char: string | undefined): boolean {
  return Boolean(char && /[A-Za-z0-9_-]/.test(char));
}

function isXmlishNameChar(char: string | undefined): boolean {
  return Boolean(char && /[A-Za-z0-9_.:-]/.test(char));
}

function hasAllowedToolNamePrefix(allowedToolNames: Set<string>, prefix: string): boolean {
  return couldNormalizeToolNamePrefixToAllowedTool(prefix, allowedToolNames);
}

function couldStillBeJsonPayload(text: string, start: number): boolean {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  return cursor >= text.length || text[cursor] === "{";
}

function couldStillBeXmlishParameterPayload(text: string, start: number): boolean {
  let cursor = start;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }
  return matchesLiteralPrefix(text.slice(cursor).toLowerCase(), "<parameter=");
}

function couldStillBeBracketedStandaloneToolCall(
  text: string,
  allowedToolNames: Set<string>,
): boolean {
  if (!text.startsWith("[")) {
    return false;
  }

  const toolPrefix = "[tool:";
  if (matchesLiteralPrefix(text, toolPrefix)) {
    if (text.length <= toolPrefix.length) {
      return true;
    }
    let cursor = toolPrefix.length;
    while (isPlainTextToolNameChar(text[cursor])) {
      cursor += 1;
    }
    const name = text.slice(toolPrefix.length, cursor);
    if (!name || !hasAllowedToolNamePrefix(allowedToolNames, name)) {
      return false;
    }
    if (cursor >= text.length) {
      return true;
    }
    if (text[cursor] !== "]") {
      return false;
    }
    if (!resolveExactAllowedToolName(name, allowedToolNames)) {
      return false;
    }
    return (
      couldStillBeJsonPayload(text, cursor + 1) ||
      couldStillBeXmlishParameterPayload(text, cursor + 1)
    );
  }

  let cursor = 1;
  while (isPlainTextToolNameChar(text[cursor])) {
    cursor += 1;
  }
  const name = text.slice(1, cursor);
  if (!name || !hasAllowedToolNamePrefix(allowedToolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (text[cursor] !== "]") {
    return false;
  }
  if (!resolveExactAllowedToolName(name, allowedToolNames)) {
    return false;
  }

  cursor += 1;
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (text[cursor] === "\r") {
    if (cursor + 1 >= text.length) {
      return true;
    }
    const payloadStart = text[cursor + 1] === "\n" ? cursor + 2 : cursor + 1;
    return (
      couldStillBeJsonPayload(text, payloadStart) ||
      couldStillBeXmlishParameterPayload(text, payloadStart)
    );
  }
  if (text[cursor] !== "\n") {
    return false;
  }
  return (
    couldStillBeJsonPayload(text, cursor + 1) ||
    couldStillBeXmlishParameterPayload(text, cursor + 1)
  );
}

function couldStillBeXmlishFunctionToolCall(text: string, allowedToolNames: Set<string>): boolean {
  const marker = "<function=";
  const lowerText = text.toLowerCase();
  if (!matchesLiteralPrefix(lowerText, marker)) {
    return false;
  }
  if (text.length <= marker.length) {
    return true;
  }

  let cursor = marker.length;
  while (isXmlishNameChar(text[cursor])) {
    cursor += 1;
  }
  const name = text.slice(marker.length, cursor);
  if (!name || !hasAllowedToolNamePrefix(allowedToolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (text[cursor] !== ">") {
    return false;
  }
  if (!resolveExactAllowedToolName(name, allowedToolNames)) {
    return false;
  }
  return couldStillBeXmlishParameterPayload(text, cursor + 1);
}

function couldStillBeHarmonyStandaloneToolCall(
  text: string,
  allowedToolNames: Set<string>,
): boolean {
  const channelMarker = "<|channel|>";
  let cursor = 0;
  if (matchesLiteralPrefix(text, channelMarker)) {
    if (text.length <= channelMarker.length) {
      return true;
    }
    cursor = channelMarker.length;
  }

  const rest = text.slice(cursor);
  const channel = ["commentary", "analysis", "final"].find((candidate) =>
    matchesLiteralPrefix(rest, candidate),
  );
  if (!channel) {
    return false;
  }
  if (rest.length <= channel.length) {
    return true;
  }

  cursor += channel.length;
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }

  const toMarker = "to=";
  const toRest = text.slice(cursor);
  if (!matchesLiteralPrefix(toRest, toMarker)) {
    return false;
  }
  if (toRest.length <= toMarker.length) {
    return true;
  }

  cursor += toMarker.length;
  const nameStart = cursor;
  while (isPlainTextToolNameChar(text[cursor])) {
    cursor += 1;
  }
  const name = text.slice(nameStart, cursor);
  if (!name || !hasAllowedToolNamePrefix(allowedToolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }

  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (!resolveExactAllowedToolName(name, allowedToolNames)) {
    return false;
  }

  const codeMarker = "code";
  const codeRest = text.slice(cursor);
  if (!matchesLiteralPrefix(codeRest, codeMarker)) {
    return false;
  }
  if (codeRest.length <= codeMarker.length) {
    return true;
  }

  cursor += codeMarker.length;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
  }

  const messageMarker = "<|message|>";
  const messageRest = text.slice(cursor);
  if (matchesLiteralPrefix(messageRest, messageMarker)) {
    return true;
  }
  return text[cursor] === "{";
}

type StandaloneTextToolCallBufferState = "possible" | "impossible" | "over-cap";

function findJsonObjectEnd(text: string, start: number): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return null;
}

function skipSerializedToolCallTrailingLineBreak(text: string, cursor: number): number {
  if (text[cursor] === "\r") {
    return text[cursor + 1] === "\n" ? cursor + 2 : cursor + 1;
  }
  return text[cursor] === "\n" ? cursor + 1 : cursor;
}

function consumeJsonToolClosingMarker(text: string, cursor: number): number {
  let markerStart = cursor;
  while (markerStart < text.length && /\s/.test(text[markerStart] ?? "")) {
    markerStart += 1;
  }
  const rest = text.slice(markerStart);
  if (rest.startsWith("[END_TOOL_REQUEST]")) {
    return skipSerializedToolCallTrailingLineBreak(text, markerStart + "[END_TOOL_REQUEST]".length);
  }
  const bracketClose = /^\[\/[A-Za-z0-9_-]+\]/.exec(rest);
  if (bracketClose) {
    return skipSerializedToolCallTrailingLineBreak(text, markerStart + bracketClose[0].length);
  }
  const harmonyClose = "<|call|>";
  if (rest.startsWith(harmonyClose)) {
    return skipSerializedToolCallTrailingLineBreak(text, markerStart + harmonyClose.length);
  }
  return skipSerializedToolCallTrailingLineBreak(text, cursor);
}

function findBracketedJsonPayloadStart(text: string): number | null {
  if (!text.startsWith("[")) {
    return null;
  }
  const close = text.indexOf("]");
  if (close === -1) {
    return null;
  }
  let cursor = close + 1;
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  cursor = skipSerializedToolCallTrailingLineBreak(text, cursor);
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  return text[cursor] === "{" ? cursor : null;
}

function findHarmonyJsonPayloadStart(text: string): number | null {
  const channelMarker = "<|channel|>";
  let cursor = 0;
  if (text.startsWith(channelMarker)) {
    cursor = channelMarker.length;
  }
  const rest = text.slice(cursor);
  const channel = ["commentary", "analysis", "final"].find((candidate) =>
    rest.startsWith(candidate),
  );
  if (!channel) {
    return null;
  }
  cursor += channel.length;
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  const toMarker = "to=";
  if (!text.slice(cursor).startsWith(toMarker)) {
    return null;
  }
  cursor += toMarker.length;
  const nameStart = cursor;
  while (isPlainTextToolNameChar(text[cursor])) {
    cursor += 1;
  }
  if (cursor === nameStart) {
    return null;
  }
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  const codeMarker = "code";
  if (!text.slice(cursor).startsWith(codeMarker)) {
    return null;
  }
  cursor += codeMarker.length;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  const messageMarker = "<|message|>";
  if (text.slice(cursor).startsWith(messageMarker)) {
    cursor += messageMarker.length;
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
      cursor += 1;
    }
  }
  return text[cursor] === "{" ? cursor : null;
}

function findXmlishToolCallEnd(text: string): number | null {
  let cursor: number;
  const xmlFunction = /^<function=[A-Za-z0-9_.:-]+>/i.exec(text);
  if (xmlFunction) {
    cursor = xmlFunction[0].length;
  } else {
    const bracketed = /^\[(?:tool:)?[A-Za-z0-9_-]+\]/.exec(text);
    if (!bracketed) {
      return null;
    }
    cursor = bracketed[0].length;
    while (text[cursor] === " " || text[cursor] === "\t") {
      cursor += 1;
    }
    cursor = skipSerializedToolCallTrailingLineBreak(text, cursor);
  }

  const lowerText = text.toLowerCase();
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  if (!lowerText.slice(cursor).startsWith("<parameter=")) {
    return null;
  }

  while (cursor < text.length) {
    const parameterClose = lowerText.indexOf("</parameter>", cursor);
    if (parameterClose === -1) {
      return null;
    }
    cursor = parameterClose + "</parameter>".length;
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
      cursor += 1;
    }
    if (lowerText.slice(cursor).startsWith("</function>")) {
      return skipSerializedToolCallTrailingLineBreak(text, cursor + "</function>".length);
    }
    if (!lowerText.slice(cursor).startsWith("<parameter=")) {
      return skipSerializedToolCallTrailingLineBreak(text, cursor);
    }
  }
  return null;
}

function hasExactSerializedToolCallPrefix(text: string, allowedToolNames: Set<string>): boolean {
  const bracketed = /^\[(?:tool:)?([A-Za-z0-9_-]+)\]/.exec(text);
  if (bracketed?.[1]) {
    return Boolean(resolveExactAllowedToolName(bracketed[1], allowedToolNames));
  }
  const xmlish = /^<function=([A-Za-z0-9_.:-]+)>/i.exec(text);
  if (xmlish?.[1]) {
    return Boolean(resolveExactAllowedToolName(xmlish[1], allowedToolNames));
  }
  const harmony =
    /^(?:<\|channel\|>)?(?:commentary|analysis|final)\s+to=([A-Za-z0-9_-]+)\s+code\b/.exec(text);
  return Boolean(harmony?.[1] && resolveExactAllowedToolName(harmony[1], allowedToolNames));
}

function stripCompleteSerializedToolCallPrefix(
  text: string,
  allowedToolNames?: Set<string>,
): string | null {
  if (allowedToolNames && !hasExactSerializedToolCallPrefix(text, allowedToolNames)) {
    return null;
  }
  const xmlishEnd = findXmlishToolCallEnd(text);
  if (xmlishEnd !== null) {
    return text.slice(xmlishEnd);
  }
  const jsonStart = findBracketedJsonPayloadStart(text) ?? findHarmonyJsonPayloadStart(text);
  if (jsonStart === null) {
    return null;
  }
  const jsonEnd = findJsonObjectEnd(text, jsonStart);
  if (jsonEnd === null) {
    return null;
  }
  return text.slice(consumeJsonToolClosingMarker(text, jsonEnd));
}

function stripSerializedToolCallPrefixes(
  text: string,
  allowedToolNames: Set<string>,
): string | null {
  let current = text;
  let changed = false;
  for (let count = 0; count < 32; count += 1) {
    const next = stripCompleteSerializedToolCallPrefix(current.trimStart(), allowedToolNames);
    if (next === null) {
      if (changed && hasExactSerializedToolCallPrefix(current.trimStart(), allowedToolNames)) {
        return "";
      }
      return changed ? current : null;
    }
    changed = true;
    current = next;
    if (!current.trim()) {
      return current;
    }
  }
  return hasExactSerializedToolCallPrefix(current.trimStart(), allowedToolNames) ? "" : current;
}

function getStandaloneTextToolCallBufferState(
  text: string,
  allowedToolNames: Set<string>,
): StandaloneTextToolCallBufferState {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) {
    return text.length > TEXT_TOOL_CALL_BUFFER_MAX_CHARS ? "impossible" : "possible";
  }
  const toolCallLike =
    couldStillBeBracketedStandaloneToolCall(trimmed, allowedToolNames) ||
    couldStillBeXmlishFunctionToolCall(trimmed, allowedToolNames) ||
    couldStillBeHarmonyStandaloneToolCall(trimmed, allowedToolNames);
  if (!toolCallLike) {
    return "impossible";
  }
  if (text.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS) {
    return "possible";
  }
  const textAfterCompleteToolBlocks = stripSerializedToolCallPrefixes(trimmed, allowedToolNames);
  return textAfterCompleteToolBlocks !== null && textAfterCompleteToolBlocks.trim()
    ? "impossible"
    : "over-cap";
}

function appendTextToolCallBuffer(bufferedText: string, event: Record<string, unknown>): string {
  const text = getTextToolCallEventText(event);
  if (text === undefined) {
    return bufferedText;
  }
  if (typeof event.content === "string" && !bufferedText) {
    return text;
  }
  return typeof event.delta === "string" ? bufferedText + text : bufferedText;
}

function getTextToolCallEventText(event: Record<string, unknown>): string | undefined {
  if (typeof event.delta === "string") {
    return event.delta;
  }
  return typeof event.content === "string" ? event.content : undefined;
}

function hasSuppressedToolCallClosingMarker(text: string): boolean {
  if (!text) {
    return false;
  }
  const lowerText = text.toLowerCase();
  return (
    lowerText.includes("</parameter>") ||
    lowerText.includes("</function>") ||
    text.includes("[END_TOOL_REQUEST]") ||
    text.includes("<|call|>") ||
    text.includes("}") ||
    /\[\/[A-Za-z0-9_.:-]+\]/.test(text)
  );
}

function shouldRescanSuppressedTextToolCallBuffer(
  previousBufferedText: string,
  event: Record<string, unknown>,
): boolean {
  const eventText = getTextToolCallEventText(event);
  if (!eventText) {
    return false;
  }
  return hasSuppressedToolCallClosingMarker(
    previousBufferedText.slice(-TEXT_TOOL_CALL_SUPPRESSED_MARKER_SCAN_CHARS) + eventText,
  );
}

function appendSuppressedTextToolCallBuffer(
  bufferedText: string,
  event: Record<string, unknown>,
): { changed: boolean; scanText: string; text: string } {
  const nextText = appendTextToolCallBuffer(bufferedText, event);
  if (nextText === bufferedText) {
    return { changed: false, scanText: bufferedText, text: bufferedText };
  }
  return {
    changed: true,
    scanText: nextText,
    text: truncateSuppressedTextToolCallBuffer(nextText),
  };
}

function truncateSuppressedTextToolCallBuffer(text: string): string {
  if (text.length <= TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS) {
    return text;
  }
  return (
    text.slice(0, TEXT_TOOL_CALL_BUFFER_MAX_CHARS) +
    text.slice(-TEXT_TOOL_CALL_SUPPRESSED_TAIL_CHARS)
  );
}

function createPromotedToolCallEvents(
  message: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const content = Array.isArray(message.content) ? message.content : [];
  const events: Array<Record<string, unknown>> = [];
  content.forEach((block, contentIndex) => {
    const record = asRecord(block);
    if (record?.type !== "toolCall") {
      return;
    }
    events.push({ type: "toolcall_start", contentIndex, partial: message });
    events.push({
      type: "toolcall_delta",
      contentIndex,
      delta: typeof record.partialArgs === "string" ? record.partialArgs : "{}",
      partial: message,
    });
  });
  return events;
}

function shouldSuppressBufferedTextBlock(blockText: string, bufferedText: string): boolean {
  const normalizedBlock = blockText.trim();
  const normalizedBuffer = bufferedText.trim();
  const normalizedSuppressedPrefix = bufferedText.slice(0, TEXT_TOOL_CALL_BUFFER_MAX_CHARS).trim();
  return (
    Boolean(normalizedBlock && normalizedBuffer) &&
    (normalizedBuffer.startsWith(normalizedBlock) ||
      normalizedBlock.startsWith(normalizedBuffer) ||
      (bufferedText.length >= TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS &&
        Boolean(normalizedSuppressedPrefix) &&
        normalizedBlock.startsWith(normalizedSuppressedPrefix)))
  );
}

function scrubBufferedTextFromContent(
  content: unknown,
  bufferedText: string,
  options?: { onlyTextIndex?: unknown; preserveEmptyTextBlocks?: boolean },
): { changed: boolean; content: unknown } {
  if (Array.isArray(content)) {
    if (typeof options?.onlyTextIndex === "number") {
      const block = content[options.onlyTextIndex];
      const record = asRecord(block);
      if (
        record?.type !== "text" ||
        typeof record.text !== "string" ||
        !shouldSuppressBufferedTextBlock(record.text, bufferedText)
      ) {
        return { changed: false, content };
      }
      const nextContent = [...content];
      if (options.preserveEmptyTextBlocks) {
        nextContent[options.onlyTextIndex] = { ...record, text: "" };
      } else {
        nextContent.splice(options.onlyTextIndex, 1);
      }
      return { changed: true, content: nextContent };
    }

    const joinedText = content
      .map((block) => {
        const record = asRecord(block);
        return record?.type === "text" && typeof record.text === "string" ? record.text : undefined;
      })
      .filter((text): text is string => Boolean(text?.trim()))
      .join("\n");
    if (joinedText && shouldSuppressBufferedTextBlock(joinedText, bufferedText)) {
      const normalizedBuffer = bufferedText.trim();
      let accumulated = "";
      let suppressingBufferedPrefix = true;
      let changed = false;
      const nextContent = content.flatMap((block) => {
        const record = asRecord(block);
        if (
          suppressingBufferedPrefix &&
          record?.type === "text" &&
          typeof record.text === "string" &&
          record.text.trim()
        ) {
          const nextAccumulated = accumulated ? `${accumulated}\n${record.text}` : record.text;
          const normalizedAccumulated = nextAccumulated.trim();
          const isBufferedPrefix = normalizedBuffer.startsWith(normalizedAccumulated);
          const coversBufferedText = normalizedAccumulated.startsWith(normalizedBuffer);
          if (!isBufferedPrefix && !coversBufferedText) {
            suppressingBufferedPrefix = false;
            return [block];
          }
          accumulated = nextAccumulated;
          suppressingBufferedPrefix = !coversBufferedText;
          changed = true;
          return options?.preserveEmptyTextBlocks ? [{ ...record, text: "" }] : [];
        }
        return [block];
      });
      return changed ? { changed, content: nextContent } : { changed: false, content };
    }

    let changed = false;
    const nextContent = content.flatMap((block) => {
      const record = asRecord(block);
      if (
        record?.type === "text" &&
        typeof record.text === "string" &&
        shouldSuppressBufferedTextBlock(record.text, bufferedText)
      ) {
        changed = true;
        return options?.preserveEmptyTextBlocks ? [{ ...record, text: "" }] : [];
      }
      return [block];
    });
    return changed ? { changed, content: nextContent } : { changed: false, content };
  }
  if (typeof content === "string" && shouldSuppressBufferedTextBlock(content, bufferedText)) {
    return { changed: true, content: "" };
  }
  return { changed: false, content };
}

function stripPlainTextToolCallsFromContent(
  content: unknown,
  allowedToolNames: Set<string>,
  options?: { preserveEmptyTextBlocks?: boolean },
): {
  changed: boolean;
  content: unknown;
} {
  if (Array.isArray(content)) {
    const textBlocks = content
      .map((block, index) => ({ index, record: asRecord(block) }))
      .filter(
        (entry): entry is { index: number; record: Record<string, unknown> } =>
          entry.record?.type === "text" && typeof entry.record.text === "string",
      );
    const joinedText = textBlocks.map((entry) => String(entry.record.text)).join("\n");
    if (joinedText.trim()) {
      const strippedJoined = stripSerializedToolCallPrefixes(joinedText.trim(), allowedToolNames);
      if (strippedJoined !== null && strippedJoined !== joinedText) {
        const firstTextIndex = textBlocks[0]?.index;
        const nextContent = content.flatMap((block, index) => {
          const record = asRecord(block);
          if (record?.type !== "text" || typeof record.text !== "string") {
            return [block];
          }
          if (options?.preserveEmptyTextBlocks) {
            return [
              {
                ...record,
                text: index === firstTextIndex && strippedJoined.trim() ? strippedJoined : "",
              },
            ];
          }
          return index === firstTextIndex && strippedJoined.trim()
            ? [{ ...record, text: strippedJoined }]
            : [];
        });
        return { changed: true, content: nextContent };
      }
    }

    let changed = false;
    const nextContent: unknown[] = [];
    for (const block of content) {
      const record = asRecord(block);
      if (record?.type !== "text" || typeof record.text !== "string") {
        nextContent.push(block);
        continue;
      }
      const strippedText = stripSerializedToolCallPrefixes(record.text, allowedToolNames);
      if (strippedText === null || strippedText === record.text) {
        nextContent.push(block);
        continue;
      }
      changed = true;
      if (strippedText.trim()) {
        nextContent.push({ ...record, text: strippedText });
      } else if (options?.preserveEmptyTextBlocks) {
        nextContent.push({ ...record, text: "" });
      }
    }
    return changed ? { changed, content: nextContent } : { changed: false, content };
  }
  if (typeof content === "string") {
    const strippedText = stripSerializedToolCallPrefixes(content, allowedToolNames);
    if (strippedText !== null && strippedText !== content) {
      return { changed: true, content: strippedText };
    }
  }
  return { changed: false, content };
}

function scrubPlainTextToolCallContent(
  content: unknown,
  bufferedText: string,
  allowedToolNames: Set<string>,
  options?: { onlyTextIndex?: unknown; preserveEmptyTextBlocks?: boolean },
): { changed: boolean; content: unknown } {
  const scrubbed = scrubBufferedTextFromContent(content, bufferedText, options);
  const stripped =
    options?.onlyTextIndex === undefined
      ? stripPlainTextToolCallsFromContent(scrubbed.content, allowedToolNames, options)
      : { changed: false, content: scrubbed.content };
  return stripped.changed ? stripped : scrubbed;
}

function shouldPreserveEmptyTextBlocksForEventIndex(
  content: unknown,
  bufferedText: string,
  allowedToolNames: Set<string>,
  eventContentIndex: unknown,
): boolean {
  if (
    typeof eventContentIndex !== "number" ||
    !Number.isInteger(eventContentIndex) ||
    eventContentIndex < 0 ||
    !Array.isArray(content)
  ) {
    return false;
  }
  const currentBlock = content[eventContentIndex];
  if (currentBlock === undefined) {
    return false;
  }
  const scrubbed = scrubPlainTextToolCallContent(content, bufferedText, allowedToolNames);
  return (
    scrubbed.changed &&
    Array.isArray(scrubbed.content) &&
    scrubbed.content[eventContentIndex] !== currentBlock
  );
}

function appendReclassifiedVisibleDelta(
  visibleText: string,
  event: Record<string, unknown>,
): string {
  return typeof event.delta === "string" ? `${visibleText}${event.delta}` : visibleText;
}

function isAllowedTextToolCallLikeEvent(
  event: Record<string, unknown>,
  allowedToolNames: Set<string>,
): boolean {
  const text = getTextToolCallEventText(event);
  return Boolean(
    text?.trim() && getStandaloneTextToolCallBufferState(text, allowedToolNames) !== "impossible",
  );
}

function scrubBufferedTextFromPartial(
  event: Record<string, unknown>,
  bufferedText: string,
  allowedToolNames: Set<string>,
  contentIndex?: unknown,
  options?: { preserveEmptyTextBlocks?: boolean },
): Record<string, unknown> {
  const partial = asRecord(event.partial);
  if (!partial) {
    return event;
  }
  const preserveEmptyTextBlocks =
    options?.preserveEmptyTextBlocks === true ||
    shouldPreserveEmptyTextBlocksForEventIndex(
      partial.content,
      bufferedText,
      allowedToolNames,
      event.contentIndex,
    );
  const scrubbed = scrubPlainTextToolCallContent(partial.content, bufferedText, allowedToolNames, {
    onlyTextIndex: contentIndex,
    preserveEmptyTextBlocks,
  });
  if (!scrubbed.changed) {
    return event;
  }
  return {
    ...event,
    partial: {
      ...partial,
      content: scrubbed.content,
    },
  };
}

function scrubBufferedTextFromMessage(
  event: Record<string, unknown>,
  bufferedText: string,
  allowedToolNames: Set<string>,
  contentIndex?: unknown,
): Record<string, unknown> {
  const message = asRecord(event.message);
  if (!message) {
    return event;
  }
  const scrubbed = scrubPlainTextToolCallContent(message.content, bufferedText, allowedToolNames, {
    onlyTextIndex: contentIndex,
  });
  if (!scrubbed.changed) {
    return event;
  }
  return {
    ...event,
    message: {
      ...message,
      content: scrubbed.content,
    },
  };
}

function scrubBufferedTextFromError(
  event: Record<string, unknown>,
  bufferedText: string,
  allowedToolNames: Set<string>,
  contentIndex?: unknown,
): Record<string, unknown> {
  const error = asRecord(event.error);
  if (!error) {
    return event;
  }
  const scrubbed = scrubPlainTextToolCallContent(error.content, bufferedText, allowedToolNames, {
    onlyTextIndex: contentIndex,
  });
  if (!scrubbed.changed) {
    return event;
  }
  return {
    ...event,
    error: {
      ...error,
      content: scrubbed.content,
    },
  };
}

function replaceTextContentWithVisibleSuffix(
  record: Record<string, unknown>,
  visibleText: string,
  contentIndex?: unknown,
  allowedToolNames?: Set<string>,
): Record<string, unknown> {
  if (typeof record.content === "string") {
    return { ...record, content: visibleText };
  }
  if (!Array.isArray(record.content)) {
    return record;
  }
  if (typeof contentIndex === "number") {
    const content = record.content.flatMap((block, index) => {
      if (index !== contentIndex) {
        return [block];
      }
      const blockRecord = asRecord(block);
      if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
        return [block];
      }
      return visibleText.trim() ? [{ ...blockRecord, text: visibleText }] : [];
    });
    return { ...record, content };
  }
  const textBlockCount = record.content.filter((block) => {
    const blockRecord = asRecord(block);
    return blockRecord?.type === "text" && typeof blockRecord.text === "string";
  }).length;
  if (textBlockCount !== 1) {
    if (!allowedToolNames) {
      return record;
    }
    let replaced = false;
    const content = record.content.flatMap((block) => {
      const blockRecord = asRecord(block);
      if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
        return [block];
      }
      if (replaced) {
        return [];
      }
      if (!hasExactSerializedToolCallPrefix(blockRecord.text.trimStart(), allowedToolNames)) {
        return [block];
      }
      replaced = true;
      return visibleText.trim() ? [{ ...blockRecord, text: visibleText }] : [];
    });
    return replaced ? { ...record, content } : record;
  }
  let replaced = false;
  const content = record.content.flatMap((block) => {
    const blockRecord = asRecord(block);
    if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
      return [block];
    }
    if (replaced) {
      return [];
    }
    replaced = true;
    return visibleText.trim() ? [{ ...blockRecord, text: visibleText }] : [];
  });
  return { ...record, content };
}

function scrubReclassifiedMixedTextFromPartial(
  event: Record<string, unknown>,
  visibleText: string,
  contentIndex?: unknown,
): Record<string, unknown> {
  const partial = asRecord(event.partial);
  if (!partial) {
    return event;
  }
  return {
    ...event,
    partial: replaceTextContentWithVisibleSuffix(partial, visibleText, contentIndex),
  };
}

function scrubOverCapStandaloneTextToolCallMessage(
  message: unknown,
  allowedToolNames: Set<string>,
): Record<string, unknown> | undefined {
  const record = asRecord(message);
  const candidate = extractStandaloneTextToolCallCandidateForStopReasons(
    message,
    STANDALONE_TEXT_TOOL_CALL_SCRUB_STOP_REASONS,
  );
  if (!record || !candidate) {
    return undefined;
  }
  const bufferState = getStandaloneTextToolCallBufferState(candidate.text, allowedToolNames);
  if (bufferState === "impossible") {
    if (candidate.text.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS) {
      return undefined;
    }
    const visibleText = stripSerializedToolCallPrefixes(candidate.text, allowedToolNames);
    if (!visibleText?.trim()) {
      return undefined;
    }
    const replaced = replaceTextContentWithVisibleSuffix(
      record,
      visibleText,
      undefined,
      allowedToolNames,
    );
    if (replaced !== record) {
      return replaced;
    }
    if (Array.isArray(record.content)) {
      let changed = false;
      const content = record.content.flatMap((block) => {
        const blockRecord = asRecord(block);
        if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
          return [block];
        }
        if (
          blockRecord.text.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS ||
          getStandaloneTextToolCallBufferState(blockRecord.text, allowedToolNames) !== "over-cap"
        ) {
          return [block];
        }
        changed = true;
        const blockVisibleText = stripSerializedToolCallPrefixes(
          blockRecord.text,
          allowedToolNames,
        );
        return blockVisibleText?.trim() ? [{ ...blockRecord, text: blockVisibleText }] : [];
      });
      return changed ? { ...record, content } : undefined;
    }
    return undefined;
  }
  if (bufferState !== "over-cap") {
    return undefined;
  }
  const scrubbed = scrubPlainTextToolCallContent(record.content, candidate.text, allowedToolNames);
  return {
    ...record,
    content: scrubbed.content,
  };
}

function createScrubbedTextDeltaEvent(
  event: Record<string, unknown>,
  text: string,
): Record<string, unknown> {
  const partial = asRecord(event.partial);
  const syntheticContent =
    typeof event.contentIndex === "number"
      ? Array.from({ length: event.contentIndex + 1 }, (_, index) => ({
          type: "text",
          text: index === event.contentIndex ? text : "",
        }))
      : [{ type: "text", text }];
  const scrubbedPartial = partial
    ? replaceTextContentWithVisibleSuffix(partial, text, event.contentIndex)
    : { role: "assistant", content: syntheticContent };
  const eventWithoutTextEndContent = { ...event };
  delete eventWithoutTextEndContent.content;
  return {
    ...eventWithoutTextEndContent,
    type: "text_delta",
    delta: text,
    partial: scrubbedPartial,
  };
}

function wrapStreamPromoteStandaloneTextToolCalls(
  stream: ReturnType<typeof streamSimple>,
  allowedToolNames: Set<string>,
): ReturnType<typeof streamSimple> {
  const normalizedMessages = new WeakMap<
    object,
    { kind: "promoted" | "scrubbed"; message: Record<string, unknown> }
  >();
  const normalizeMessage = (
    message: unknown,
  ): { kind: "promoted" | "scrubbed"; message: Record<string, unknown> } | undefined => {
    if (!message || typeof message !== "object") {
      return undefined;
    }
    const cached = normalizedMessages.get(message);
    if (cached) {
      return cached;
    }
    const promoted = promoteStandaloneTextToolCallMessage(message, allowedToolNames);
    if (promoted) {
      const result = { kind: "promoted" as const, message: promoted };
      normalizedMessages.set(message, result);
      return result;
    }
    const scrubbed = scrubOverCapStandaloneTextToolCallMessage(message, allowedToolNames);
    if (scrubbed) {
      const result = { kind: "scrubbed" as const, message: scrubbed };
      normalizedMessages.set(message, result);
      return result;
    }
    return undefined;
  };

  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    return (normalizeMessage(message)?.message ?? message) as Awaited<
      ReturnType<typeof originalResult>
    >;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<unknown> })[
    Symbol.asyncIterator
  ] = async function* () {
    const bufferedEvents: unknown[] = [];
    let bufferedText = "";
    let suppressingOverCapTextToolCall = false;
    let suppressedTextContentIndex: unknown;
    let hasSuppressedTextContentIndex = false;
    let reclassifiedMixedTextContentIndex: unknown;
    let hasReclassifiedMixedTextContentIndex = false;
    let scrubReclassifiedMixedTextFromDone = false;
    let reclassifiedMixedVisibleText: string | undefined;
    const isBufferedTextEvent = (bufferedEvent: unknown): boolean => {
      const bufferedRecord = asRecord(bufferedEvent);
      const bufferedType = typeof bufferedRecord?.type === "string" ? bufferedRecord.type : "";
      return (
        bufferedType === "text_start" ||
        bufferedType === "text_delta" ||
        bufferedType === "text_end"
      );
    };
    const flushBufferedEvents = () => {
      const events = bufferedEvents.splice(0);
      bufferedText = "";
      return events;
    };
    function* flushScrubbedBufferedNonTextEvents(resetBufferedText: boolean) {
      const events = bufferedEvents.splice(0);
      const textToScrub = bufferedText;
      if (resetBufferedText) {
        bufferedText = "";
      }
      for (const bufferedEvent of events) {
        if (isBufferedTextEvent(bufferedEvent)) {
          continue;
        }
        const bufferedRecord = asRecord(bufferedEvent);
        yield bufferedRecord
          ? scrubBufferedTextFromPartial(
              bufferedRecord,
              textToScrub,
              allowedToolNames,
              hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
              { preserveEmptyTextBlocks: suppressingOverCapTextToolCall },
            )
          : bufferedEvent;
      }
    }
    function* suppressBufferedTextEvents() {
      suppressingOverCapTextToolCall = true;
      yield* flushScrubbedBufferedNonTextEvents(false);
    }

    const iterator = originalAsyncIterator();
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          break;
        }
        const event = next.value;
        const record = asRecord(event);
        if (!record) {
          yield event;
          continue;
        }
        const type = typeof record?.type === "string" ? record.type : "";
        if (type === "text_start" || type === "text_delta" || type === "text_end") {
          if (
            type === "text_end" &&
            hasReclassifiedMixedTextContentIndex &&
            record.contentIndex === reclassifiedMixedTextContentIndex
          ) {
            continue;
          }
          if (
            scrubReclassifiedMixedTextFromDone &&
            reclassifiedMixedVisibleText !== undefined &&
            hasReclassifiedMixedTextContentIndex &&
            record.contentIndex === reclassifiedMixedTextContentIndex
          ) {
            reclassifiedMixedVisibleText = appendReclassifiedVisibleDelta(
              reclassifiedMixedVisibleText,
              record,
            );
            yield scrubReclassifiedMixedTextFromPartial(
              record,
              reclassifiedMixedVisibleText,
              reclassifiedMixedTextContentIndex,
            );
            continue;
          }
          if (suppressingOverCapTextToolCall) {
            if (
              hasSuppressedTextContentIndex &&
              record.contentIndex !== suppressedTextContentIndex
            ) {
              if (isAllowedTextToolCallLikeEvent(record, allowedToolNames)) {
                continue;
              }
              yield scrubBufferedTextFromPartial(
                record,
                bufferedText,
                allowedToolNames,
                suppressedTextContentIndex,
                { preserveEmptyTextBlocks: true },
              );
              continue;
            }
            const previousBufferedText = bufferedText;
            const appended = appendSuppressedTextToolCallBuffer(bufferedText, record);
            bufferedText = appended.text;
            const shouldRescan =
              appended.changed &&
              shouldRescanSuppressedTextToolCallBuffer(previousBufferedText, record);
            const bufferState = shouldRescan
              ? getStandaloneTextToolCallBufferState(appended.scanText, allowedToolNames)
              : "over-cap";
            if (bufferState === "impossible") {
              const visibleText =
                stripSerializedToolCallPrefixes(appended.scanText, allowedToolNames) ?? "";
              yield* flushScrubbedBufferedNonTextEvents(true);
              suppressingOverCapTextToolCall = false;
              suppressedTextContentIndex = undefined;
              hasSuppressedTextContentIndex = false;
              reclassifiedMixedTextContentIndex = record.contentIndex;
              hasReclassifiedMixedTextContentIndex = true;
              scrubReclassifiedMixedTextFromDone = true;
              reclassifiedMixedVisibleText = visibleText;
              if (visibleText.trim()) {
                yield createScrubbedTextDeltaEvent(record, visibleText);
              }
            }
            continue;
          }
          bufferedEvents.push(event);
          bufferedText = appendTextToolCallBuffer(bufferedText, record);
          const scanBufferedText = truncateSuppressedTextToolCallBuffer(bufferedText);
          const scanWasTruncated = scanBufferedText.length !== bufferedText.length;
          const bufferState = getStandaloneTextToolCallBufferState(
            scanBufferedText,
            allowedToolNames,
          );
          if (bufferState === "impossible") {
            const visibleText =
              !scanWasTruncated && bufferedText.length > TEXT_TOOL_CALL_BUFFER_MAX_CHARS
                ? stripSerializedToolCallPrefixes(bufferedText.trimStart(), allowedToolNames)
                : null;
            if (visibleText?.trim()) {
              yield* flushScrubbedBufferedNonTextEvents(true);
              reclassifiedMixedTextContentIndex = record.contentIndex;
              hasReclassifiedMixedTextContentIndex = true;
              scrubReclassifiedMixedTextFromDone = true;
              reclassifiedMixedVisibleText = visibleText;
              yield createScrubbedTextDeltaEvent(record, visibleText);
            } else if (
              scanWasTruncated &&
              stripSerializedToolCallPrefixes(scanBufferedText.trimStart(), allowedToolNames) !==
                null
            ) {
              bufferedText = scanBufferedText;
              suppressedTextContentIndex = record.contentIndex;
              hasSuppressedTextContentIndex = true;
              yield* suppressBufferedTextEvents();
            } else {
              yield* flushBufferedEvents();
            }
          } else if (bufferState === "over-cap") {
            bufferedText = scanBufferedText;
            suppressedTextContentIndex = record.contentIndex;
            hasSuppressedTextContentIndex = true;
            yield* suppressBufferedTextEvents();
          }
          continue;
        }

        if (type === "done") {
          const scrubbedNonStopMessage =
            record.reason === "stop"
              ? undefined
              : scrubOverCapStandaloneTextToolCallMessage(record.message, allowedToolNames);
          const normalizedMessage =
            record.reason === "stop"
              ? normalizeMessage(record.message)
              : scrubbedNonStopMessage
                ? { kind: "scrubbed" as const, message: scrubbedNonStopMessage }
                : undefined;
          if (normalizedMessage?.kind === "promoted") {
            yield* flushScrubbedBufferedNonTextEvents(true);
            suppressingOverCapTextToolCall = false;
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            yield* createPromotedToolCallEvents(normalizedMessage.message);
            yield { ...record, reason: "toolUse", message: normalizedMessage.message };
            continue;
          }
          if (normalizedMessage?.kind === "scrubbed") {
            yield* flushScrubbedBufferedNonTextEvents(true);
            suppressingOverCapTextToolCall = false;
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            yield { ...record, message: normalizedMessage.message };
            continue;
          }
          const mixedMessageRecord = scrubReclassifiedMixedTextFromDone
            ? asRecord(record.message)
            : undefined;
          const strippedMixedMessage =
            mixedMessageRecord && reclassifiedMixedVisibleText !== undefined
              ? replaceTextContentWithVisibleSuffix(
                  mixedMessageRecord,
                  reclassifiedMixedVisibleText,
                  hasReclassifiedMixedTextContentIndex
                    ? reclassifiedMixedTextContentIndex
                    : undefined,
                )
              : undefined;
          if (strippedMixedMessage) {
            yield* flushScrubbedBufferedNonTextEvents(true);
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            yield { ...record, message: strippedMixedMessage };
            continue;
          }
          if (suppressingOverCapTextToolCall) {
            const scrubbedDoneEvent = scrubBufferedTextFromMessage(
              record,
              bufferedText,
              allowedToolNames,
              hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
            );
            yield* flushScrubbedBufferedNonTextEvents(true);
            suppressingOverCapTextToolCall = false;
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            yield scrubbedDoneEvent;
            continue;
          }
          yield* flushBufferedEvents();
          yield event;
          continue;
        }

        if (type === "error") {
          if (!suppressingOverCapTextToolCall) {
            yield* flushBufferedEvents();
          }
          yield suppressingOverCapTextToolCall
            ? scrubBufferedTextFromError(
                record,
                bufferedText,
                allowedToolNames,
                hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
              )
            : scrubReclassifiedMixedTextFromDone && reclassifiedMixedVisibleText !== undefined
              ? scrubReclassifiedMixedTextFromPartial(
                  record,
                  reclassifiedMixedVisibleText,
                  hasReclassifiedMixedTextContentIndex
                    ? reclassifiedMixedTextContentIndex
                    : undefined,
                )
              : event;
          return;
        }

        if (scrubReclassifiedMixedTextFromDone && reclassifiedMixedVisibleText !== undefined) {
          yield scrubReclassifiedMixedTextFromPartial(
            record,
            reclassifiedMixedVisibleText,
            hasReclassifiedMixedTextContentIndex ? reclassifiedMixedTextContentIndex : undefined,
          );
          continue;
        }

        if (bufferedEvents.length > 0 && !suppressingOverCapTextToolCall) {
          bufferedEvents.push(event);
          continue;
        }

        yield suppressingOverCapTextToolCall
          ? scrubBufferedTextFromPartial(
              record,
              bufferedText,
              allowedToolNames,
              hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
              { preserveEmptyTextBlocks: suppressingOverCapTextToolCall },
            )
          : event;
      }

      if (!suppressingOverCapTextToolCall) {
        yield* flushBufferedEvents();
      }
    } finally {
      await iterator.return?.();
    }
  };

  return stream;
}

export function wrapStreamFnPromoteStandaloneTextToolCalls(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
): StreamFn {
  if (!allowedToolNames || allowedToolNames.size === 0) {
    return baseFn;
  }
  return (model, context, streamOptions) => {
    const maybeStream = baseFn(model, context, streamOptions);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) =>
        wrapStreamPromoteStandaloneTextToolCalls(stream, allowedToolNames),
      );
    }
    return wrapStreamPromoteStandaloneTextToolCalls(maybeStream, allowedToolNames);
  };
}

function wrapStreamTrimToolCallNames(
  stream: ReturnType<typeof streamSimple>,
  allowedToolNames?: Set<string>,
  options?: { unknownToolThreshold?: number; state?: UnknownToolLoopGuardState },
): ReturnType<typeof streamSimple> {
  const unknownToolGuardState = options?.state ?? {
    count: 0,
    countedMessages: new WeakSet<object>(),
  };
  let streamAttemptAlreadyCounted = false;
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    trimWhitespaceFromToolCallNamesInMessage(message, allowedToolNames);
    guardUnknownToolLoopInMessage(message, unknownToolGuardState, {
      allowedToolNames,
      threshold: options?.unknownToolThreshold,
      countAttempt: !streamAttemptAlreadyCounted,
      resetOnAllowedTool: true,
      rewriteMalformedBlankToolName: true,
    });
    return message;
  };

  wrapStreamObjectEvents(stream, (event) => {
    trimWhitespaceFromToolCallNamesInMessage(event.partial, allowedToolNames);
    trimWhitespaceFromToolCallNamesInMessage(event.message, allowedToolNames);
    if (event.message && typeof event.message === "object") {
      const countedStreamAttempt = guardUnknownToolLoopInMessage(
        event.message,
        unknownToolGuardState,
        {
          allowedToolNames,
          threshold: options?.unknownToolThreshold,
          countAttempt: !streamAttemptAlreadyCounted,
          resetOnAllowedTool: true,
          resetOnMissingUnknownTool: false,
        },
      );
      streamAttemptAlreadyCounted ||= countedStreamAttempt;
    }
    guardUnknownToolLoopInMessage(event.partial, unknownToolGuardState, {
      allowedToolNames,
      threshold: options?.unknownToolThreshold,
      countAttempt: false,
    });
  });

  return stream;
}

export function wrapStreamFnTrimToolCallNames(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  guardOptions?: { unknownToolThreshold?: number },
): StreamFn {
  const unknownToolGuardState: UnknownToolLoopGuardState = {
    count: 0,
    countedMessages: new WeakSet<object>(),
  };
  return (model, context, streamOptions) => {
    const maybeStream = baseFn(model, context, streamOptions);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) =>
        wrapStreamTrimToolCallNames(stream, allowedToolNames, {
          unknownToolThreshold: guardOptions?.unknownToolThreshold,
          state: unknownToolGuardState,
        }),
      );
    }
    return wrapStreamTrimToolCallNames(maybeStream, allowedToolNames, {
      unknownToolThreshold: guardOptions?.unknownToolThreshold,
      state: unknownToolGuardState,
    });
  };
}

type ReplayToolCallIdSanitizerDecision = {
  sanitizeToolCallIds: boolean;
  toolCallIdMode?: ToolCallIdMode;
  isOpenAIResponsesApi: boolean;
};

export function shouldApplyReplayToolCallIdSanitizer(
  params: ReplayToolCallIdSanitizerDecision,
): params is ReplayToolCallIdSanitizerDecision & { toolCallIdMode: ToolCallIdMode } {
  return (
    params.sanitizeToolCallIds && Boolean(params.toolCallIdMode) && !params.isOpenAIResponsesApi
  );
}

export function sanitizeReplayToolCallIdsForStream(params: {
  messages: AgentMessage[];
  mode: ToolCallIdMode;
  allowedToolNames?: Set<string>;
  preserveNativeAnthropicToolUseIds?: boolean;
  preserveReplaySafeThinkingToolCallIds?: boolean;
  repairToolUseResultPairing?: boolean;
}): AgentMessage[] {
  const sanitized = sanitizeToolCallIdsForCloudCodeAssist(params.messages, params.mode, {
    preserveNativeAnthropicToolUseIds: params.preserveNativeAnthropicToolUseIds,
    preserveReplaySafeThinkingToolCallIds: params.preserveReplaySafeThinkingToolCallIds,
    allowedToolNames: params.allowedToolNames,
  });
  if (!params.repairToolUseResultPairing) {
    return sanitized;
  }
  return sanitizeToolUseResultPairing(sanitized);
}

export function wrapStreamFnSanitizeMalformedToolCalls(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  transcriptPolicy?: Pick<
    TranscriptPolicy,
    "validateGeminiTurns" | "validateAnthropicTurns" | "preserveSignatures" | "dropThinkingBlocks"
  >,
  provider?: string | null,
): StreamFn {
  return (model, context, options) => {
    const ctx = context as unknown as { messages?: unknown };
    const messages = ctx?.messages;
    if (!Array.isArray(messages)) {
      return baseFn(model, context, options);
    }
    const allowProviderOwnedThinkingReplay = shouldAllowProviderOwnedThinkingReplay({
      modelApi: (model as { api?: unknown })?.api as string | null | undefined,
      provider,
      policy: {
        validateAnthropicTurns: transcriptPolicy?.validateAnthropicTurns === true,
        preserveSignatures: transcriptPolicy?.preserveSignatures === true,
        dropThinkingBlocks: transcriptPolicy?.dropThinkingBlocks === true,
      },
    });
    const sanitized = sanitizeReplayToolCallInputs(
      messages as AgentMessage[],
      allowedToolNames,
      allowProviderOwnedThinkingReplay,
    );
    const replayInputsChanged = sanitized.messages !== messages;
    let nextMessages = replayInputsChanged
      ? sanitizeToolUseResultPairing(sanitized.messages)
      : sanitized.messages;
    let strippedTrailingAssistantPrefill = false;
    if (transcriptPolicy?.validateAnthropicTurns) {
      nextMessages = sanitizeAnthropicReplayToolResults(nextMessages, {
        disallowEmbeddedUserToolResultsForSignedThinkingReplay: allowProviderOwnedThinkingReplay,
      });
    }
    if (transcriptPolicy?.validateAnthropicTurns || transcriptPolicy?.validateGeminiTurns) {
      const beforeStrip = nextMessages;
      nextMessages = stripTrailingAssistantPrefillTurns(nextMessages);
      strippedTrailingAssistantPrefill ||= nextMessages !== beforeStrip;
    }
    if (nextMessages === messages) {
      return baseFn(model, context, options);
    }
    if (
      sanitized.droppedAssistantMessages > 0 ||
      transcriptPolicy?.validateAnthropicTurns ||
      strippedTrailingAssistantPrefill
    ) {
      if (transcriptPolicy?.validateGeminiTurns) {
        nextMessages = validateGeminiTurns(nextMessages);
      }
      if (transcriptPolicy?.validateAnthropicTurns) {
        nextMessages = validateAnthropicTurns(nextMessages);
      }
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: nextMessages,
    } as unknown;
    return baseFn(model, nextContext as typeof context, options);
  };
}
