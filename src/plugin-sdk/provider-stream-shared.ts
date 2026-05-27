import { randomUUID } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, streamSimple } from "@earendil-works/pi-ai";
import { streamWithPayloadPatch } from "../agents/pi-embedded-runner/stream-payload-utils.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import type { ProviderWrapStreamFnContext } from "./plugin-entry.js";
import { parseStandalonePlainTextToolCallBlocks } from "./tool-payload.js";

export type ProviderStreamWrapperFactory =
  | ((streamFn: StreamFn | undefined) => StreamFn | undefined)
  | null
  | undefined
  | false;

const TEXT_TOOL_CALL_BUFFER_MAX_CHARS = 256_000;
const TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS = TEXT_TOOL_CALL_BUFFER_MAX_CHARS + 64_000;
const TEXT_TOOL_CALL_SUPPRESSED_TAIL_CHARS =
  TEXT_TOOL_CALL_SUPPRESSED_SCAN_MAX_CHARS - TEXT_TOOL_CALL_BUFFER_MAX_CHARS;
const TEXT_TOOL_CALL_SUPPRESSED_MARKER_SCAN_CHARS = 2_048;

export function composeProviderStreamWrappers(
  baseStreamFn: StreamFn | undefined,
  ...wrappers: ProviderStreamWrapperFactory[]
): StreamFn | undefined {
  return wrappers.reduce(
    (streamFn, wrapper) => (wrapper ? wrapper(streamFn) : streamFn),
    baseStreamFn,
  );
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function resolveContextToolNames(context: Parameters<StreamFn>[1]): Set<string> {
  const tools = (context as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) {
    return new Set();
  }
  const names = tools
    .map((tool) => {
      const record = toRecord(tool);
      return typeof record?.name === "string" && record.name.trim() ? record.name : undefined;
    })
    .filter((name): name is string => Boolean(name));
  return new Set(names);
}

type PlainTextToolCallBufferState = "possible" | "impossible" | "over-cap";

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
  cursor = skipHorizontalWhitespace(text, cursor);
  const toMarker = "to=";
  if (!text.slice(cursor).startsWith(toMarker)) {
    return null;
  }
  cursor += toMarker.length;
  const nameStart = cursor;
  while (isToolNameChar(text[cursor])) {
    cursor += 1;
  }
  if (cursor === nameStart) {
    return null;
  }
  cursor = skipHorizontalWhitespace(text, cursor);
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
    cursor = skipHorizontalWhitespace(text, cursor);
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

function hasExactSerializedToolCallPrefix(text: string, toolNames: Set<string>): boolean {
  const bracketed = /^\[(?:tool:)?([A-Za-z0-9_-]+)\]/.exec(text);
  if (bracketed?.[1]) {
    return toolNames.has(bracketed[1]);
  }
  const xmlish = /^<function=([A-Za-z0-9_.:-]+)>/i.exec(text);
  if (xmlish?.[1]) {
    return toolNames.has(xmlish[1]);
  }
  const harmony =
    /^(?:<\|channel\|>)?(?:commentary|analysis|final)\s+to=([A-Za-z0-9_-]+)\s+code\b/.exec(text);
  return Boolean(harmony?.[1] && toolNames.has(harmony[1]));
}

function stripCompleteSerializedToolCallPrefix(
  text: string,
  toolNames?: Set<string>,
): string | null {
  if (toolNames && !hasExactSerializedToolCallPrefix(text, toolNames)) {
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

function stripSerializedToolCallPrefixes(text: string, toolNames: Set<string>): string | null {
  let current = text;
  let changed = false;
  for (let count = 0; count < 32; count += 1) {
    const next = stripCompleteSerializedToolCallPrefix(current.trimStart(), toolNames);
    if (next === null) {
      if (changed && hasExactSerializedToolCallPrefix(current.trimStart(), toolNames)) {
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
  return hasExactSerializedToolCallPrefix(current.trimStart(), toolNames) ? "" : current;
}

function getPlainTextToolCallBufferState(
  text: string,
  toolNames: Set<string>,
): PlainTextToolCallBufferState {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) {
    return text.length > TEXT_TOOL_CALL_BUFFER_MAX_CHARS ? "impossible" : "possible";
  }
  const toolCallLike =
    couldStillBeBracketedToolCall(trimmed, toolNames) ||
    couldStillBeXmlishFunctionToolCall(trimmed, toolNames) ||
    couldStillBeHarmonyToolCall(trimmed, toolNames);
  if (!toolCallLike) {
    return "impossible";
  }
  if (text.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS) {
    return "possible";
  }
  const textAfterCompleteToolBlocks = stripSerializedToolCallPrefixes(trimmed, toolNames);
  return textAfterCompleteToolBlocks !== null && textAfterCompleteToolBlocks.trim()
    ? "impossible"
    : "over-cap";
}

function matchesLiteralPrefix(text: string, literal: string): boolean {
  return literal.startsWith(text) || text.startsWith(literal);
}

function skipHorizontalWhitespace(text: string, start: number): number {
  let cursor = start;
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor += 1;
  }
  return cursor;
}

function isToolNameChar(char: string | undefined): boolean {
  return Boolean(char && /[A-Za-z0-9_-]/.test(char));
}

function isXmlishNameChar(char: string | undefined): boolean {
  return Boolean(char && /[A-Za-z0-9_.:-]/.test(char));
}

function hasToolNamePrefix(toolNames: Set<string>, prefix: string): boolean {
  for (const toolName of toolNames) {
    if (toolName.startsWith(prefix)) {
      return true;
    }
  }
  return false;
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

function couldStillBeBracketedToolCall(text: string, toolNames: Set<string>): boolean {
  if (!text.startsWith("[")) {
    return false;
  }

  const toolPrefix = "[tool:";
  if (matchesLiteralPrefix(text, toolPrefix)) {
    if (text.length <= toolPrefix.length) {
      return true;
    }
    let cursor = toolPrefix.length;
    while (isToolNameChar(text[cursor])) {
      cursor += 1;
    }
    const name = text.slice(toolPrefix.length, cursor);
    if (!name || !hasToolNamePrefix(toolNames, name)) {
      return false;
    }
    if (cursor >= text.length) {
      return true;
    }
    if (text[cursor] !== "]") {
      return false;
    }
    if (!toolNames.has(name)) {
      return false;
    }
    return (
      couldStillBeJsonPayload(text, cursor + 1) ||
      couldStillBeXmlishParameterPayload(text, cursor + 1)
    );
  }

  let cursor = 1;
  while (isToolNameChar(text[cursor])) {
    cursor += 1;
  }
  const name = text.slice(1, cursor);
  if (!name || !hasToolNamePrefix(toolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (text[cursor] !== "]") {
    return false;
  }
  if (!toolNames.has(name)) {
    return false;
  }

  cursor = skipHorizontalWhitespace(text, cursor + 1);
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

function couldStillBeXmlishFunctionToolCall(text: string, toolNames: Set<string>): boolean {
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
  if (!name || !hasToolNamePrefix(toolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }
  if (text[cursor] !== ">") {
    return false;
  }
  if (!toolNames.has(name)) {
    return false;
  }
  return couldStillBeXmlishParameterPayload(text, cursor + 1);
}

function couldStillBeHarmonyToolCall(text: string, toolNames: Set<string>): boolean {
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
  cursor = skipHorizontalWhitespace(text, cursor);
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
  while (isToolNameChar(text[cursor])) {
    cursor += 1;
  }
  const name = text.slice(nameStart, cursor);
  if (!name || !hasToolNamePrefix(toolNames, name)) {
    return false;
  }
  if (cursor >= text.length) {
    return true;
  }

  cursor = skipHorizontalWhitespace(text, cursor);
  if (cursor >= text.length) {
    return true;
  }
  if (!toolNames.has(name)) {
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

function createSyntheticToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function createPlainTextToolCallBlock(parsed: {
  arguments: Record<string, unknown>;
  name: string;
}): Record<string, unknown> {
  return {
    type: "toolCall",
    id: createSyntheticToolCallId(),
    name: parsed.name,
    arguments: parsed.arguments,
    partialArgs: JSON.stringify(parsed.arguments),
  };
}

function promotePlainTextToolCalls(
  message: unknown,
  toolNames: Set<string>,
): Record<string, unknown> | undefined {
  const messageRecord = toRecord(message);
  if (!messageRecord) {
    return undefined;
  }
  if (!Array.isArray(messageRecord.content)) {
    if (typeof messageRecord.content !== "string" || !messageRecord.content.trim()) {
      return undefined;
    }
    const parsed = parseStandalonePlainTextToolCallBlocks(messageRecord.content, {
      allowedToolNames: toolNames,
    });
    if (!parsed) {
      return undefined;
    }
    return {
      ...messageRecord,
      content: parsed.map(createPlainTextToolCallBlock),
      stopReason: "toolUse",
    };
  }
  if (
    messageRecord.content.some((block) => toRecord(block)?.type === "toolCall") ||
    messageRecord.content.length === 0
  ) {
    return undefined;
  }

  let promoted = false;
  const nextContent: Array<Record<string, unknown>> = [];
  for (const block of messageRecord.content) {
    const blockRecord = toRecord(block);
    if (!blockRecord) {
      return undefined;
    }
    if (blockRecord.type !== "text") {
      nextContent.push(blockRecord);
      continue;
    }
    const text = typeof blockRecord.text === "string" ? blockRecord.text : "";
    if (!text.trim()) {
      continue;
    }
    const parsed = parseStandalonePlainTextToolCallBlocks(text, {
      allowedToolNames: toolNames,
    });
    if (!parsed) {
      return undefined;
    }
    nextContent.push(...parsed.map(createPlainTextToolCallBlock));
    promoted = true;
  }

  if (!promoted) {
    return undefined;
  }
  return {
    ...messageRecord,
    content: nextContent,
    stopReason: "toolUse",
  };
}

function emitPromotedToolCallEvents(
  stream: { push(event: unknown): void },
  message: Record<string, unknown>,
): void {
  const content = Array.isArray(message.content) ? message.content : [];
  content.forEach((block, contentIndex) => {
    const record = toRecord(block);
    if (record?.type !== "toolCall") {
      return;
    }
    stream.push({ type: "toolcall_start", contentIndex, partial: message });
    stream.push({
      type: "toolcall_delta",
      contentIndex,
      delta: typeof record.partialArgs === "string" ? record.partialArgs : "{}",
      partial: message,
    });
  });
}

function appendSuppressedTextToolCallBuffer(
  bufferedText: string,
  event: Record<string, unknown>,
): { changed: boolean; scanText: string; text: string } {
  const text = getTextToolCallEventText(event);
  const nextText =
    typeof event.delta === "string"
      ? bufferedText + event.delta
      : typeof event.content === "string" && !bufferedText && text !== undefined
        ? text
        : bufferedText;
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
      const record = toRecord(block);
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
        const record = toRecord(block);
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
        const record = toRecord(block);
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
      const record = toRecord(block);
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
  toolNames: Set<string>,
  options?: { preserveEmptyTextBlocks?: boolean },
): {
  changed: boolean;
  content: unknown;
} {
  if (Array.isArray(content)) {
    const textBlocks = content
      .map((block, index) => ({ index, record: toRecord(block) }))
      .filter(
        (entry): entry is { index: number; record: Record<string, unknown> } =>
          entry.record?.type === "text" && typeof entry.record.text === "string",
      );
    const joinedText = textBlocks.map((entry) => String(entry.record.text)).join("\n");
    if (joinedText.trim()) {
      const strippedJoined = stripSerializedToolCallPrefixes(joinedText.trim(), toolNames);
      if (strippedJoined !== null && strippedJoined !== joinedText) {
        const firstTextIndex = textBlocks[0]?.index;
        const nextContent = content.flatMap((block, index) => {
          const record = toRecord(block);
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
      const record = toRecord(block);
      if (record?.type !== "text" || typeof record.text !== "string") {
        nextContent.push(block);
        continue;
      }
      const strippedText = stripSerializedToolCallPrefixes(record.text, toolNames);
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
    const strippedText = stripSerializedToolCallPrefixes(content, toolNames);
    if (strippedText !== null && strippedText !== content) {
      return { changed: true, content: strippedText };
    }
  }
  return { changed: false, content };
}

function scrubPlainTextToolCallContent(
  content: unknown,
  bufferedText: string,
  toolNames: Set<string>,
  options?: { onlyTextIndex?: unknown; preserveEmptyTextBlocks?: boolean },
): { changed: boolean; content: unknown } {
  const scrubbed = scrubBufferedTextFromContent(content, bufferedText, options);
  const stripped =
    options?.onlyTextIndex === undefined
      ? stripPlainTextToolCallsFromContent(scrubbed.content, toolNames, options)
      : { changed: false, content: scrubbed.content };
  return stripped.changed ? stripped : scrubbed;
}

function shouldPreserveEmptyTextBlocksForEventIndex(
  content: unknown,
  bufferedText: string,
  toolNames: Set<string>,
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
  const scrubbed = scrubPlainTextToolCallContent(content, bufferedText, toolNames);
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
  toolNames: Set<string>,
): boolean {
  const text = getTextToolCallEventText(event);
  return Boolean(text?.trim() && getPlainTextToolCallBufferState(text, toolNames) !== "impossible");
}

function scrubBufferedTextFromPartial(
  event: Record<string, unknown>,
  bufferedText: string,
  toolNames: Set<string>,
  contentIndex?: unknown,
  options?: { preserveEmptyTextBlocks?: boolean },
): Record<string, unknown> {
  const partial = toRecord(event.partial);
  if (!partial) {
    return event;
  }
  const preserveEmptyTextBlocks =
    options?.preserveEmptyTextBlocks === true ||
    shouldPreserveEmptyTextBlocksForEventIndex(
      partial.content,
      bufferedText,
      toolNames,
      event.contentIndex,
    );
  const scrubbed = scrubPlainTextToolCallContent(partial.content, bufferedText, toolNames, {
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
  toolNames: Set<string>,
  contentIndex?: unknown,
): Record<string, unknown> {
  const message = toRecord(event.message);
  if (!message) {
    return event;
  }
  const scrubbed = scrubPlainTextToolCallContent(message.content, bufferedText, toolNames, {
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
  toolNames: Set<string>,
  contentIndex?: unknown,
): Record<string, unknown> {
  const error = toRecord(event.error);
  if (!error) {
    return event;
  }
  const scrubbed = scrubPlainTextToolCallContent(error.content, bufferedText, toolNames, {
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

function extractPlainTextToolCallCandidate(message: unknown): string | undefined {
  const messageRecord = toRecord(message);
  if (!messageRecord) {
    return undefined;
  }
  const content = messageRecord.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text || undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }

  const textParts: string[] = [];
  for (const block of content) {
    const blockRecord = toRecord(block);
    if (!blockRecord) {
      return undefined;
    }
    if (blockRecord.type !== "text") {
      continue;
    }
    if (typeof blockRecord.text !== "string") {
      return undefined;
    }
    if (blockRecord.text.trim()) {
      textParts.push(blockRecord.text);
    }
  }
  const text = textParts.join("\n").trim();
  return text || undefined;
}

function replaceTextContentWithVisibleSuffix(
  record: Record<string, unknown>,
  visibleText: string,
  contentIndex?: unknown,
  toolNames?: Set<string>,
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
      const blockRecord = toRecord(block);
      if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
        return [block];
      }
      return visibleText.trim() ? [{ ...blockRecord, text: visibleText }] : [];
    });
    return { ...record, content };
  }
  const textBlockCount = record.content.filter((block) => {
    const blockRecord = toRecord(block);
    return blockRecord?.type === "text" && typeof blockRecord.text === "string";
  }).length;
  if (textBlockCount !== 1) {
    if (!toolNames) {
      return record;
    }
    let replaced = false;
    const content = record.content.flatMap((block) => {
      const blockRecord = toRecord(block);
      if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
        return [block];
      }
      if (replaced) {
        return [];
      }
      if (!hasExactSerializedToolCallPrefix(blockRecord.text.trimStart(), toolNames)) {
        return [block];
      }
      replaced = true;
      return visibleText.trim() ? [{ ...blockRecord, text: visibleText }] : [];
    });
    return replaced ? { ...record, content } : record;
  }
  let replaced = false;
  const content = record.content.flatMap((block) => {
    const blockRecord = toRecord(block);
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
  const partial = toRecord(event.partial);
  if (!partial) {
    return event;
  }
  return {
    ...event,
    partial: replaceTextContentWithVisibleSuffix(partial, visibleText, contentIndex),
  };
}

function scrubOverCapPlainTextToolCallMessage(
  message: unknown,
  toolNames: Set<string>,
): Record<string, unknown> | undefined {
  const messageRecord = toRecord(message);
  const candidate = extractPlainTextToolCallCandidate(message);
  if (!messageRecord || !candidate) {
    return undefined;
  }
  const bufferState = getPlainTextToolCallBufferState(candidate, toolNames);
  if (bufferState === "impossible") {
    if (candidate.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS) {
      return undefined;
    }
    const visibleText = stripSerializedToolCallPrefixes(candidate, toolNames);
    if (!visibleText?.trim()) {
      return undefined;
    }
    const replaced = replaceTextContentWithVisibleSuffix(
      messageRecord,
      visibleText,
      undefined,
      toolNames,
    );
    if (replaced !== messageRecord) {
      return replaced;
    }
    if (Array.isArray(messageRecord.content)) {
      let changed = false;
      const content = messageRecord.content.flatMap((block) => {
        const blockRecord = toRecord(block);
        if (blockRecord?.type !== "text" || typeof blockRecord.text !== "string") {
          return [block];
        }
        if (
          blockRecord.text.length <= TEXT_TOOL_CALL_BUFFER_MAX_CHARS ||
          getPlainTextToolCallBufferState(blockRecord.text, toolNames) !== "over-cap"
        ) {
          return [block];
        }
        changed = true;
        const blockVisibleText = stripSerializedToolCallPrefixes(blockRecord.text, toolNames);
        return blockVisibleText?.trim() ? [{ ...blockRecord, text: blockVisibleText }] : [];
      });
      return changed ? { ...messageRecord, content } : undefined;
    }
    return undefined;
  }
  if (bufferState !== "over-cap") {
    return undefined;
  }
  const scrubbed = scrubPlainTextToolCallContent(messageRecord.content, candidate, toolNames);
  return {
    ...messageRecord,
    content: scrubbed.content,
  };
}

function createScrubbedTextDeltaEvent(
  event: Record<string, unknown>,
  text: string,
): Record<string, unknown> {
  const partial = toRecord(event.partial);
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

function wrapPlainTextToolCallStream(
  source: ReturnType<StreamFn>,
  context: Parameters<StreamFn>[1],
): ReturnType<StreamFn> {
  const toolNames = resolveContextToolNames(context);
  if (toolNames.size === 0) {
    return source;
  }
  const output = createAssistantMessageEventStream();
  const stream = output as unknown as { push(event: unknown): void; end(): void };

  void (async () => {
    const bufferedEvents: unknown[] = [];
    let bufferedText = "";
    let ended = false;
    let suppressingOverCapTextToolCall = false;
    let suppressedTextContentIndex: unknown;
    let hasSuppressedTextContentIndex = false;
    let reclassifiedMixedTextContentIndex: unknown;
    let hasReclassifiedMixedTextContentIndex = false;
    let scrubReclassifiedMixedTextFromDone = false;
    let reclassifiedMixedVisibleText: string | undefined;
    const endStream = () => {
      if (!ended) {
        ended = true;
        stream.end();
      }
    };
    const flushBufferedEvents = () => {
      for (const event of bufferedEvents.splice(0)) {
        stream.push(event);
      }
      bufferedText = "";
    };
    const isBufferedTextEvent = (bufferedEvent: unknown): boolean => {
      const bufferedRecord = toRecord(bufferedEvent);
      const bufferedType = typeof bufferedRecord?.type === "string" ? bufferedRecord.type : "";
      return (
        bufferedType === "text_start" ||
        bufferedType === "text_delta" ||
        bufferedType === "text_end"
      );
    };
    const flushScrubbedBufferedNonTextEvents = (resetBufferedText: boolean) => {
      const events = bufferedEvents.splice(0);
      const textToScrub = bufferedText;
      if (resetBufferedText) {
        bufferedText = "";
      }
      for (const bufferedEvent of events) {
        if (isBufferedTextEvent(bufferedEvent)) {
          continue;
        }
        const bufferedRecord = toRecord(bufferedEvent);
        stream.push(
          bufferedRecord
            ? scrubBufferedTextFromPartial(
                bufferedRecord,
                textToScrub,
                toolNames,
                hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
                { preserveEmptyTextBlocks: suppressingOverCapTextToolCall },
              )
            : bufferedEvent,
        );
      }
    };
    const suppressBufferedTextEvents = () => {
      suppressingOverCapTextToolCall = true;
      flushScrubbedBufferedNonTextEvents(false);
    };

    try {
      for await (const event of source as AsyncIterable<unknown>) {
        const record = toRecord(event);
        const type = typeof record?.type === "string" ? record.type : "";

        if (type === "text_start" || type === "text_delta" || type === "text_end") {
          if (
            type === "text_end" &&
            hasReclassifiedMixedTextContentIndex &&
            record?.contentIndex === reclassifiedMixedTextContentIndex
          ) {
            continue;
          }
          if (
            record &&
            scrubReclassifiedMixedTextFromDone &&
            reclassifiedMixedVisibleText !== undefined &&
            hasReclassifiedMixedTextContentIndex &&
            record.contentIndex === reclassifiedMixedTextContentIndex
          ) {
            reclassifiedMixedVisibleText = appendReclassifiedVisibleDelta(
              reclassifiedMixedVisibleText,
              record,
            );
            stream.push(
              scrubReclassifiedMixedTextFromPartial(
                record,
                reclassifiedMixedVisibleText,
                reclassifiedMixedTextContentIndex,
              ),
            );
            continue;
          }
          if (suppressingOverCapTextToolCall) {
            if (
              hasSuppressedTextContentIndex &&
              record?.contentIndex !== suppressedTextContentIndex
            ) {
              if (record && isAllowedTextToolCallLikeEvent(record, toolNames)) {
                continue;
              }
              stream.push(
                record
                  ? scrubBufferedTextFromPartial(
                      record,
                      bufferedText,
                      toolNames,
                      suppressedTextContentIndex,
                      { preserveEmptyTextBlocks: true },
                    )
                  : event,
              );
              continue;
            }
            const previousBufferedText = bufferedText;
            const appended = record
              ? appendSuppressedTextToolCallBuffer(bufferedText, record)
              : { changed: false, scanText: bufferedText, text: bufferedText };
            bufferedText = appended.text;
            const shouldRescan =
              appended.changed &&
              record &&
              shouldRescanSuppressedTextToolCallBuffer(previousBufferedText, record);
            const bufferState = shouldRescan
              ? getPlainTextToolCallBufferState(appended.scanText, toolNames)
              : "over-cap";
            if (record && bufferState === "impossible") {
              const visibleText =
                stripSerializedToolCallPrefixes(appended.scanText, toolNames) ?? "";
              flushScrubbedBufferedNonTextEvents(true);
              suppressingOverCapTextToolCall = false;
              suppressedTextContentIndex = undefined;
              hasSuppressedTextContentIndex = false;
              reclassifiedMixedTextContentIndex = record.contentIndex;
              hasReclassifiedMixedTextContentIndex = true;
              scrubReclassifiedMixedTextFromDone = true;
              reclassifiedMixedVisibleText = visibleText;
              if (visibleText.trim()) {
                stream.push(createScrubbedTextDeltaEvent(record, visibleText));
              }
            }
            continue;
          }
          bufferedEvents.push(event);
          if (typeof record?.delta === "string") {
            bufferedText += record.delta;
          } else if (typeof record?.content === "string" && !bufferedText) {
            bufferedText = record.content;
          }
          const scanBufferedText = truncateSuppressedTextToolCallBuffer(bufferedText);
          const scanWasTruncated = scanBufferedText.length !== bufferedText.length;
          const bufferState = getPlainTextToolCallBufferState(scanBufferedText, toolNames);
          if (bufferState === "impossible") {
            const visibleText =
              !scanWasTruncated && bufferedText.length > TEXT_TOOL_CALL_BUFFER_MAX_CHARS
                ? stripSerializedToolCallPrefixes(bufferedText.trimStart(), toolNames)
                : null;
            if (record && visibleText?.trim()) {
              flushScrubbedBufferedNonTextEvents(true);
              reclassifiedMixedTextContentIndex = record.contentIndex;
              hasReclassifiedMixedTextContentIndex = true;
              scrubReclassifiedMixedTextFromDone = true;
              reclassifiedMixedVisibleText = visibleText;
              stream.push(createScrubbedTextDeltaEvent(record, visibleText));
            } else if (
              scanWasTruncated &&
              stripSerializedToolCallPrefixes(scanBufferedText.trimStart(), toolNames) !== null
            ) {
              bufferedText = scanBufferedText;
              suppressedTextContentIndex = record?.contentIndex;
              hasSuppressedTextContentIndex = true;
              suppressBufferedTextEvents();
            } else {
              flushBufferedEvents();
            }
          } else if (bufferState === "over-cap") {
            bufferedText = scanBufferedText;
            suppressedTextContentIndex = record?.contentIndex;
            hasSuppressedTextContentIndex = true;
            suppressBufferedTextEvents();
          }
          continue;
        }

        if (type === "done") {
          const scrubbedMessage = scrubOverCapPlainTextToolCallMessage(record?.message, toolNames);
          const promotedMessage = scrubbedMessage
            ? undefined
            : promotePlainTextToolCalls(record?.message, toolNames);
          const mixedMessageRecord = scrubReclassifiedMixedTextFromDone
            ? toRecord(record?.message)
            : undefined;
          const strippedMixedMessage =
            promotedMessage ||
            scrubbedMessage ||
            !mixedMessageRecord ||
            reclassifiedMixedVisibleText === undefined
              ? undefined
              : replaceTextContentWithVisibleSuffix(
                  mixedMessageRecord,
                  reclassifiedMixedVisibleText,
                  hasReclassifiedMixedTextContentIndex
                    ? reclassifiedMixedTextContentIndex
                    : undefined,
                );
          if (promotedMessage) {
            flushScrubbedBufferedNonTextEvents(true);
            scrubReclassifiedMixedTextFromDone = false;
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            emitPromotedToolCallEvents(stream, promotedMessage);
            stream.push({ ...record, reason: "toolUse", message: promotedMessage });
          } else if (scrubbedMessage) {
            flushScrubbedBufferedNonTextEvents(true);
            suppressingOverCapTextToolCall = false;
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            stream.push({ ...record, message: scrubbedMessage });
          } else if (strippedMixedMessage) {
            flushScrubbedBufferedNonTextEvents(true);
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
            stream.push({ ...record, message: strippedMixedMessage });
          } else if (suppressingOverCapTextToolCall) {
            stream.push(
              record
                ? scrubBufferedTextFromMessage(
                    record,
                    bufferedText,
                    toolNames,
                    hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
                  )
                : event,
            );
            suppressedTextContentIndex = undefined;
            hasSuppressedTextContentIndex = false;
            scrubReclassifiedMixedTextFromDone = false;
            reclassifiedMixedTextContentIndex = undefined;
            hasReclassifiedMixedTextContentIndex = false;
            reclassifiedMixedVisibleText = undefined;
          } else {
            flushBufferedEvents();
            stream.push(event);
          }
          endStream();
          return;
        }

        if (type === "error") {
          if (!suppressingOverCapTextToolCall) {
            flushBufferedEvents();
          }
          stream.push(
            suppressingOverCapTextToolCall && record
              ? scrubBufferedTextFromError(
                  record,
                  bufferedText,
                  toolNames,
                  hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
                )
              : scrubReclassifiedMixedTextFromDone &&
                  reclassifiedMixedVisibleText !== undefined &&
                  record
                ? scrubReclassifiedMixedTextFromPartial(
                    record,
                    reclassifiedMixedVisibleText,
                    hasReclassifiedMixedTextContentIndex
                      ? reclassifiedMixedTextContentIndex
                      : undefined,
                  )
                : event,
          );
          endStream();
          return;
        }

        if (
          scrubReclassifiedMixedTextFromDone &&
          reclassifiedMixedVisibleText !== undefined &&
          record
        ) {
          stream.push(
            scrubReclassifiedMixedTextFromPartial(
              record,
              reclassifiedMixedVisibleText,
              hasReclassifiedMixedTextContentIndex ? reclassifiedMixedTextContentIndex : undefined,
            ),
          );
          continue;
        }

        if (bufferedEvents.length > 0 && !suppressingOverCapTextToolCall) {
          bufferedEvents.push(event);
          continue;
        }

        if (suppressingOverCapTextToolCall) {
          stream.push(
            record
              ? scrubBufferedTextFromPartial(
                  record,
                  bufferedText,
                  toolNames,
                  hasSuppressedTextContentIndex ? suppressedTextContentIndex : undefined,
                  { preserveEmptyTextBlocks: suppressingOverCapTextToolCall },
                )
              : event,
          );
          continue;
        }

        stream.push(event);
      }
      if (!suppressingOverCapTextToolCall) {
        flushBufferedEvents();
      }
    } catch (error) {
      stream.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      endStream();
    }
  })();

  return output as ReturnType<StreamFn>;
}

/**
 * Provider stream wrapper for local/proxy providers that sometimes emit a
 * standalone textual tool-call block even when native tool calling is enabled.
 */
export function createPlainTextToolCallCompatWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const maybeStream = underlying(model, context, options);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) =>
        wrapPlainTextToolCallStream(stream, context),
      ) as ReturnType<StreamFn>;
    }
    return wrapPlainTextToolCallStream(maybeStream, context);
  };
}

/** @deprecated Bundled provider stream helper; do not use from third-party plugins. */
export function defaultToolStreamExtraParams(
  extraParams?: Record<string, unknown>,
): Record<string, unknown> {
  if (extraParams?.tool_stream !== undefined) {
    return extraParams;
  }
  return {
    ...extraParams,
    tool_stream: true,
  };
}

export function createPayloadPatchStreamWrapper(
  baseStreamFn: StreamFn | undefined,
  patchPayload: (params: {
    payload: Record<string, unknown>;
    model: Parameters<StreamFn>[0];
    context: Parameters<StreamFn>[1];
    options: Parameters<StreamFn>[2];
  }) => void,
  wrapperOptions?: {
    shouldPatch?: (params: {
      model: Parameters<StreamFn>[0];
      context: Parameters<StreamFn>[1];
      options: Parameters<StreamFn>[2];
    }) => boolean;
  },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (wrapperOptions?.shouldPatch && !wrapperOptions.shouldPatch({ model, context, options })) {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payload) =>
      patchPayload({ payload, model, context, options }),
    );
  };
}

function isAnthropicThinkingEnabled(payload: Record<string, unknown>): boolean {
  const thinking = payload.thinking;
  if (!thinking || typeof thinking !== "object") {
    return false;
  }
  return (thinking as { type?: unknown }).type !== "disabled";
}

function assistantMessageHasAnthropicToolUse(message: Record<string, unknown>): boolean {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return true;
  }
  const content = message.content;
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some(
    (block) =>
      block &&
      typeof block === "object" &&
      ((block as { type?: unknown }).type === "tool_use" ||
        (block as { type?: unknown }).type === "toolCall"),
  );
}

function stripTrailingAssistantPrefillMessages(payload: Record<string, unknown>): number {
  if (!Array.isArray(payload.messages)) {
    return 0;
  }

  let stripped = 0;
  while (payload.messages.length > 0) {
    const finalMessage = payload.messages[payload.messages.length - 1];
    if (!finalMessage || typeof finalMessage !== "object") {
      break;
    }

    const message = finalMessage as Record<string, unknown>;
    if (message.role !== "assistant" || assistantMessageHasAnthropicToolUse(message)) {
      break;
    }

    payload.messages.pop();
    stripped += 1;
  }
  return stripped;
}

/** @deprecated Anthropic-family provider stream helper; do not use from third-party plugins. */
export function stripTrailingAnthropicAssistantPrefillWhenThinking(
  payload: Record<string, unknown>,
): number {
  if (!isAnthropicThinkingEnabled(payload)) {
    return 0;
  }
  return stripTrailingAssistantPrefillMessages(payload);
}

/** @deprecated Anthropic-family provider stream helper; do not use from third-party plugins. */
export function createAnthropicThinkingPrefillPayloadWrapper(
  baseStreamFn: StreamFn | undefined,
  onStripped?: (stripped: number) => void,
  wrapperOptions?: Parameters<typeof createPayloadPatchStreamWrapper>[2],
): StreamFn {
  return createPayloadPatchStreamWrapper(
    baseStreamFn,
    ({ payload }) => {
      const stripped = stripTrailingAnthropicAssistantPrefillWhenThinking(payload);
      if (stripped > 0) {
        onStripped?.(stripped);
      }
    },
    wrapperOptions,
  );
}

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export type OpenAICompatibleThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export function isOpenAICompatibleThinkingEnabled(params: {
  thinkingLevel: OpenAICompatibleThinkingLevel;
  options: Parameters<StreamFn>[2];
}): boolean {
  const options = (params.options ?? {}) as { reasoningEffort?: unknown; reasoning?: unknown };
  const raw = options.reasoningEffort ?? options.reasoning ?? params.thinkingLevel ?? "high";
  if (typeof raw !== "string") {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized !== "off" && normalized !== "none";
}

/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export type DeepSeekV4ThinkingLevel = ProviderWrapStreamFnContext["thinkingLevel"];
/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export type DeepSeekV4ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

function isDisabledDeepSeekV4ThinkingLevel(thinkingLevel: DeepSeekV4ThinkingLevel): boolean {
  const normalized = typeof thinkingLevel === "string" ? thinkingLevel.toLowerCase() : "";
  return normalized === "off" || normalized === "none";
}

function resolveDeepSeekV4ReasoningEffort(
  thinkingLevel: DeepSeekV4ThinkingLevel,
): DeepSeekV4ReasoningEffort {
  return thinkingLevel === "xhigh" || thinkingLevel === "max" ? "max" : "high";
}

function stripDeepSeekV4ReasoningContent(payload: Record<string, unknown>): void {
  if (!Array.isArray(payload.messages)) {
    return;
  }
  for (const message of payload.messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    delete (message as Record<string, unknown>).reasoning_content;
  }
}

function ensureDeepSeekV4AssistantReasoningContent(
  payload: Record<string, unknown>,
  params?: {
    shouldBackfillAssistantMessage?: (message: Record<string, unknown>) => boolean;
  },
): void {
  if (!Array.isArray(payload.messages)) {
    return;
  }
  for (const message of payload.messages) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const record = message as Record<string, unknown>;
    if (record.role !== "assistant") {
      continue;
    }
    if (params?.shouldBackfillAssistantMessage && !params.shouldBackfillAssistantMessage(record)) {
      continue;
    }
    if (!("reasoning_content" in record)) {
      record.reasoning_content = "";
    }
  }
}

/** @deprecated DeepSeek provider stream helper; do not use from third-party plugins. */
export function createDeepSeekV4OpenAICompatibleThinkingWrapper(params: {
  baseStreamFn: StreamFn | undefined;
  thinkingLevel: DeepSeekV4ThinkingLevel;
  shouldPatchModel: (model: Parameters<StreamFn>[0]) => boolean;
  resolveReasoningEffort?: (thinkingLevel: DeepSeekV4ThinkingLevel) => DeepSeekV4ReasoningEffort;
  shouldBackfillAssistantReasoningContent?: (message: Record<string, unknown>) => boolean;
}): StreamFn | undefined {
  if (!params.baseStreamFn) {
    return undefined;
  }
  const underlying = params.baseStreamFn;
  const resolveReasoningEffort = params.resolveReasoningEffort ?? resolveDeepSeekV4ReasoningEffort;
  return (model, context, options) => {
    if (!params.shouldPatchModel(model)) {
      return underlying(model, context, options);
    }

    return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
      if (isDisabledDeepSeekV4ThinkingLevel(params.thinkingLevel)) {
        payload.thinking = { type: "disabled" };
        delete payload.reasoning_effort;
        delete payload.reasoning;
        stripDeepSeekV4ReasoningContent(payload);
        return;
      }

      payload.thinking = { type: "enabled" };
      payload.reasoning_effort = resolveReasoningEffort(params.thinkingLevel);
      ensureDeepSeekV4AssistantReasoningContent(payload, {
        shouldBackfillAssistantMessage: params.shouldBackfillAssistantReasoningContent,
      });
    });
  };
}

type ThinkingOnlyFinalTextStream = Awaited<ReturnType<StreamFn>>;

function promoteThinkingOnlyFinalOutputToText(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const record = message as { content?: unknown; stopReason?: unknown };
  if (record.stopReason !== "stop" && record.stopReason !== "length") {
    return;
  }
  if (!Array.isArray(record.content) || record.content.length === 0) {
    return;
  }

  let hasVisibleText = false;
  let hasToolCall = false;
  let hasVisibleThinking = false;
  for (const block of record.content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; text?: unknown; thinking?: unknown };
    if (
      typedBlock.type === "text" &&
      typeof typedBlock.text === "string" &&
      typedBlock.text.trim()
    ) {
      hasVisibleText = true;
    }
    if (typedBlock.type === "toolCall" || typedBlock.type === "tool_use") {
      hasToolCall = true;
    }
    if (
      typedBlock.type === "thinking" &&
      typeof typedBlock.thinking === "string" &&
      typedBlock.thinking.trim()
    ) {
      hasVisibleThinking = true;
    }
  }
  if (hasVisibleText || hasToolCall || !hasVisibleThinking) {
    return;
  }

  record.content = record.content.map((block) => {
    if (!block || typeof block !== "object") {
      return block;
    }
    const typedBlock = block as { type?: unknown; thinking?: unknown };
    if (
      typedBlock.type !== "thinking" ||
      typeof typedBlock.thinking !== "string" ||
      !typedBlock.thinking.trim()
    ) {
      return block;
    }
    return { type: "text", text: typedBlock.thinking };
  });
}

function wrapThinkingOnlyFinalTextStream(
  stream: ThinkingOnlyFinalTextStream,
): ThinkingOnlyFinalTextStream {
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    promoteThinkingOnlyFinalOutputToText(message);
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] =
    function () {
      const iterator = originalAsyncIterator();
      return {
        async next() {
          const result = await iterator.next();
          if (!result.done && result.value && typeof result.value === "object") {
            const event = result.value as { partial?: unknown; message?: unknown };
            promoteThinkingOnlyFinalOutputToText(event.partial);
            promoteThinkingOnlyFinalOutputToText(event.message);
          }
          return result;
        },
        async return(value?: unknown) {
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    };
  return stream;
}

/** @deprecated OpenAI-compatible provider stream helper; do not use from third-party plugins. */
export function createThinkingOnlyFinalTextWrapper(params: {
  baseStreamFn: StreamFn | undefined;
  shouldPatchModel: (model: Parameters<StreamFn>[0]) => boolean;
}): StreamFn | undefined {
  if (!params.baseStreamFn) {
    return undefined;
  }
  const underlying = params.baseStreamFn;
  return (model, context, options) => {
    const maybeStream = underlying(model, context, options);
    if (!params.shouldPatchModel(model)) {
      return maybeStream;
    }
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapThinkingOnlyFinalTextStream(stream));
    }
    return wrapThinkingOnlyFinalTextStream(maybeStream);
  };
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export type GoogleThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export type GoogleThinkingInputLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "adaptive"
  | "high"
  | "max"
  | "xhigh";

// Gemini 2.5 Pro only works in thinking mode and rejects thinkingBudget=0 with
// "Budget 0 is invalid. This model only works in thinking mode."
/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleThinkingRequiredModel(modelId: string): boolean {
  return normalizeLowercaseStringOrEmpty(modelId).includes("gemini-2.5-pro");
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleGemini25ThinkingBudgetModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-/.test(normalizeLowercaseStringOrEmpty(modelId));
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleGemini3ProModel(modelId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return /(?:^|\/)gemini-(?:3(?:\.\d+)?-pro|pro-latest)(?:-|$)/.test(normalized);
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleGemini3FlashModel(modelId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return /(?:^|\/)gemini-(?:3(?:\.\d+)?-flash|flash(?:-lite)?-latest)(?:-|$)/.test(normalized);
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function isGoogleGemini3ThinkingLevelModel(modelId: string): boolean {
  return isGoogleGemini3ProModel(modelId) || isGoogleGemini3FlashModel(modelId);
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function resolveGoogleGemini3ThinkingLevel(params: {
  modelId?: string;
  thinkingLevel?: GoogleThinkingInputLevel;
  thinkingBudget?: number;
}): GoogleThinkingLevel | undefined {
  if (typeof params.modelId !== "string") {
    return undefined;
  }
  if (isGoogleGemini3ProModel(params.modelId)) {
    switch (params.thinkingLevel) {
      case "off":
      case "minimal":
      case "low":
        return "LOW";
      case "medium":
      case "high":
      case "max":
      case "xhigh":
        return "HIGH";
      case "adaptive":
        return undefined;
      case undefined:
        break;
    }
    if (typeof params.thinkingBudget === "number") {
      if (params.thinkingBudget < 0) {
        return undefined;
      }
      return params.thinkingBudget <= 2048 ? "LOW" : "HIGH";
    }
    return undefined;
  }
  if (!isGoogleGemini3FlashModel(params.modelId)) {
    return undefined;
  }
  switch (params.thinkingLevel) {
    case "off":
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
    case "max":
    case "xhigh":
      return "HIGH";
    case "adaptive":
      return undefined;
    case undefined:
      break;
  }
  if (typeof params.thinkingBudget !== "number") {
    return undefined;
  }
  if (params.thinkingBudget < 0) {
    return undefined;
  }
  if (params.thinkingBudget <= 0) {
    return "MINIMAL";
  }
  if (params.thinkingBudget <= 2048) {
    return "LOW";
  }
  if (params.thinkingBudget <= 8192) {
    return "MEDIUM";
  }
  return "HIGH";
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function stripInvalidGoogleThinkingBudget(params: {
  thinkingConfig: Record<string, unknown>;
  modelId?: string;
}): boolean {
  if (
    params.thinkingConfig.thinkingBudget !== 0 ||
    typeof params.modelId !== "string" ||
    !isGoogleThinkingRequiredModel(params.modelId)
  ) {
    return false;
  }
  delete params.thinkingConfig.thinkingBudget;
  return true;
}

function isGemma4Model(modelId: string): boolean {
  return normalizeLowercaseStringOrEmpty(modelId).startsWith("gemma-4");
}

function mapThinkLevelToGemma4ThinkingLevel(
  thinkingLevel?: GoogleThinkingInputLevel,
): "MINIMAL" | "HIGH" | undefined {
  switch (thinkingLevel) {
    case "off":
      return undefined;
    case "minimal":
    case "low":
      return "MINIMAL";
    case "medium":
    case "adaptive":
    case "high":
    case "max":
    case "xhigh":
      return "HIGH";
    default:
      return undefined;
  }
}

function normalizeGemma4ThinkingLevel(value: unknown): "MINIMAL" | "HIGH" | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  switch (value.trim().toUpperCase()) {
    case "MINIMAL":
    case "LOW":
      return "MINIMAL";
    case "MEDIUM":
    case "HIGH":
      return "HIGH";
    default:
      return undefined;
  }
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function sanitizeGoogleThinkingPayload(params: {
  payload: unknown;
  modelId?: string;
  thinkingLevel?: GoogleThinkingInputLevel;
}): void {
  if (!params.payload || typeof params.payload !== "object") {
    return;
  }
  const payloadObj = params.payload as Record<string, unknown>;
  sanitizeGoogleThinkingConfigContainer({
    container: payloadObj.config,
    modelId: params.modelId,
    thinkingLevel: params.thinkingLevel,
  });
  sanitizeGoogleThinkingConfigContainer({
    container: payloadObj.generationConfig,
    modelId: params.modelId,
    thinkingLevel: params.thinkingLevel,
  });
}

function sanitizeGoogleThinkingConfigContainer(params: {
  container: unknown;
  modelId?: string;
  thinkingLevel?: GoogleThinkingInputLevel;
}): void {
  if (!params.container || typeof params.container !== "object") {
    return;
  }
  const configObj = params.container as Record<string, unknown>;
  const thinkingConfig = configObj.thinkingConfig;
  if (!thinkingConfig || typeof thinkingConfig !== "object") {
    return;
  }
  const thinkingConfigObj = thinkingConfig as Record<string, unknown>;

  if (typeof params.modelId === "string" && isGemma4Model(params.modelId)) {
    const normalizedThinkingLevel = normalizeGemma4ThinkingLevel(thinkingConfigObj.thinkingLevel);
    const explicitMappedLevel = mapThinkLevelToGemma4ThinkingLevel(params.thinkingLevel);
    const disabledViaBudget =
      typeof thinkingConfigObj.thinkingBudget === "number" && thinkingConfigObj.thinkingBudget <= 0;
    const hadThinkingBudget = thinkingConfigObj.thinkingBudget !== undefined;
    delete thinkingConfigObj.thinkingBudget;

    if (
      params.thinkingLevel === "off" ||
      (disabledViaBudget && explicitMappedLevel === undefined && !normalizedThinkingLevel)
    ) {
      delete thinkingConfigObj.thinkingLevel;
      if (Object.keys(thinkingConfigObj).length === 0) {
        delete configObj.thinkingConfig;
      }
      return;
    }

    const mappedLevel =
      explicitMappedLevel ?? normalizedThinkingLevel ?? (hadThinkingBudget ? "MINIMAL" : undefined);

    if (mappedLevel) {
      thinkingConfigObj.thinkingLevel = mappedLevel;
    }
    return;
  }

  const thinkingBudget = thinkingConfigObj.thinkingBudget;

  if (
    params.thinkingLevel === "adaptive" &&
    typeof params.modelId === "string" &&
    isGoogleGemini25ThinkingBudgetModel(params.modelId)
  ) {
    delete thinkingConfigObj.thinkingLevel;
    thinkingConfigObj.thinkingBudget = -1;
    return;
  }

  if (
    params.thinkingLevel === "adaptive" &&
    typeof params.modelId === "string" &&
    isGoogleGemini3ThinkingLevelModel(params.modelId)
  ) {
    delete thinkingConfigObj.thinkingBudget;
    delete thinkingConfigObj.thinkingLevel;
    if (Object.keys(thinkingConfigObj).length === 0) {
      delete configObj.thinkingConfig;
    }
    return;
  }

  if (typeof params.modelId === "string" && isGoogleGemini3ThinkingLevelModel(params.modelId)) {
    const mappedLevel = resolveGoogleGemini3ThinkingLevel({
      modelId: params.modelId,
      thinkingLevel: params.thinkingLevel,
      thinkingBudget: typeof thinkingBudget === "number" ? thinkingBudget : undefined,
    });
    delete thinkingConfigObj.thinkingBudget;
    if (mappedLevel) {
      thinkingConfigObj.thinkingLevel = mappedLevel;
    }
    if (Object.keys(thinkingConfigObj).length === 0) {
      delete configObj.thinkingConfig;
    }
    return;
  }

  if (
    stripInvalidGoogleThinkingBudget({ thinkingConfig: thinkingConfigObj, modelId: params.modelId })
  ) {
    if (Object.keys(thinkingConfigObj).length === 0) {
      delete configObj.thinkingConfig;
    }
    return;
  }

  if (typeof thinkingBudget !== "number" || thinkingBudget >= 0) {
    return;
  }

  // pi-ai can emit thinkingBudget=-1 for some Google model IDs; a negative budget
  // is invalid for Google-compatible backends and can lead to malformed handling.
  delete thinkingConfigObj.thinkingBudget;
  if (Object.keys(thinkingConfigObj).length === 0) {
    delete configObj.thinkingConfig;
  }
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function createGoogleThinkingPayloadWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel?: GoogleThinkingInputLevel,
): StreamFn {
  return createPayloadPatchStreamWrapper(baseStreamFn, ({ payload, model }) => {
    if (model.api === "google-generative-ai") {
      sanitizeGoogleThinkingPayload({
        payload,
        modelId: model.id,
        thinkingLevel,
      });
    }
  });
}

/** @deprecated Google provider-owned stream helper; do not use from third-party plugins. */
export function createGoogleThinkingStreamWrapper(
  ctx: ProviderWrapStreamFnContext,
): NonNullable<ProviderWrapStreamFnContext["streamFn"]> {
  return createGoogleThinkingPayloadWrapper(ctx.streamFn, ctx.thinkingLevel);
}

export {
  applyAnthropicPayloadPolicyToParams,
  resolveAnthropicPayloadPolicy,
} from "../agents/anthropic-payload-policy.js";
export { applyAnthropicEphemeralCacheControlMarkers } from "../agents/pi-embedded-runner/anthropic-cache-control-payload.js";
export {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "../agents/pi-embedded-runner/moonshot-thinking-stream-wrappers.js";
export { streamWithPayloadPatch };
export {
  createToolStreamWrapper,
  createZaiToolStreamWrapper,
} from "../agents/pi-embedded-runner/zai-stream-wrappers.js";
