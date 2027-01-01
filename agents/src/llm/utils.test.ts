// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import * as z4 from 'zod/v4';
import { log } from '../log.js';
import {
  AgentHandoffItem,
  ChatContext,
  ChatMessage,
  FunctionCall,
  FunctionCallOutput,
  type ImageContent,
} from './chat_context.js';
import { ToolContext, ToolResult, tool } from './tool_context.js';
import {
  ThinkingTokenFilter,
  _computeLCS,
  computeChatCtxDiff,
  executeToolCall,
  formatChatHistory,
  parseFunctionArguments,
  parseToolArguments,
  serializeImage,
  stripThinkingTokens,
  validateChatContextStructure,
} from './utils.js';

const GEMMA_THINK_TAGS: [string, string] = ['<|channel>thought', '<channel|>'];

function collectVisibleText(
  chunks: Array<string | null | undefined>,
  thinkTags?: [string, string],
) {
  const state = thinkTags ? new ThinkingTokenFilter(...thinkTags) : new ThinkingTokenFilter();
  const visible: string[] = [];

  for (const chunk of chunks) {
    const content = stripThinkingTokens(chunk, state);
    if (content !== undefined) {
      visible.push(content);
    }
  }

  const content = stripThinkingTokens(undefined, state, { final: true });
  if (content !== undefined) {
    visible.push(content);
  }

  return visible.join('');
}

function createChatMessage(
  id: string,
  content: string,
  role: 'user' | 'assistant' | 'system' = 'user',
): ChatMessage {
  return ChatMessage.create({
    id,
    content,
    role,
  });
}

function createChatContext(messages: ChatMessage[]): ChatContext {
  const ctx = new ChatContext();
  for (const message of messages) {
    ctx.items.push(message);
  }
  return ctx;
}

function dpLCSLength(oldIds: string[], newIds: string[]): number {
  const dp = Array.from({ length: oldIds.length + 1 }, () => Array(newIds.length + 1).fill(0));
  for (let i = 1; i <= oldIds.length; i++) {
    for (let j = 1; j <= newIds.length; j++) {
      dp[i]![j] =
        oldIds[i - 1] === newIds[j - 1]
          ? dp[i - 1]![j - 1]! + 1
          : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }
  return dp[oldIds.length]![newIds.length]!;
}

function isSubsequence(subsequence: string[], sequence: string[]): boolean {
  let at = 0;
  for (const item of sequence) {
    if (item === subsequence[at]) at++;
  }
  return at === subsequence.length;
}

function seededRandom(seed: number): () => number {
  let state = seed + 1;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function sample<T>(values: T[], length: number, random: () => number): T[] {
  const shuffled = [...values];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return shuffled.slice(0, length);
}

function createImageContent(
  image: string | VideoFrame,
  inferenceDetail: 'auto' | 'high' | 'low' = 'auto',
  options?: {
    mimeType?: string;
    inferenceWidth?: number;
    inferenceHeight?: number;
  },
): ImageContent {
  return {
    id: 'test-id',
    type: 'image_content',
    image,
    inferenceDetail,
    mimeType: options?.mimeType,
    inferenceWidth: options?.inferenceWidth,
    inferenceHeight: options?.inferenceHeight,
    _cache: {},
  };
}

async function decodeImageToRaw(base64Data: string) {
  const imageBuffer = Buffer.from(base64Data, 'base64');
  const decodedImage = await sharp(imageBuffer).raw().toBuffer({ resolveWithObject: true });
  return { imageBuffer, decodedImage };
}

function createSolidColorFrame(
  width: number,
  height: number,
  color: { r: number; g: number; b: number; a?: number },
  bufferType: VideoBufferType = VideoBufferType.RGBA,
): VideoFrame {
  const channels = bufferType === VideoBufferType.RGB24 ? 3 : 4;
  const frameData = new Uint8Array(width * height * channels);

  for (let i = 0; i < frameData.length; i += channels) {
    frameData[i] = color.r;
    frameData[i + 1] = color.g;
    frameData[i + 2] = color.b;
    if (channels === 4 && color.a !== undefined) {
      frameData[i + 3] = color.a;
    }
  }

  return new VideoFrame(frameData, width, height, bufferType);
}

function createGradientFrame(width: number, height: number): VideoFrame {
  const channels = 4;
  const frameData = new Uint8Array(width * height * channels);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      frameData[idx] = Math.floor((x / (width - 1)) * 255);
      frameData[idx + 1] = Math.floor((y / (height - 1)) * 255);
      frameData[idx + 2] = 128;
      frameData[idx + 3] = 255;
    }
  }

  return new VideoFrame(frameData, width, height, VideoBufferType.RGBA);
}

function createPatternFrame(width: number, height: number, patterns: number[][]): VideoFrame {
  const channels = 4;
  const frameData = new Uint8Array(width * height * channels);

  for (let i = 0; i < patterns.length; i++) {
    const offset = i * 4;
    const pattern = patterns[i]!;
    frameData[offset] = pattern[0]!;
    frameData[offset + 1] = pattern[1]!;
    frameData[offset + 2] = pattern[2]!;
    frameData[offset + 3] = pattern[3]!;
  }

  return new VideoFrame(frameData, width, height, VideoBufferType.RGBA);
}

function verifyPngHeader(imageBuffer: Buffer) {
  expect(imageBuffer[0]).toBe(0x89);
  expect(imageBuffer[1]).toBe(0x50);
  expect(imageBuffer[2]).toBe(0x4e);
  expect(imageBuffer[3]).toBe(0x47);
}

function expectPixel(
  data: Buffer,
  index: number,
  expected: { r: number; g: number; b: number; a: number },
) {
  expect(data[index]).toBe(expected.r);
  expect(data[index + 1]).toBe(expected.g);
  expect(data[index + 2]).toBe(expected.b);
  expect(data[index + 3]).toBe(expected.a);
}

describe('parseFunctionArguments', () => {
  it('should parse strict JSON arguments', () => {
    expect(parseFunctionArguments('{"a": 1, "b": [2, 3]}')).toEqual({ a: 1, b: [2, 3] });
    expect(parseFunctionArguments('{}')).toEqual({});
    expect(parseFunctionArguments('null')).toEqual({});
  });

  it('should repair malformed JSON arguments', () => {
    expect(parseFunctionArguments('{"arg1": "hi", "optArg2": "yo"')).toEqual({
      arg1: 'hi',
      optArg2: 'yo',
    });
    expect(parseFunctionArguments("{arg1: 'hi'}")).toEqual({ arg1: 'hi' });
  });

  it('should strip leaked chat-template tokens after repair', () => {
    const leaked = '{"orderId": ["<|\\"|\\"O_WAAB70<|\\"|\\"]}';

    expect(parseFunctionArguments(leaked)).toEqual({ orderId: ['O_WAAB70'] });
  });

  it('should leave clean chat-template-like strings unchanged', () => {
    expect(parseFunctionArguments('{"arg1": "<|safe|>"}')).toEqual({ arg1: '<|safe|>' });
  });

  it('should accept pre-parsed argument objects', () => {
    const args = { arg1: 'hi', optArg2: 'yo' };

    expect(parseFunctionArguments(args)).toEqual(args);
  });

  it('should reject non-object argument shapes', () => {
    expect(() => parseFunctionArguments('[1, 2, 3]')).toThrow(/expected object/);
    expect(() => parseFunctionArguments('"just a string"')).toThrow(/non-JSON string/);
  });
});

describe('stripThinkingTokens', () => {
  it('preserves content without thinking tokens', () => {
    expect(collectVisibleText([undefined, '', 'Hello from LiveKit'])).toBe('Hello from LiveKit');
  });

  it('strips complete Gemma reasoning block', () => {
    expect(
      collectVisibleText(
        ['<|channel>thought\nprivate reasoning\n<channel|>answer'],
        GEMMA_THINK_TAGS,
      ),
    ).toBe('answer');
  });

  it('strips empty Gemma reasoning block', () => {
    expect(collectVisibleText(['<|channel>thought\n<channel|>answer'], GEMMA_THINK_TAGS)).toBe(
      'answer',
    );
  });

  it('strips Gemma reasoning across chunks', () => {
    expect(
      collectVisibleText(
        ['<|channel>thought\n', 'private reasoning', '<channel|>', 'answer'],
        GEMMA_THINK_TAGS,
      ),
    ).toBe('answer');
  });

  it('preserves answer after streamed Gemma closing marker', () => {
    expect(
      collectVisibleText(
        ['<|channel>thought\n', 'private reasoning', '<channel|>answer'],
        GEMMA_THINK_TAGS,
      ),
    ).toBe('answer');
  });

  it('strips multiple Gemma reasoning blocks', () => {
    expect(
      collectVisibleText(
        [
          '<|channel>thought\nfirst thought<channel|>first answer; ',
          '<|channel>thought\nsecond thought<channel|>second answer',
        ],
        GEMMA_THINK_TAGS,
      ),
    ).toBe('first answer; second answer');
  });

  it('handles Gemma markers split at arbitrary boundaries', () => {
    expect(
      collectVisibleText(
        Array.from('<|channel>thought\nprivate reasoning<channel|>answer'),
        GEMMA_THINK_TAGS,
      ),
    ).toBe('answer');
  });

  it('preserves visible text before Gemma reasoning', () => {
    expect(
      collectVisibleText(['Let me check that.\n\n<|channel>thought\n<channel|>'], GEMMA_THINK_TAGS),
    ).toBe('Let me check that.\n\n');
  });

  it('preserves Gemma markers without model configuration', () => {
    const content = '<|channel>thought\nprivate reasoning<channel|>answer';

    expect(collectVisibleText([content])).toBe(content);
  });

  it('preserves existing think token behavior', () => {
    expect(collectVisibleText(['<think>', 'private reasoning', '</think>answer'])).toBe('answer');
  });

  it('preserves incomplete marker at end of stream', () => {
    expect(collectVisibleText(['literal <|chan'], GEMMA_THINK_TAGS)).toBe('literal <|chan');
  });

  it('drops unclosed reasoning at end of stream', () => {
    expect(
      collectVisibleText(['before<|channel>thought\nprivate reasoning'], GEMMA_THINK_TAGS),
    ).toBe('before');
  });

  it('flattens list-shaped delta content', () => {
    const state = new ThinkingTokenFilter();
    expect(stripThinkingTokens([{ type: 'text', text: 'Hallo' }], state)).toBe('Hallo');
  });

  it('flattens multiple and string parts', () => {
    const state = new ThinkingTokenFilter();
    expect(
      stripThinkingTokens(
        [{ type: 'text', text: 'Hello ' }, 'from ', { type: 'text', text: 'LiveKit' }],
        state,
      ),
    ).toBe('Hello from LiveKit');
  });

  it('strips thinking tokens inside list parts', () => {
    const state = new ThinkingTokenFilter();
    const visible: string[] = [];
    for (const chunk of [
      [{ type: 'text', text: '<think>private ' }],
      [{ type: 'text', text: 'reasoning</think>answer' }],
    ]) {
      const content = stripThinkingTokens(chunk, state);
      if (content !== undefined) {
        visible.push(content);
      }
    }

    const content = stripThinkingTokens(undefined, state, { final: true });
    if (content !== undefined) {
      visible.push(content);
    }
    expect(visible.join('')).toBe('answer');
  });

  it('ignores list parts without text', () => {
    const state = new ThinkingTokenFilter();
    expect(
      stripThinkingTokens(
        [
          { type: 'image_url', image_url: { url: 'https://x' } },
          { type: 'text', text: 'hi' },
        ],
        state,
      ),
    ).toBe('hi');
  });

  it('treats a list without any text part as no content', () => {
    const state = new ThinkingTokenFilter();
    expect(stripThinkingTokens([], state)).toBeUndefined();
    expect(
      stripThinkingTokens([{ type: 'image_url', image_url: { url: 'https://x' } }], state),
    ).toBeUndefined();
  });

  it('keeps an empty text part as empty content', () => {
    const state = new ThinkingTokenFilter();
    expect(stripThinkingTokens([{ type: 'text', text: '' }], state)).toBe('');
  });

  it('flattens object parts with a text property', () => {
    class Part {
      text = 'typed part';
    }

    const state = new ThinkingTokenFilter();
    expect(stripThinkingTokens([new Part()], state)).toBe('typed part');
  });
});

describe('executeToolCall', () => {
  it('should canonicalize repaired arguments before returning', async () => {
    const removeOrderItem = tool({
      name: 'removeOrderItem',
      description: 'remove order item',
      parameters: z.object({ orderId: z.array(z.string()) }),
      execute: async ({ orderId }) => orderId.join(','),
    });

    const rawArgs = '{"orderId": ["<|\\"|\\"O_WAAB70<|\\"|\\"]}';
    const toolCall = FunctionCall.create({
      callId: 'call-canon-1',
      name: 'removeOrderItem',
      args: rawArgs,
    });

    const result = await executeToolCall(toolCall, new ToolContext([removeOrderItem]));

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toBe('O_WAAB70');
    expect(toolCall.args).not.toBe(rawArgs);
    expect(JSON.parse(toolCall.args)).toEqual({ orderId: ['O_WAAB70'] });
  });

  it('should preserve valid argument structure during execution', async () => {
    const echo = tool({
      name: 'echo',
      description: 'echo',
      parameters: z.object({ arg1: z.string(), optArg2: z.string().optional() }),
      execute: async ({ arg1, optArg2 }) => ({ arg1, optArg2 }),
    });

    const originalArgs = '{"arg1": "hello", "optArg2": "<|safe|>"}';
    const toolCall = FunctionCall.create({
      callId: 'call-valid-1',
      name: 'echo',
      args: originalArgs,
    });

    const result = await executeToolCall(toolCall, new ToolContext([echo]));

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toEqual({ arg1: 'hello', optArg2: '<|safe|>' });
    expect(JSON.parse(toolCall.args)).toEqual({ arg1: 'hello', optArg2: '<|safe|>' });
  });

  describe('parseToolArguments', () => {
    it.each([
      ['a default that fails validation', z4.object({ v: z4.email().default('') }), { v: '' }],
      [
        'a default on a pipe',
        z4.object({ v: z4.string().pipe(z4.coerce.number()).default(5) }),
        { v: 5 },
      ],
      [
        'a default in a union',
        z4.object({ v: z4.union([z4.string().default('x'), z4.array(z4.string())]) }),
        { v: 'x' },
      ],
      ['a zod v3 default', z.object({ v: z.string().min(3).default('abc') }), { v: 'abc' }],
    ])('should treat null as omitted for %s', async (_, parameters, data) => {
      expect(await parseToolArguments(parameters, { v: null })).toMatchObject({
        success: true,
        data,
      });
    });

    describe.each([
      ['v3', z],
      ['v4', z4 as unknown as typeof z],
    ])('with zod %s', (_, zod) => {
      const target = zod.object({
        target: zod.union([
          zod.object({ name: zod.string().default('auto'), area: zod.string() }),
          zod.object({ name: zod.null(), area: zod.string().min(3) }),
        ]),
      });

      it.each([
        ['keep null for a variant that accepts it', 'USA', null],
        ['use the default when that variant fails validation', 'US', 'auto'],
      ])('should %s', async (_, area, name) => {
        expect(await parseToolArguments(target, { target: { name: null, area } })).toEqual({
          success: true,
          data: { target: { name, area } },
        });
      });

      it.each([
        ['coerces another field', zod.object({ name: zod.null(), area: zod.coerce.number() }), 12],
        ['strips an unknown key', zod.object({ name: zod.null() }), undefined],
        [
          'also has a default',
          zod.object({
            name: zod.string().nullable(),
            area: zod.coerce.number(),
            size: zod.string().default('M'),
          }),
          12,
          'M',
        ],
      ])('should keep null for a variant that %s', async (_, variant, area, size) => {
        const parameters = zod.object({
          unit: zod.string().default('C'),
          target: zod.union([
            zod.object({ name: zod.string().default('auto'), area: zod.string().min(3) }),
            variant,
          ]),
        });

        expect(
          await parseToolArguments(parameters, {
            unit: null,
            target: { name: null, area: '12', ...(size && { size: null }) },
          }),
        ).toEqual({ success: true, data: { unit: 'C', target: { name: null, area, size } } });
      });

      it('should keep null for a variant that accepts it inside an array', async () => {
        const parameters = zod.object({
          notes: zod.union([
            zod.array(zod.object({ text: zod.string().default('auto') })),
            zod.array(zod.object({ text: zod.string().nullable() })),
          ]),
        });

        expect(await parseToolArguments(parameters, { notes: [{ text: null }] })).toEqual({
          success: true,
          data: { notes: [{ text: null }] },
        });
      });

      it('should validate invalid arguments once', async () => {
        const check = vi.fn(async () => false);
        const parameters = zod.object({
          pin: zod.string().refine(check),
          unit: zod.string().default('C'),
        });

        expect(await parseToolArguments(parameters, { pin: '0000' })).toMatchObject({
          success: false,
        });
        expect(check).toHaveBeenCalledTimes(1);
      });

      it('should try the arguments as they are when the default reading throws', async () => {
        const parameters = zod.object({
          name: zod.preprocess(
            (value) => (value === null ? 'auto' : (value as string).trim()),
            zod.string().default('none'),
          ),
        });

        expect(await parseToolArguments(parameters, { name: null })).toEqual({
          success: true,
          data: { name: 'auto' },
        });
      });

      it('should not coerce null when the default is rejected', async () => {
        const parameters = zod
          .object({ offset: zod.coerce.number().default(5), limit: zod.number() })
          .refine(({ offset, limit }) => offset <= limit);

        expect(await parseToolArguments(parameters, { offset: null, limit: 3 })).toMatchObject({
          success: false,
        });
      });

      it.each([
        ['has no such field', zod.object({ cursor: zod.string() })],
        ['needs another field', zod.object({ offset: zod.null(), cursor: zod.string() })],
        ['rejects another field', zod.object({ offset: zod.null(), limit: zod.string() })],
        [
          'rejects another field and has a default',
          zod.object({
            offset: zod.null(),
            limit: zod.string(),
            sort: zod.string().default('asc'),
          }),
        ],
      ])('should not coerce null when another variant %s', async (_, variant) => {
        const page = zod
          .object({ offset: zod.coerce.number().default(5), limit: zod.number() })
          .refine(({ offset, limit }) => offset <= limit);
        const parameters = zod.object({ page: zod.union([page, variant]) });

        expect(
          await parseToolArguments(parameters, { page: { offset: null, limit: 3 } }),
        ).toMatchObject({ success: false });
        expect(
          await parseToolArguments(parameters, { page: { offset: null, limit: 3, sort: null } }),
        ).toMatchObject({ success: false });
      });

      it('should use the default instead of a coerced null', async () => {
        const parameters = zod.object({
          page: zod.union([
            zod.object({ offset: zod.coerce.number().default(5), limit: zod.number() }),
            zod.object({ offset: zod.null(), limit: zod.number() }),
          ]),
        });

        expect(await parseToolArguments(parameters, { page: { offset: null, limit: 9 } })).toEqual({
          success: true,
          data: { page: { offset: 5, limit: 9 } },
        });
      });

      it('should not preprocess a default', async () => {
        const parameters = zod.object({
          timeout: zod.preprocess(
            (value) => (typeof value === 'number' ? value * 60 : value),
            zod.number().default(300),
          ),
        });

        expect(await parseToolArguments(parameters, { timeout: null })).toEqual({
          success: true,
          data: { timeout: 300 },
        });
      });
    });

    it('should accept recursive schemas', async () => {
      const node = z4.object({
        name: z4.string().default('none'),
        get children() {
          return z4.array(node);
        },
      });

      expect(
        await parseToolArguments(node, { name: 'a', children: [{ name: null, children: [] }] }),
      ).toMatchObject({
        success: true,
        data: { name: 'a', children: [{ name: 'none', children: [] }] },
      });
    });

    it('should validate schemas that have no JSON Schema', async () => {
      const parameters = z4.object({ date: z4.coerce.date() });

      expect(await parseToolArguments(parameters, { date: '2024-01-01' })).toMatchObject({
        success: true,
        data: { date: new Date('2024-01-01') },
      });
    });
  });

  it('should use defaults for null non-nullable arguments', async () => {
    const count = tool({
      name: 'count',
      description: 'count',
      parameters: z.object({ arg1: z.string(), count: z.number().default(5) }),
      execute: async ({ count }) => count,
    });

    const result = await executeToolCall(
      FunctionCall.create({
        callId: 'call-default-1',
        name: 'count',
        args: '{"arg1":"test","count":null}',
      }),
      new ToolContext([count]),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toBe(5);
  });

  it('should use defaults for nested null sentinels across schema shapes', async () => {
    const setPrefs = tool({
      name: 'setPrefs',
      description: 'set preferences',
      parameters: z.object({
        prefs: z.object({ color: z.string().default('red'), note: z.string().nullable() }),
        children: z.record(z.string(), z.object({ x: z.number().default(1) })),
        pair: z.tuple([z.string(), z.object({ x: z.number().default(1) })]),
      }),
      execute: async ({ prefs, children, pair }) => ({ prefs, children, pair }),
    });

    const result = await executeToolCall(
      FunctionCall.create({
        callId: 'call-default-2',
        name: 'setPrefs',
        args: JSON.stringify({
          prefs: { color: null, note: null },
          children: { k: { x: null } },
          pair: ['k', { x: null }],
        }),
      }),
      new ToolContext([setPrefs]),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toEqual({
      prefs: { color: 'red', note: null },
      children: { k: { x: 1 } },
      pair: ['k', { x: 1 }],
    });
  });

  it('should reject null for required arguments without defaults', async () => {
    const required = tool({
      name: 'required',
      description: 'required',
      parameters: z.object({ arg1: z.string() }),
      execute: async ({ arg1 }) => arg1,
    });

    const result = await executeToolCall(
      FunctionCall.create({
        callId: 'call-required-1',
        name: 'required',
        args: '{"arg1":null}',
      }),
      new ToolContext([required]),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/Arguments parsing failed/);
  });

  it('should preserve a genuine null for a nullable defaulted argument', async () => {
    const maybe = tool({
      name: 'maybe',
      description: 'maybe',
      parameters: z.object({ n: z.number().nullable().default(3) }),
      execute: async ({ n }) => n,
    });

    const result = await executeToolCall(
      FunctionCall.create({
        callId: 'call-nullable-1',
        name: 'maybe',
        args: '{"n":null}',
      }),
      new ToolContext([maybe]),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toBe(null);
  });

  it('should accept an argument named "default"', async () => {
    const configure = tool({
      name: 'configure',
      description: 'configure',
      parameters: z.object({ default: z.string(), retries: z.number().default(2) }),
      execute: async (args) => args,
    });

    const result = await executeToolCall(
      FunctionCall.create({
        callId: 'call-default-name-1',
        name: 'configure',
        args: '{"default":"eco","retries":null}',
      }),
      new ToolContext([configure]),
    );

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toEqual({ default: 'eco', retries: 2 });
  });

  describe.each([true, false])('with a ToolResult (replyRequired: %s)', (replyRequired) => {
    it.each([
      { output: 'ok', expected: '"ok"' },
      { output: { sent: '1' }, expected: '{"sent":"1"}' },
      { output: undefined, expected: '' },
    ])('keeps the output $expected and replyRequired', async ({ output, expected }) => {
      const sendDtmf = tool({
        name: 'send_dtmf',
        description: 'Send DTMF events.',
        execute: async () => new ToolResult(output, { replyRequired }),
      });

      const result = await executeToolCall(
        FunctionCall.create({ callId: 'dtmf-1', name: 'send_dtmf', args: '{}' }),
        new ToolContext([sendDtmf]),
      );

      expect(result).toMatchObject({
        callId: 'dtmf-1',
        output: expected,
        isError: false,
        replyRequired,
      });
    });
  });
});

describe('computeChatCtxDiff', () => {
  it.each(Array.from({ length: 300 }, (_, seed) => seed))(
    'returns a longest common subsequence for seed %i',
    (seed) => {
      const random = seededRandom(seed);
      const pool = Array.from({ length: Math.floor(random() * 41) }, (_, i) => `id_${i}`);
      const oldIds = sample(pool, Math.floor(random() * (pool.length + 1)), random);
      const newIds = sample(pool, Math.floor(random() * (pool.length + 1)), random);
      if (seed % 3 === 0 && oldIds.length > 0) {
        for (let i = 0; i < 3; i++) {
          newIds.push(oldIds[Math.floor(random() * oldIds.length)]!);
        }
      }

      const lcsIds = _computeLCS(oldIds, newIds);

      expect(lcsIds).toHaveLength(dpLCSLength(oldIds, newIds));
      expect(isSubsequence(lcsIds, oldIds)).toBe(true);
      expect(isSubsequence(lcsIds, newIds)).toBe(true);
    },
  );

  it('diffs a long context without building an n-by-m table', () => {
    const n = 2_000;
    const oldCtx = new ChatContext();
    for (let i = 0; i < n; i++) {
      oldCtx.addMessage({ role: 'user', content: `message ${i}`, id: `item_${i}` });
    }
    const newCtx = oldCtx.copy();
    newCtx.addMessage({ role: 'system', content: 'appended', id: 'appended' });

    const heapBefore = process.memoryUsage().heapUsed;
    const diff = computeChatCtxDiff(oldCtx, newCtx);
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;

    expect(diff.toCreate).toEqual([[`item_${n - 1}`, 'appended']]);
    expect(diff.toRemove).toEqual([]);
    expect(diff.toUpdate).toEqual([]);
    // A 2000 x 2001 number table requires tens of megabytes in V8.
    expect(heapGrowth).toBeLessThan(10_000_000);
  });

  it('should return empty operations for identical contexts', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');

    const oldCtx = createChatContext([msg1, msg2]);
    const newCtx = createChatContext([msg1, msg2]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([]);
    expect(result.toUpdate).toEqual([]);
  });

  it('should update same-id messages when raw text content changes', () => {
    const oldMsg = createChatMessage(
      '1',
      '<expr type="expression" label="happy"/>Hello',
      'assistant',
    );
    const newMsg = createChatMessage(
      '1',
      '<expr type="expression" label="sad"/>Hello',
      'assistant',
    );

    const result = computeChatCtxDiff(createChatContext([oldMsg]), createChatContext([newMsg]));

    expect(oldMsg.textContent).toBe(newMsg.textContent);
    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([]);
    expect(result.toUpdate).toEqual([[null, '1']]);
  });

  it('should include previous item id for same-id message updates', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const oldMsg2 = createChatMessage('2', 'Hi there', 'assistant');
    const newMsg2 = createChatMessage('2', 'Hi again', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    const result = computeChatCtxDiff(
      createChatContext([msg1, oldMsg2, msg3]),
      createChatContext([msg1, newMsg2, msg3]),
    );

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([]);
    expect(result.toUpdate).toEqual([['1', '2']]);
  });

  it('should handle empty old context', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');

    const oldCtx = createChatContext([]);
    const newCtx = createChatContext([msg1, msg2]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([
      [null, '1'], // first item goes to root
      ['1', '2'],
    ]);
  });

  it('should handle empty new context', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');

    const oldCtx = createChatContext([msg1, msg2]);
    const newCtx = createChatContext([]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['1', '2']);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle adding items to the end', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    const oldCtx = createChatContext([msg1, msg2]);
    const newCtx = createChatContext([msg1, msg2, msg3]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([['2', '3']]);
  });

  it('should handle removing items from the end', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    const oldCtx = createChatContext([msg1, msg2, msg3]);
    const newCtx = createChatContext([msg1, msg2]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['3']);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle adding items to the beginning', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    const oldCtx = createChatContext([msg2, msg3]);
    const newCtx = createChatContext([msg1, msg2, msg3]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([[null, '1']]);
  });

  it('should handle removing items from the beginning', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    const oldCtx = createChatContext([msg1, msg2, msg3]);
    const newCtx = createChatContext([msg2, msg3]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['1']);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle adding items in the middle', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');
    const msg4 = createChatMessage('4', 'Fine thanks', 'assistant');

    const oldCtx = createChatContext([msg1, msg3, msg4]);
    const newCtx = createChatContext([msg1, msg2, msg3, msg4]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([['1', '2']]);
  });

  it('should handle removing items from the middle', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');
    const msg4 = createChatMessage('4', 'Fine thanks', 'assistant');

    const oldCtx = createChatContext([msg1, msg2, msg3, msg4]);
    const newCtx = createChatContext([msg1, msg3, msg4]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['2']);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle complex mixed operations', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');
    const msg4 = createChatMessage('4', 'Fine thanks', 'assistant');
    const msg5 = createChatMessage('5', 'Good to hear', 'user');
    const msg6 = createChatMessage('6', 'Anything else?', 'assistant');

    // Old: [1, 2, 3, 4]
    // New: [1, 5, 3, 6]
    // Remove: [2, 4]
    // Create: [5 after 1, 6 after 3]

    const oldCtx = createChatContext([msg1, msg2, msg3, msg4]);
    const newCtx = createChatContext([msg1, msg5, msg3, msg6]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['2', '4']);
    expect(result.toCreate).toEqual([
      ['1', '5'],
      ['3', '6'],
    ]);
  });

  it('should handle reordering items', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');

    // Old: [1, 2, 3]
    // New: [3, 1, 2]
    // This should remove all and recreate in new order

    const oldCtx = createChatContext([msg1, msg2, msg3]);
    const newCtx = createChatContext([msg3, msg1, msg2]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    // Since order changed completely, should have some operations
    expect(result.toRemove.length + result.toCreate.length).toBeGreaterThan(0);
  });

  it('should handle identical single item contexts', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');

    const oldCtx = createChatContext([msg1]);
    const newCtx = createChatContext([msg1]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle longest common subsequence correctly', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');
    const msg4 = createChatMessage('4', 'Fine thanks', 'assistant');
    const msg5 = createChatMessage('5', 'Good to hear', 'user');

    // Old: [1, 2, 3, 4, 5]
    // New: [1, 3, 5]
    // LCS should be [1, 3, 5], remove [2, 4]

    const oldCtx = createChatContext([msg1, msg2, msg3, msg4, msg5]);
    const newCtx = createChatContext([msg1, msg3, msg5]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual(['2', '4']);
    expect(result.toCreate).toEqual([]);
  });

  it('should handle interleaved additions and common subsequence', () => {
    const msg1 = createChatMessage('1', 'Hello', 'user');
    const msg2 = createChatMessage('2', 'Hi there', 'assistant');
    const msg3 = createChatMessage('3', 'How are you?', 'user');
    const msg4 = createChatMessage('4', 'Fine thanks', 'assistant');
    const msg5 = createChatMessage('5', 'Good to hear', 'user');
    const msg6 = createChatMessage('6', 'Anything else?', 'assistant');

    // Old: [1, 3, 5]
    // New: [1, 2, 3, 4, 5, 6]
    // LCS: [1, 3, 5], add [2 after 1, 4 after 3, 6 after 5]

    const oldCtx = createChatContext([msg1, msg3, msg5]);
    const newCtx = createChatContext([msg1, msg2, msg3, msg4, msg5, msg6]);

    const result = computeChatCtxDiff(oldCtx, newCtx);

    expect(result.toRemove).toEqual([]);
    expect(result.toCreate).toEqual([
      ['1', '2'],
      ['3', '4'],
      ['5', '6'],
    ]);
  });
});

describe('formatChatHistory', () => {
  it('should format mixed chat history items for logging', () => {
    const ctx = new ChatContext([
      ChatMessage.create({
        id: 'msg_system',
        role: 'system',
        content: 'You are helpful.',
        createdAt: 1,
      }),
      ChatMessage.create({
        id: 'msg_user',
        role: 'user',
        content: [
          'Show me my order',
          createImageContent('https://example.com/receipt.png'),
          { type: 'audio_content', frame: [], transcript: 'order 123' },
        ],
        createdAt: 2,
      }),
      FunctionCall.create({
        id: 'fn_call',
        callId: 'call_1',
        name: 'lookup_order',
        args: '{"orderId":"123"}',
        createdAt: 3,
      }),
      FunctionCallOutput.create({
        id: 'fn_output',
        callId: 'call_1',
        name: 'lookup_order',
        output: '{"status":"shipped","ok":true}',
        isError: false,
        createdAt: 4,
      }),
      AgentHandoffItem.create({
        id: 'handoff',
        oldAgentId: 'support',
        newAgentId: 'returns',
        createdAt: 5,
      }),
    ]);

    expect(formatChatHistory(ctx)).toBe(
      [
        'Chat history (5 items)',
        '',
        '[0] message system',
        '  You are helpful.',
        '',
        '[1] message user',
        '  Show me my order',
        '  [image url=https://example.com/receipt.png]',
        '  [audio transcript="order 123"]',
        '',
        '[2] function_call lookup_order call_id=call_1',
        '  {',
        '    "orderId": "123"',
        '  }',
        '',
        '[3] function_call_output lookup_order call_id=call_1',
        '  {',
        '    "status": "shipped",',
        '    "ok": true',
        '  }',
        '',
        '[4] agent_handoff',
        '  support -> returns',
      ].join('\n'),
    );
  });

  it('should optionally include ids and timestamps', () => {
    const ctx = new ChatContext([
      FunctionCallOutput.create({
        id: 'fn_output',
        callId: 'call_1',
        name: 'lookup_order',
        output: 'plain text error',
        isError: true,
        createdAt: 123.456,
      }),
    ]);

    expect(formatChatHistory(ctx, { includeIds: true, includeTimestamps: true })).toBe(
      [
        'Chat history (1 items)',
        '',
        '[0] function_call_output lookup_order call_id=call_1 error=true id=fn_output created_at=123.456',
        '  plain text error',
      ].join('\n'),
    );
  });
});

describe('validateChatContextStructure', () => {
  it('returns valid=true for well-formed chat context', () => {
    const ctx = new ChatContext([
      ChatMessage.create({
        id: 'msg_user',
        role: 'user',
        content: ['hello'],
        createdAt: 1,
      }),
      FunctionCall.create({
        id: 'fn_call',
        callId: 'call_1',
        name: 'lookup_order',
        args: '{"orderId":"123"}',
        createdAt: 2,
      }),
      FunctionCallOutput.create({
        id: 'fn_output',
        callId: 'call_1',
        name: 'lookup_order',
        output: '{"ok":true}',
        isError: false,
        createdAt: 3,
      }),
    ]);

    const result = validateChatContextStructure(ctx);
    expect(result.valid).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.warnings).toBe(0);
    expect(result.issues).toEqual([]);
  });

  it('detects duplicate ids and timestamp ordering issues', () => {
    const m1 = ChatMessage.create({
      id: 'dup_id',
      role: 'user',
      content: ['hello'],
      createdAt: 10,
    });
    const m2 = ChatMessage.create({
      id: 'dup_id',
      role: 'assistant',
      content: ['world'],
      createdAt: 5,
    });
    const ctx = new ChatContext([m1, m2]);

    const result = validateChatContextStructure(ctx);
    expect(result.valid).toBe(false);
    expect(result.errors).toBeGreaterThanOrEqual(2);
    expect(result.issues.some((i) => i.code === 'duplicate_id')).toBe(true);
    expect(result.issues.some((i) => i.code === 'timestamp_order')).toBe(true);
  });

  it('detects malformed terms and orphan function outputs', () => {
    const msg = ChatMessage.create({
      id: 'msg_1',
      role: 'user',
      content: ['   '],
      createdAt: 1,
    });
    const output = FunctionCallOutput.create({
      id: 'fn_out_1',
      callId: 'call_missing',
      name: 'lookup_order',
      output: 'ok',
      isError: false,
      createdAt: 2,
    });
    const ctx = new ChatContext([msg, output]);

    const result = validateChatContextStructure(ctx);
    expect(result.valid).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.warnings).toBeGreaterThanOrEqual(2);
    expect(result.issues.some((i) => i.code === 'empty_text_term')).toBe(true);
    expect(result.issues.some((i) => i.code === 'orphan_function_call_output')).toBe(true);
  });
});

describe('serializeImage', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(log(), 'warn').mockImplementation(() => {});
    vi.clearAllMocks();
  });

  describe('Data URL handling', () => {
    it('should serialize a valid JPEG data URL', async () => {
      const originalBase64 = '/9j/4AAQSkZJRg==';
      const imageContent = createImageContent(`data:image/jpeg;base64,${originalBase64}`, 'high');

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        base64Data: originalBase64,
        mimeType: 'image/jpeg',
        inferenceDetail: 'high',
      });

      expect(result.base64Data).toBe(originalBase64);
    });

    it('should serialize a valid PNG data URL', async () => {
      const imageContent = createImageContent(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        'low',
      );

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        mimeType: 'image/png',
        inferenceDetail: 'low',
      });
    });

    it('should serialize a valid WebP data URL', async () => {
      const imageContent = createImageContent(
        'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAA',
        'auto',
      );

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        base64Data: 'UklGRiQAAABXRUJQVlA4IBgAAAA',
        mimeType: 'image/webp',
        inferenceDetail: 'auto',
      });
    });

    it('should serialize a valid GIF data URL', async () => {
      const imageContent = createImageContent(
        'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==',
        'auto',
      );

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        base64Data: 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==',
        mimeType: 'image/gif',
        inferenceDetail: 'auto',
      });
    });

    it('should warn and use provided mimeType when it differs from data URL mime type', async () => {
      const imageContent = createImageContent('data:image/jpeg;base64,/9j/4AAQSkZJRg==', 'auto', {
        mimeType: 'image/png',
      });

      const result = await serializeImage(imageContent);

      expect(warnSpy).toHaveBeenCalledWith(
        { expectedMimeType: 'image/png', 'lk.pii.actual_mime_type': 'image/jpeg' },
        'image data URL MIME type differs from mimeType; using mimeType',
      );
      expect(result).toEqual({
        base64Data: '/9j/4AAQSkZJRg==',
        mimeType: 'image/png',
        inferenceDetail: 'auto',
      });
    });

    it('should throw error for invalid data URL format', async () => {
      const imageContent = createImageContent('data:;base64,/9j/4AAQSkZJRg==', 'auto');

      await expect(serializeImage(imageContent)).rejects.toThrow('Invalid data URL format');
    });

    it('should throw error for unsupported mime type', async () => {
      const imageContent = createImageContent(
        'data:image/bmp;base64,Qk06AAAAAAAAADYAAAAoAAAA',
        'auto',
      );

      await expect(serializeImage(imageContent)).rejects.toThrow(
        'Unsupported mimeType image/bmp. Must be jpeg, png, webp, or gif',
      );
    });
  });

  describe('External URL handling', () => {
    it('should serialize an external URL without mimeType', async () => {
      const imageContent = createImageContent('https://example.com/image.jpg', 'high');

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        mimeType: undefined,
        inferenceDetail: 'high',
        externalUrl: 'https://example.com/image.jpg',
      });
    });

    it('should serialize an external URL with mimeType', async () => {
      const imageContent = createImageContent('https://example.com/image.jpg', 'low', {
        mimeType: 'image/jpeg',
      });

      const result = await serializeImage(imageContent);

      expect(result).toEqual({
        mimeType: 'image/jpeg',
        inferenceDetail: 'low',
        externalUrl: 'https://example.com/image.jpg',
      });
    });
  });

  describe('VideoFrame handling', () => {
    it('should serialize a VideoFrame without resize parameters', async () => {
      const width = 4;
      const height = 4;
      const videoFrame = createSolidColorFrame(width, height, { r: 255, g: 0, b: 0, a: 255 });
      const imageContent = createImageContent(videoFrame, 'auto');

      const result = await serializeImage(imageContent);

      expect(result).toMatchObject({
        mimeType: 'image/png',
        inferenceDetail: 'auto',
      });
      expect(result.base64Data).toBeDefined();
      expect(result.base64Data).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(result.externalUrl).toBeUndefined();

      const { imageBuffer, decodedImage } = await decodeImageToRaw(result.base64Data!);

      verifyPngHeader(imageBuffer);

      expect(decodedImage.info.width).toBe(width);
      expect(decodedImage.info.height).toBe(height);
      expect(decodedImage.info.channels).toBe(4);

      const decodedData = decodedImage.data;
      for (let i = 0; i < decodedData.length; i += 4) {
        expectPixel(decodedData, i, { r: 255, g: 0, b: 0, a: 255 });
      }
    });

    it('should serialize a VideoFrame with a gradient pattern', async () => {
      const width = 8;
      const height = 8;
      const videoFrame = createGradientFrame(width, height);
      const imageContent = createImageContent(videoFrame, 'high');

      const result = await serializeImage(imageContent);

      expect(result).toMatchObject({
        mimeType: 'image/png',
        inferenceDetail: 'high',
      });

      const { decodedImage } = await decodeImageToRaw(result.base64Data!);

      expect(decodedImage.info.width).toBe(width);
      expect(decodedImage.info.height).toBe(height);

      const decodedData = decodedImage.data;

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          const expectedR = Math.floor((x / (width - 1)) * 255);
          const expectedG = Math.floor((y / (height - 1)) * 255);

          expectPixel(decodedData, idx, { r: expectedR, g: expectedG, b: 128, a: 255 });
        }
      }
    });

    it('should preserve exact pixel data through serialization', async () => {
      const width = 2;
      const height = 2;

      const patterns = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 255, 255],
      ];

      const videoFrame = createPatternFrame(width, height, patterns);
      const imageContent = createImageContent(videoFrame, 'low');

      const result = await serializeImage(imageContent);

      const { decodedImage } = await decodeImageToRaw(result.base64Data!);
      const decoded = decodedImage.data;

      expectPixel(decoded, 0, { r: 255, g: 0, b: 0, a: 255 });
      expectPixel(decoded, 4, { r: 0, g: 255, b: 0, a: 255 });
      expectPixel(decoded, width * 4, { r: 0, g: 0, b: 255, a: 255 });
      expectPixel(decoded, (width + 1) * 4, { r: 255, g: 255, b: 255, a: 255 });
    });

    it('should handle resize parameters correctly', async () => {
      const width = 2;
      const height = 2;
      const videoFrame = createSolidColorFrame(width, height, { r: 100, g: 100, b: 100, a: 255 });

      const imageContent = createImageContent(videoFrame, 'auto', {
        inferenceWidth: 4,
        inferenceHeight: 4,
      });

      const result = await serializeImage(imageContent);

      const { decodedImage } = await decodeImageToRaw(result.base64Data!);

      expect(decodedImage.info.width).toBe(4);
      expect(decodedImage.info.height).toBe(4);

      const decodedData = decodedImage.data;
      for (let i = 0; i < decodedData.length; i += 4) {
        expect(decodedData[i]).toBeCloseTo(100, -1);
        expect(decodedData[i + 1]).toBeCloseTo(100, -1);
        expect(decodedData[i + 2]).toBeCloseTo(100, -1);
        expect(decodedData[i + 3]).toBe(255);
      }
    });

    it('should handle RGB24 VideoBufferType correctly', async () => {
      const width = 2;
      const height = 2;
      const channels = 3;
      const frameData = new Uint8Array(width * height * channels);

      for (let i = 0; i < frameData.length; i += channels) {
        frameData[i] = 255;
        frameData[i + 1] = 128;
        frameData[i + 2] = 64;
      }

      const videoFrame = new VideoFrame(frameData, width, height, VideoBufferType.RGB24);
      const imageContent = createImageContent(videoFrame, 'auto');

      const result = await serializeImage(imageContent);

      expect(result.mimeType).toBe('image/png');

      const { decodedImage } = await decodeImageToRaw(result.base64Data!);

      expect(decodedImage.info.channels).toBeGreaterThanOrEqual(3);

      const decodedData = decodedImage.data;
      const decodedChannels = decodedImage.info.channels;

      for (let i = 0; i < decodedData.length; i += decodedChannels) {
        expect(decodedData[i]).toBe(255);
        expect(decodedData[i + 1]).toBe(128);
        expect(decodedData[i + 2]).toBe(64);
        if (decodedChannels === 4) {
          expect(decodedData[i + 3]).toBe(255);
        }
      }
    });

    it('should handle different RGBA-like formats correctly', async () => {
      const width = 1;
      const height = 1;
      const testFormats = [
        VideoBufferType.RGBA,
        VideoBufferType.BGRA,
        VideoBufferType.ARGB,
        VideoBufferType.ABGR,
      ];

      for (const format of testFormats) {
        const frameData = new Uint8Array([100, 150, 200, 250]);
        const videoFrame = new VideoFrame(frameData, width, height, format);
        const imageContent = createImageContent(videoFrame, 'auto');

        const result = await serializeImage(imageContent);

        expect(result.mimeType).toBe('image/png');
        expect(result.base64Data).toBeDefined();
      }
    });
  });

  describe('Error handling', () => {
    it('should throw error for unsupported image type', async () => {
      const imageContent = createImageContent(123 as any, 'auto'); // eslint-disable-line @typescript-eslint/no-explicit-any

      await expect(serializeImage(imageContent)).rejects.toThrow('Unsupported image type');
    });
  });
});
