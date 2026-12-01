// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { ChatContext } from '../chat_context.js';
import { toChatCtx as toChatCtxAws } from './aws.js';
import { toChatCtx as toChatCtxGoogle } from './google.js';
import { toChatCtx as toChatCtxMistralai } from './mistralai.js';
import {
  toChatCtx as toChatCtxOpenai,
  toResponsesChatCtx as toResponsesChatCtxOpenai,
} from './openai.js';

export type ProviderFormat = 'openai' | 'openai.responses' | 'google' | 'mistralai' | 'aws';

/** Provider-specific options for {@link ChatContext.toProviderFormat}. */
export interface ProviderFormatOptions {
  /**
   * `aws` only: end the conversation with a Bedrock `cachePoint` block so that the next request
   * reads the earlier turns from the prompt cache. Defaults to `false`.
   */
  cacheMessages?: boolean;
}

export async function toChatCtx(
  format: ProviderFormat,
  chatCtx: ChatContext,
  injectDummyUserMessage: boolean = true,
  options: ProviderFormatOptions = {},
) {
  switch (format) {
    case 'openai':
      return await toChatCtxOpenai(chatCtx, injectDummyUserMessage);
    case 'openai.responses':
      return await toResponsesChatCtxOpenai(chatCtx, injectDummyUserMessage);
    case 'google':
      return await toChatCtxGoogle(chatCtx, injectDummyUserMessage);
    case 'mistralai':
      return toChatCtxMistralai(chatCtx, injectDummyUserMessage);
    case 'aws':
      return await toChatCtxAws(chatCtx, injectDummyUserMessage, {
        cacheMessages: options.cacheMessages,
      });
    default:
      throw new Error(`Unsupported provider format: ${format}`);
  }
}
