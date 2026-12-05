// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { log } from '../../log.js';
import type { ChatContext, FunctionCall, ImageContent } from '../chat_context.js';
import { isInstructions } from '../chat_context.js';
import { type SerializedImage, serializeImage } from '../utils.js';
import { convertMidConversationInstructions, groupToolCalls } from './utils.js';

const AWS_IMAGE_FORMATS: Record<string, string> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const CACHE_POINT = { cachePoint: { type: 'default' } } as const;

export interface AWSFormatData {
  systemMessages: string[] | null;
}

/**
 * A reasoning block a model produced before a tool call, kept as opaque data in
 * `FunctionCall.extra.aws.reasoning` so it can be sent back unchanged. Bedrock rejects the
 * follow-up of a tool call on models that require their signed reasoning to be replayed.
 * Redacted content is base64 encoded to keep the chat history JSON-safe. `leading` is true for a
 * block the model produced before any text or tool call of its response, which goes at the start
 * of the turn; any other block goes directly before the tool call it is stored on. A missing flag
 * counts as leading.
 */
type AWSStoredReasoning =
  | { reasoningText: { text: string; signature: string }; leading?: boolean }
  | { redactedContent: string; leading?: boolean };

export interface AWSFormatOptions {
  /**
   * End the serialized conversation with a Bedrock `cachePoint` block, so the next request reads
   * the earlier turns from the prompt cache.
   */
  cacheMessages?: boolean;
  /**
   * Whether the model accepts the tool result `status` field, which only Amazon Nova and
   * Anthropic Claude 3 and 4 models support. When `false`, the field is omitted; the result text
   * is sent either way. Defaults to `false`.
   */
  supportsToolResultStatus?: boolean;
}

/**
 * Convert a LiveKit ChatContext into Amazon Bedrock Converse `messages` and system texts.
 *
 * @remarks
 * With `cacheMessages`, a `cachePoint` block follows the last block of conversation content in
 * the serialized messages: the latest user message, tool call or tool result that produced
 * content. Tool results are serialized next to their calls, so this is not always the last item
 * of `chatCtx`. System and developer messages after the preamble, such as
 * `generateReply({ instructions })`, are rewritten into user turns for this request only and never
 * end the cached prefix: a cachePoint after their text would end it on content the next request
 * no longer sends, so it would never be read.
 */
export async function toChatCtx(
  chatCtx: ChatContext,
  injectDummyUserMessage: boolean = true,
  { cacheMessages = false, supportsToolResultStatus = false }: AWSFormatOptions = {},
): Promise<[Record<string, unknown>[], AWSFormatData]> {
  // ids survive convertMidConversationInstructions, so the rewritten instructions can still be
  // told apart from the conversation
  const instructionIds = new Set(
    chatCtx.items
      .filter(
        (item) => item.type === 'message' && (item.role === 'system' || item.role === 'developer'),
      )
      .map((item) => item.id),
  );
  chatCtx = convertMidConversationInstructions(chatCtx);

  const messages: Record<string, unknown>[] = [];
  const systemMessages: string[] = [];
  let currentRole: 'user' | 'assistant' | null = null;
  let currentContent: Record<string, unknown>[] = [];
  let cacheAt: { content: Record<string, unknown>[]; index: number } | null = null;

  // the start of each group is where its assistant turn begins
  const items = groupToolCalls(chatCtx).flatMap((group) =>
    group.flatten().map((msg, i) => ({ msg, groupStart: i === 0 })),
  );
  // where the current group's blocks start in `currentContent`, and how many leading reasoning
  // blocks were placed there so far
  let turnStart = 0;
  let turnLeadingCount = 0;

  for (const { msg, groupStart } of items) {
    if (
      msg.type === 'message' &&
      (msg.role === 'system' || msg.role === 'developer') &&
      msg.rawTextContent
    ) {
      systemMessages.push(msg.rawTextContent);
      continue;
    }

    let role: 'user' | 'assistant';
    if (msg.type === 'message') {
      role = msg.role === 'assistant' ? 'assistant' : 'user';
    } else if (msg.type === 'function_call') {
      role = 'assistant';
    } else if (msg.type === 'function_call_output') {
      role = 'user';
    } else {
      continue;
    }

    if (role !== currentRole) {
      if (currentRole !== null && currentContent.length > 0) {
        messages.push({ role: currentRole, content: currentContent });
      }
      currentContent = [];
      currentRole = role;
    }

    const blocksBefore = currentContent.length;
    if (groupStart) {
      turnStart = blocksBefore;
      turnLeadingCount = 0;
    }
    if (msg.type === 'message') {
      for (const content of msg.content) {
        if (typeof content === 'string') {
          if (content) currentContent.push({ text: content });
        } else if (isInstructions(content)) {
          if (content.value) currentContent.push({ text: content.value });
        } else if (content.type === 'image_content') {
          currentContent.push(await toImageBlock(content));
        }
        // audio content has no Bedrock Converse representation
      }
    } else if (msg.type === 'function_call') {
      for (const { block, leading } of toReasoningBlocks(msg)) {
        if (leading) {
          // produced before the turn's text and tool calls
          currentContent.splice(turnStart + turnLeadingCount, 0, block);
          turnLeadingCount += 1;
        } else {
          currentContent.push(block);
        }
      }
      currentContent.push({
        toolUse: {
          toolUseId: msg.callId,
          name: msg.name,
          input: parseToolCallArguments(msg),
        },
      });
    } else {
      currentContent.push({
        toolResult: {
          toolUseId: msg.callId,
          content: [{ text: msg.output }],
          ...(supportsToolResultStatus && { status: msg.isError ? 'error' : 'success' }),
        },
      });
    }

    // an item that added no block (e.g. audio only) leaves the boundary where it was
    if (cacheMessages && !instructionIds.has(msg.id) && currentContent.length > blocksBefore) {
      cacheAt = { content: currentContent, index: currentContent.length };
    }
  }

  if (currentRole !== null && currentContent.length > 0) {
    messages.push({ role: currentRole, content: currentContent });
  }

  // the content list is the one stored in `messages`, so this edits the request
  if (cacheAt !== null) {
    cacheAt.content.splice(cacheAt.index, 0, { ...CACHE_POINT });
  }

  if (injectDummyUserMessage && (messages.length === 0 || messages[0]!.role !== 'user')) {
    messages.unshift({ role: 'user', content: [{ text: '(empty)' }] });
  }

  return [messages, { systemMessages: systemMessages.length > 0 ? systemMessages : null }];
}

/**
 * Parse a stored function call's arguments into an object.
 *
 * @remarks
 * Bedrock takes tool-use input as a JSON object. History restored from storage or produced by a
 * custom `llmNode` may hold arguments that are not one; sending an empty object keeps every later
 * turn working instead of failing on the same historical entry each time.
 */
function parseToolCallArguments(call: FunctionCall): Record<string, unknown> {
  if (!call.args) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(call.args);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // unparsable arguments are handled below
  }
  log().warn(
    { callId: call.callId, toolName: call.name },
    'function call arguments are not a JSON object, sending an empty object to AWS Bedrock',
  );
  return {};
}

function toReasoningBlocks(
  call: FunctionCall,
): { block: Record<string, unknown>; leading: boolean }[] {
  const stored = (call.extra.aws as { reasoning?: AWSStoredReasoning[] } | undefined)?.reasoning;
  if (!Array.isArray(stored)) {
    return [];
  }
  return stored.map((block) => ({
    block: {
      reasoningContent:
        'redactedContent' in block
          ? { redactedContent: Buffer.from(block.redactedContent, 'base64') }
          : { reasoningText: { ...block.reasoningText } },
    },
    leading: block.leading !== false,
  }));
}

async function toImageBlock(image: ImageContent): Promise<Record<string, unknown>> {
  const cacheKey = 'serialized_image';
  if (!image._cache[cacheKey]) {
    image._cache[cacheKey] = await serializeImage(image);
  }
  const img: SerializedImage = image._cache[cacheKey];

  if (img.externalUrl) {
    throw new Error('external_url is not supported by AWS Bedrock.');
  }
  if (img.base64Data === undefined) {
    throw new Error('AWS Bedrock image content has no data.');
  }

  return {
    image: {
      format: imageFormat(img.mimeType),
      source: { bytes: Buffer.from(img.base64Data, 'base64') },
    },
  };
}

function imageFormat(mimeType: string | undefined): string {
  if (!mimeType) {
    return 'jpeg';
  }
  const format = AWS_IMAGE_FORMATS[mimeType];
  if (format === undefined) {
    throw new Error(`Unsupported mime_type ${mimeType} for AWS Bedrock images`);
  }
  return format;
}
