// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { ChatContext, ChatItem, ImageContent } from '../chat_context.js';
import { isInstructions } from '../chat_context.js';
import { type SerializedImage, serializeImage } from '../utils.js';
import { convertMidConversationInstructions, groupToolCalls } from './utils.js';

export interface GoogleFormatData {
  systemMessages: string[] | null;
}

export async function toChatCtx(
  chatCtx: ChatContext,
  injectDummyUserMessage: boolean = true,
): Promise<[Record<string, unknown>[], GoogleFormatData]> {
  chatCtx = convertMidConversationInstructions(chatCtx);

  const turns: Record<string, unknown>[] = [];
  const systemMessages: string[] = [];
  let currentRole: string | null = null;
  let parts: Record<string, unknown>[] = [];

  // Flatten all grouped tool calls to get individual messages
  const itemGroups = groupToolCalls(chatCtx);
  const flattenedItems: ChatItem[] = [];

  for (const group of itemGroups) {
    flattenedItems.push(...group.flatten());
  }

  for (const msg of flattenedItems) {
    // Handle system messages separately
    if (msg.type === 'message' && msg.role === 'system' && msg.rawTextContent) {
      systemMessages.push(msg.rawTextContent);
      continue;
    }

    let role: string;
    if (msg.type === 'message') {
      role = msg.role === 'assistant' ? 'model' : 'user';
    } else if (msg.type === 'function_call') {
      role = 'model';
    } else if (msg.type === 'function_call_output') {
      role = 'user';
    } else {
      continue; // Skip unknown message types
    }

    const itemParts: Record<string, unknown>[] = [];
    if (msg.type === 'message') {
      for (const content of msg.content) {
        if (content && typeof content === 'string') {
          itemParts.push({ text: content });
        } else if (isInstructions(content)) {
          itemParts.push({ text: content.value });
        } else if (content && typeof content === 'object') {
          if (content.type === 'image_content') {
            itemParts.push(await toImagePart(content));
          } else if (content.type === 'audio_content') {
            continue;
          } else {
            // Handle other content types as JSON
            itemParts.push({ text: JSON.stringify(content) });
          }
        }
      }
    } else if (msg.type === 'function_call') {
      const functionCallPart: Record<string, unknown> = {
        functionCall: {
          id: msg.callId,
          name: msg.name,
          args: JSON.parse(msg.args || '{}'),
        },
      };
      if (msg.thoughtSignature) {
        functionCallPart.thoughtSignature = msg.thoughtSignature;
      }
      itemParts.push(functionCallPart);
    } else if (msg.type === 'function_call_output') {
      const response = msg.isError ? { error: msg.output } : { output: msg.output };
      itemParts.push({
        functionResponse: {
          id: msg.callId,
          name: msg.name,
          response,
        },
      });
    }

    if (itemParts.length === 0) {
      continue;
    }

    if (role !== currentRole) {
      if (currentRole !== null) {
        turns.push({ role: currentRole, parts });
      }
      parts = [];
      currentRole = role;
    }
    parts.push(...itemParts);
  }

  // Finalize the last turn
  if (currentRole !== null && parts.length > 0) {
    turns.push({ role: currentRole, parts });
  }

  // Gemini requires the last message to end with user's turn before they can generate
  if (injectDummyUserMessage && turns.at(-1)?.role !== 'user') {
    turns.push({ role: 'user', parts: [{ text: '.' }] });
  }

  return [
    turns,
    {
      systemMessages: systemMessages.length > 0 ? systemMessages : null,
    },
  ];
}

async function toImagePart(image: ImageContent): Promise<Record<string, unknown>> {
  const cacheKey = 'serialized_image';
  if (!image._cache[cacheKey]) {
    image._cache[cacheKey] = await serializeImage(image);
  }
  const img: SerializedImage = image._cache[cacheKey];

  if (img.externalUrl) {
    const mimeType = img.mimeType || 'image/jpeg';
    return {
      fileData: {
        fileUri: img.externalUrl,
        mimeType,
      },
    };
  }

  return {
    inlineData: {
      data: img.base64Data,
      mimeType: img.mimeType,
    },
  };
}
