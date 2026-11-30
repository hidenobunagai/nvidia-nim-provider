import * as vscode from "vscode";
import {
  getDataPartTextValue,
  getTextPartValue,
  getToolCallInfo,
  getToolResultTexts,
  isToolResultPart,
  type LegacyPart,
} from "./message-parts";

/**
 * CJK and full-width characters.  Modern tokenizers typically encode these at
 * roughly one token per character (or more), so they must not be estimated at
 * the Latin-text rate of ~2 chars per token — doing so undercounts
 * Japanese/Chinese/Korean input by about half and can let over-limit requests
 * slip through to the API.
 */
const CJK_CHAR_PATTERN =
  /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60\uFFE0-\uFFE6]/;

/**
 * Estimate tokens for a piece of text.
 * - CJK / full-width characters count as ~1 token each.
 * - All other characters count as ~1/2 token each.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    // Supplementary-plane CJK (Ext B and later, U+20000–U+2FA1F) arrives as a
    // surrogate pair, so the BMP-only pattern above cannot match it; without
    // this range those ideographs were counted at the Latin rate.
    const isSupplementaryCjk = codePoint >= 0x20000 && codePoint <= 0x2fa1f;
    if (isSupplementaryCjk || CJK_CHAR_PATTERN.test(ch)) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return cjkCount + Math.ceil(otherCount / 2);
}

function stringifyToolArguments(args: unknown): string {
  if (args === undefined) return "";
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
}

export function estimateMessagesTokens(
  messages: readonly { content: (vscode.LanguageModelInputPart | LegacyPart)[] }[],
): number {
  let total = 0;
  for (const message of messages) {
    for (const part of message.content) {
      // Tool calls and tool results are sent to the API verbatim by
      // convertMessages (name + JSON arguments, and the result text), and in
      // agent mode they are usually the largest part of the payload. They
      // were previously ignored here, so the context-window guard in
      // provider.ts and the output-budget calculation could be bypassed by
      // a conversation whose visible text was short but whose tool payload
      // was large, and the API rejected it instead of the structured
      // TOKEN_LIMIT_EXCEEDED error.
      const toolCall = getToolCallInfo(part);
      if (toolCall) {
        total += estimateTokens(toolCall.name ?? "");
        total += estimateTokens(stringifyToolArguments(toolCall.args));
        continue;
      }
      if (isToolResultPart(part)) {
        for (const text of getToolResultTexts(part)) {
          total += estimateTokens(text);
        }
        continue;
      }
      const textValue = getTextPartValue(part) ?? getDataPartTextValue(part);
      if (textValue !== undefined) {
        total += estimateTokens(textValue);
      }
    }
  }
  return total;
}
