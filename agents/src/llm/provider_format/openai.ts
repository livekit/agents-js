// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { ChatContent, ChatContext, ChatItem, ImageContent } from '../chat_context.js';
import { isInstructions } from '../chat_context.js';
import { type SerializedImage, serializeImage } from '../utils.js';
import { groupToolCalls } from './utils.js';

const EXTRA_CONTENT_KEYS = ['google', 'livekit', 'xai'] as const;

function filterExtra(extra: Record<string, unknown>): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const key of EXTRA_CONTENT_KEYS) {
    if (extra[key]) {
      filtered[key] = extra[key];
    }
  }
  return filtered;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function toChatCtx(chatCtx: ChatContext, injectDummyUserMessage: boolean = true) {
  const itemGroups = groupToolCalls(chatCtx);
  const messages: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any

  for (const group of itemGroups) {
    if (group.isEmpty) continue;

    const message: Record<string, any> = group.message // eslint-disable-line @typescript-eslint/no-explicit-any
      ? await toChatItem(group.message)
      : { role: 'assistant' };

    const toolCalls = group.toolCalls.map((toolCall) => {
      const tc: Record<string, any> = {
        type: 'function',
        id: toolCall.callId,
        function: { name: toolCall.name, arguments: toolCall.args },
      };

      const extraContent = toolCall.extra ? filterExtra(toolCall.extra) : {};
      if (!extraContent.google && toolCall.thoughtSignature) {
        extraContent.google = { thoughtSignature: toolCall.thoughtSignature };
      }
      if (Object.keys(extraContent).length > 0) {
        tc.extra_content = extraContent;
      }
      return tc;
    });

    if (toolCalls.length > 0) {
      message['tool_calls'] = toolCalls;
    }

    messages.push(message);

    for (const toolOutput of group.toolOutputs) {
      messages.push(await toChatItem(toolOutput));
    }
  }

  return messages;
}

/** Keep captions next to their images while joining adjacent text as in text-only messages. */
async function toMessageContent<T>(
  content: ChatContent[],
  textType: 'text' | 'input_text',
  toImage: (image: ImageContent) => Promise<T>,
) {
  const parts: (T | { type: typeof textType; text: string })[] = [];
  let text = '';

  for (const part of content) {
    if (typeof part === 'string' || isInstructions(part)) {
      if (text) text += '\n';
      text += typeof part === 'string' ? part : part.value;
    } else if (part.type === 'image_content') {
      if (text) parts.push({ type: textType, text });
      text = '';
      parts.push(await toImage(part));
    } else {
      throw new Error(`Unsupported content type: ${part.type}`);
    }
  }

  if (parts.length === 0) return text;
  if (text) parts.push({ type: textType, text });
  return parts;
}

async function toChatItem(item: ChatItem) {
  if (item.type === 'message') {
    const content = await toMessageContent(item.content, 'text', toImageContent);
    const result: Record<string, unknown> = { role: item.role, content };

    if (item.extra) {
      const extraContent = filterExtra(item.extra);
      if (Object.keys(extraContent).length > 0) {
        result.extra_content = extraContent;
      }
    }

    return result;
  } else if (item.type === 'function_call') {
    const tc: Record<string, any> = {
      id: item.callId,
      type: 'function',
      function: { name: item.name, arguments: item.args },
    };

    const extraContent = item.extra ? filterExtra(item.extra) : {};
    if (!extraContent.google && item.thoughtSignature) {
      extraContent.google = { thoughtSignature: item.thoughtSignature };
    }
    if (Object.keys(extraContent).length > 0) {
      tc.extra_content = extraContent;
    }

    return {
      role: 'assistant',
      tool_calls: [tc],
    };
  } else if (item.type === 'function_call_output') {
    return {
      role: 'tool',
      tool_call_id: item.callId,
      content: item.output,
    };
  }
  // Skip other item types (e.g., agent_handoff)
  // These should be filtered by groupToolCalls, but this is a safety net
  throw new Error(`Unsupported item type: ${item['type']}`);
}

async function toImageContent(content: ImageContent) {
  const cacheKey = 'serialized_image'; // TODO: use hash of encoding options if available
  let serialized: SerializedImage;

  if (content._cache[cacheKey] === undefined) {
    serialized = await serializeImage(content);
    content._cache[cacheKey] = serialized;
  }
  serialized = content._cache[cacheKey];

  // Convert SerializedImage to OpenAI format
  if (serialized.externalUrl) {
    return {
      type: 'image_url',
      image_url: {
        url: serialized.externalUrl,
        detail: serialized.inferenceDetail,
      },
    };
  }

  if (serialized.base64Data === undefined) {
    throw new Error('Serialized image has no data bytes');
  }

  return {
    type: 'image_url',
    image_url: {
      url: `data:${serialized.mimeType};base64,${serialized.base64Data}`,
      detail: serialized.inferenceDetail,
    },
  };
}

async function toResponsesImageContent(content: ImageContent) {
  const cacheKey = 'serialized_image';
  let serialized: SerializedImage;

  if (content._cache[cacheKey] === undefined) {
    serialized = await serializeImage(content);
    content._cache[cacheKey] = serialized;
  }
  serialized = content._cache[cacheKey];

  if (serialized.externalUrl) {
    return {
      type: 'input_image' as const,
      image_url: serialized.externalUrl,
      detail: serialized.inferenceDetail,
    };
  }

  if (serialized.base64Data === undefined) {
    throw new Error('Serialized image has no data bytes');
  }

  return {
    type: 'input_image' as const,
    image_url: `data:${serialized.mimeType};base64,${serialized.base64Data}`,
    detail: serialized.inferenceDetail,
  };
}

export async function toResponsesChatCtx(
  chatCtx: ChatContext,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  injectDummyUserMessage: boolean = true,
) {
  const itemGroups = groupToolCalls(chatCtx);
  const messages: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any

  for (const group of itemGroups) {
    if (group.isEmpty) continue;

    if (group.message) {
      messages.push(await toResponsesChatItem(group.message));
    }

    for (const toolCall of group.toolCalls) {
      messages.push({
        type: 'function_call',
        call_id: toolCall.callId,
        name: toolCall.name,
        arguments: toolCall.args,
      });
    }

    for (const toolOutput of group.toolOutputs) {
      messages.push(await toResponsesChatItem(toolOutput));
    }
  }

  return messages;
}

async function toResponsesChatItem(item: ChatItem) {
  if (item.type === 'message') {
    const content = await toMessageContent(item.content, 'input_text', toResponsesImageContent);
    const result: Record<string, unknown> = { role: item.role, content };
    if (item.role === 'assistant') {
      const phase = (item.extra?.openai as Record<string, unknown> | undefined)?.phase;
      if (phase !== undefined) {
        result.phase = phase;
      }
    }

    return result;
  } else if (item.type === 'function_call') {
    return {
      type: 'function_call',
      call_id: item.callId,
      name: item.name,
      arguments: item.args,
    };
  } else if (item.type === 'function_call_output') {
    return {
      type: 'function_call_output',
      call_id: item.callId,
      output: item.output,
    };
  }

  throw new Error(`Unsupported item type: ${item['type']}`);
}
