// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import type { JSONSchema7 } from 'json-schema';
import { jsonrepair } from 'jsonrepair';
import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';
import { log, tryLog } from '../log_core.js';
import type { UnknownUserData } from '../voice/run_context.js';
import type { ChatContext } from './chat_context.js';
import {
  type ChatContent,
  type ChatItem,
  type FunctionCall,
  FunctionCallOutput,
  type ImageContent,
} from './chat_context.js';
import {
  type ToolContext,
  type ToolInputSchema,
  type ToolOptions,
  isToolResult,
  sortedToolNames,
} from './tool_context.js';
import {
  type ZodParseResult,
  type ZodSchema,
  isZodSchema,
  jsonSchemaAllowsNull,
  parseZodSchema,
  zodSchemaToJsonSchema,
} from './zod-utils.js';

export const THINK_TAG_START = '<think>';
export const THINK_TAG_END = '</think>';

export class ThinkingTokenFilter {
  startTag: string;
  endTag: string;
  buffer = '';
  endMarker?: string;

  constructor(startTag: string = THINK_TAG_START, endTag: string = THINK_TAG_END) {
    this.startTag = startTag;
    this.endTag = endTag;
  }
}

function partialMarkerLength(content: string, markers: string[]): number {
  let longest = 0;

  for (const marker of markers) {
    for (let length = 1; length <= Math.min(content.length, marker.length - 1); length += 1) {
      if (content.endsWith(marker.slice(0, length))) {
        longest = Math.max(longest, length);
      }
    }
  }

  return longest;
}

function flattenDeltaContent(content: string | unknown[] | null | undefined) {
  if (content === null || content === undefined || typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }

      const text =
        typeof part === 'object' && part !== null && 'text' in part ? part.text : undefined;
      if (typeof text === 'string') {
        parts.push(text);
      }
    }

    // No text part carries no content, unlike a part containing an empty string.
    return parts.length > 0 ? parts.join('') : undefined;
  }

  log().warn(
    { contentType: typeof content },
    'unexpected streaming delta content type; dropping the chunk',
  );
  return undefined;
}

export function stripThinkingTokens(
  content: string | unknown[] | null | undefined,
  state: ThinkingTokenFilter,
  { final = false }: { final?: boolean } = {},
): string | undefined {
  content = flattenDeltaContent(content);
  if (content !== null && content !== undefined) {
    state.buffer += content;
  }

  const visible: string[] = [];
  while (state.buffer) {
    if (state.endMarker !== undefined) {
      const idx = state.buffer.indexOf(state.endMarker);
      if (idx < 0) {
        const keep = partialMarkerLength(state.buffer, [state.endMarker]);
        state.buffer = keep ? state.buffer.slice(-keep) : '';
        break;
      }

      state.buffer = state.buffer.slice(idx + state.endMarker.length);
      state.endMarker = undefined;
      continue;
    }

    const idx = state.buffer.indexOf(state.startTag);
    if (idx >= 0) {
      visible.push(state.buffer.slice(0, idx));
      state.buffer = state.buffer.slice(idx + state.startTag.length);
      state.endMarker = state.endTag;
      continue;
    }

    const keep = partialMarkerLength(state.buffer, [state.startTag]);
    visible.push(keep ? state.buffer.slice(0, -keep) : state.buffer);
    state.buffer = keep ? state.buffer.slice(-keep) : '';
    break;
  }

  if (final) {
    if (state.endMarker === undefined) {
      visible.push(state.buffer);
    }
    state.buffer = '';
    state.endMarker = undefined;
  }

  const result = visible.join('');
  return result || (content === '' ? '' : undefined);
}

export interface SerializedImage {
  inferenceDetail: 'auto' | 'high' | 'low';
  mimeType?: string;
  base64Data?: string;
  externalUrl?: string;
}

function getChannelsFromVideoBufferType(type: VideoBufferType): 3 | 4 {
  switch (type) {
    case VideoBufferType.RGBA:
    case VideoBufferType.ABGR:
    case VideoBufferType.ARGB:
    case VideoBufferType.BGRA:
      return 4;
    case VideoBufferType.RGB24:
      return 3;
    default:
      // YUV formats (I420, I420A, I422, I444, I010, NV12) need conversion
      throw new Error(`Unsupported VideoBufferType: ${type}. Only RGB/RGBA formats are supported.`);
  }
}

function ensureRGBCompatible(frame: VideoFrame): VideoFrame {
  // If the frame is already in an RGB/RGBA-compatible format, return it directly
  if (
    frame.type === VideoBufferType.RGBA ||
    frame.type === VideoBufferType.BGRA ||
    frame.type === VideoBufferType.ARGB ||
    frame.type === VideoBufferType.ABGR ||
    frame.type === VideoBufferType.RGB24
  ) {
    return frame;
  }

  // Otherwise, attempt conversion for other formats (like YUV)
  try {
    return frame.convert(VideoBufferType.RGBA);
  } catch (error) {
    throw new Error(
      `Failed to convert format ${frame.type} to RGB: ${error}. ` +
        `Consider using RGB/RGBA formats or converting on the client side.`,
    );
  }
}

export async function serializeImage(image: ImageContent): Promise<SerializedImage> {
  if (typeof image.image === 'string') {
    if (image.image.startsWith('data:')) {
      const [header, base64Data] = image.image.split(',', 2) as [string, string];
      const headerParts = header.split(';');
      const mimeParts = headerParts[0]?.split(':');
      const headerMime = mimeParts?.[1];

      if (!headerMime) {
        throw new Error('Invalid data URL format');
      }

      let mimeType: string;
      if (image.mimeType && image.mimeType !== headerMime) {
        tryLog()?.warn(
          { expectedMimeType: image.mimeType, 'lk.pii.actual_mime_type': headerMime },
          'image data URL MIME type differs from mimeType; using mimeType',
        );
        mimeType = image.mimeType;
      } else {
        mimeType = headerMime;
      }

      const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
      if (!supportedTypes.has(mimeType)) {
        throw new Error(`Unsupported mimeType ${mimeType}. Must be jpeg, png, webp, or gif`);
      }

      return {
        base64Data,
        mimeType: mimeType,
        inferenceDetail: image.inferenceDetail,
      };
    }

    // External URL
    return {
      mimeType: image.mimeType,
      inferenceDetail: image.inferenceDetail,
      externalUrl: image.image,
    };
  } else if (image.image instanceof VideoFrame) {
    const frame = ensureRGBCompatible(image.image);
    const channels = getChannelsFromVideoBufferType(frame.type);

    // Sharp needs to know the format of raw pixel data
    let encoded = sharp(frame.data, {
      raw: {
        width: frame.width,
        height: frame.height,
        channels,
      },
    });

    if (image.inferenceWidth && image.inferenceHeight) {
      encoded = encoded.resize(image.inferenceWidth, image.inferenceHeight);
    }

    const base64Data = await encoded
      .png()
      .toBuffer()
      .then((buffer) => buffer.toString('base64'));

    return {
      base64Data,
      mimeType: 'image/png',
      inferenceDetail: image.inferenceDetail,
    };
  } else {
    throw new Error('Unsupported image type');
  }
}

/** Raw OpenAI-adherent function parameters. */
export type OpenAIFunctionParameters = {
  type: 'object';
  properties: { [id: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  required: string[];
  additionalProperties?: boolean;
};

// TODO(brian): remove this helper once we have the real RunContext user data
export const createToolOptions = <UserData extends UnknownUserData>(
  toolCallId: string,
  userData: UserData = {} as UserData,
): ToolOptions<UserData> => {
  return {
    ctx: { userData },
    toolCallId,
    abortSignal: new AbortController().signal,
  } as unknown as ToolOptions<UserData>;
};

/** @internal */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const oaiParams = (schema: any, isOpenai: boolean = true): OpenAIFunctionParameters => {
  // Adapted from https://github.com/vercel/ai/blob/56eb0ee9/packages/provider-utils/src/zod-schema.ts
  const jsonSchema = zodSchemaToJsonSchema(schema, isOpenai);
  const { properties, required, additionalProperties } = jsonSchema as OpenAIFunctionParameters;

  return {
    type: 'object',
    properties,
    required,
    additionalProperties,
  };
};

const templateTokenPatterns = [
  /<\|[^<>|]{0,40}\|>/g,
  /<\|[^<>a-zA-Z0-9_]{0,10}/g,
  /[^<>a-zA-Z0-9_]{0,10}\|>/g,
  /<(?:start|end)_of_turn>/g,
];

function stripTemplateTokens(value: unknown): unknown {
  if (typeof value === 'string') {
    return templateTokenPatterns.reduce((out, pattern) => out.replace(pattern, ''), value).trim();
  }

  if (Array.isArray(value)) {
    return value.map(stripTemplateTokens).filter((item) => item !== '' && item !== null);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [key, stripTemplateTokens(nestedValue)]),
    );
  }

  return value;
}

export function parseFunctionArguments(
  rawArgs: string | Record<string, unknown>,
): Record<string, unknown> {
  let args: unknown;
  const rawForError = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);

  if (typeof rawArgs === 'string') {
    try {
      args = JSON.parse(rawArgs);
    } catch (strictError) {
      let repaired: unknown;
      try {
        repaired = JSON.parse(jsonrepair(rawArgs));
      } catch {
        throw new Error(
          `could not parse function arguments as JSON: ${strictError}: ${rawForError.slice(0, 200)}`,
        );
      }

      args = stripTemplateTokens(repaired);
    }
  } else {
    args = rawArgs;
  }

  while (typeof args === 'string') {
    const stringArgs = args;
    try {
      args = JSON.parse(stringArgs);
    } catch {
      throw new Error(
        `function arguments decoded to a non-JSON string: ${stringArgs.slice(0, 200)}`,
      );
    }
  }

  if (args === null) {
    return {};
  }
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`expected object from function arguments: ${rawForError.slice(0, 200)}`);
  }

  return args as Record<string, unknown>;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveJsonSchemaRef(root: Record<string, unknown>, ref: string): unknown {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) {
    throw new Error(`Unexpected $ref format ${ref}; does not start with #/`);
  }

  return ref
    .slice(2)
    .split('/')
    .reduce<unknown>((current, part) => {
      if (!isJsonObject(current)) {
        throw new Error(`Encountered non-object while resolving ${ref}`);
      }
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      return current[key];
    }, root);
}

function jsonTypeMatches(value: unknown, typ: string): boolean {
  switch (typ) {
    case 'null':
      return value === null;
    case 'object':
      return isJsonObject(value);
    case 'array':
      return Array.isArray(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'string':
      return typeof value === 'string';
    default:
      return true;
  }
}

function jsonSchemaMatches(
  value: unknown,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  allowNullSentinel: boolean = true,
): boolean {
  const ref = schema.$ref;
  if (typeof ref === 'string') {
    const resolved = resolveJsonSchemaRef(root, ref);
    if (isJsonObject(resolved)) {
      schema = { ...resolved, ...schema };
    }
  }

  if (value === null && 'default' in schema && !jsonSchemaAllowsNull(schema, root)) {
    return allowNullSentinel;
  }

  if ('const' in schema && value !== schema.const) {
    return false;
  }
  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.includes(value)) {
    return false;
  }

  const typ = schema.type;
  if (Array.isArray(typ)) {
    if (!typ.some((item) => typeof item === 'string' && jsonTypeMatches(value, item))) {
      return false;
    }
  } else if (typeof typ === 'string' && !jsonTypeMatches(value, typ)) {
    return false;
  }

  if (isJsonObject(value)) {
    const required = schema.required;
    if (
      Array.isArray(required) &&
      !required.every((key) => typeof key !== 'string' || key in value)
    ) {
      return false;
    }

    const properties = schema.properties;
    if (isJsonObject(properties)) {
      if (
        (schema.additionalProperties === undefined || schema.additionalProperties === false) &&
        Object.keys(value).some((key) => !(key in properties))
      ) {
        return false;
      }

      for (const [key, item] of Object.entries(value)) {
        const propertySchema = properties[key];
        if (
          isJsonObject(propertySchema) &&
          !jsonSchemaMatches(item, propertySchema, root, allowNullSentinel)
        ) {
          return false;
        }
      }
    }
  }

  // Look for null sentinels inside arrays and records as well.
  if (!allowNullSentinel) {
    const matchesAll = (items: unknown[], itemSchema: unknown) =>
      !isJsonObject(itemSchema) ||
      items.every((item) => jsonSchemaMatches(item, itemSchema, root, false));
    if (Array.isArray(value)) {
      const tuple = [schema.prefixItems, schema.items].find(Array.isArray);
      return tuple
        ? value.every((item, index) => matchesAll([item], tuple[index]))
        : matchesAll(value, schema.items);
    }
    if (isJsonObject(value)) {
      const properties = isJsonObject(schema.properties) ? schema.properties : {};
      const extra = Object.keys(value).filter((key) => !(key in properties));
      return matchesAll(
        extra.map((key) => value[key]),
        schema.additionalProperties,
      );
    }
  }

  return true;
}

function injectSchemaDefaults(
  value: unknown,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  keepNull: boolean,
): unknown {
  const ref = schema.$ref;
  if (typeof ref === 'string') {
    const resolved = resolveJsonSchemaRef(root, ref);
    if (isJsonObject(resolved)) {
      schema = { ...resolved, ...schema };
    }
  }

  if (value === null) {
    const variants = [schema.anyOf, schema.oneOf].flatMap((v) => (Array.isArray(v) ? v : []));
    const hasDefault = [schema, ...variants].some((v) => isJsonObject(v) && 'default' in v);
    if (hasDefault && !jsonSchemaAllowsNull(schema, root)) {
      // Zod applies its own default to undefined, at the point where the schema declares it.
      return undefined;
    }
    return null;
  }

  const allOf = schema.allOf;
  if (Array.isArray(allOf)) {
    for (const variant of allOf) {
      if (isJsonObject(variant)) {
        value = injectSchemaDefaults(value, variant, root, keepNull);
      }
    }
  }

  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    const variants = schema[unionKey];
    if (Array.isArray(variants)) {
      const matches = (allowNullSentinel: boolean) =>
        variants.find(
          (v) => isJsonObject(v) && jsonSchemaMatches(value, v, root, allowNullSentinel),
        );
      const variant = (keepNull && matches(false)) || matches(true);
      if (variant) return injectSchemaDefaults(value, variant, root, keepNull);
    }
  }

  if (isJsonObject(value)) {
    const properties = schema.properties;
    const additional = schema.additionalProperties;
    if (isJsonObject(properties) || isJsonObject(additional)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          const prop = isJsonObject(properties) ? properties[key] : undefined;
          if (isJsonObject(prop)) {
            return [key, injectSchemaDefaults(item, prop, root, keepNull)];
          }
          if (isJsonObject(additional)) {
            return [key, injectSchemaDefaults(item, additional, root, keepNull)];
          }
          return [key, item];
        }),
      );
    }
  }

  if (Array.isArray(value)) {
    const prefixItems = schema.prefixItems;
    const items = schema.items;
    if (Array.isArray(prefixItems) || Array.isArray(items) || isJsonObject(items)) {
      return value.map((item, index) => {
        const prefixItem = Array.isArray(prefixItems) ? prefixItems[index] : undefined;
        if (isJsonObject(prefixItem)) {
          return injectSchemaDefaults(item, prefixItem, root, keepNull);
        }
        const tupleItem = Array.isArray(items) ? items[index] : undefined;
        if (isJsonObject(tupleItem)) {
          return injectSchemaDefaults(item, tupleItem, root, keepNull);
        }
        if (isJsonObject(items)) {
          return injectSchemaDefaults(item, items, root, keepNull);
        }
        return item;
      });
    }
  }

  return value;
}

/** The schema itself and every schema nested in its unions and intersections. */
function expandSchema(schema: unknown, root: Record<string, unknown>): Record<string, unknown>[] {
  if (!isJsonObject(schema)) return [];
  if (typeof schema.$ref === 'string') {
    const { $ref, ...rest } = schema;
    const resolved = resolveJsonSchemaRef(root, $ref as string);
    return expandSchema({ ...(isJsonObject(resolved) ? resolved : {}), ...rest }, root);
  }
  const nested = [schema.anyOf, schema.oneOf, schema.allOf].flatMap((v) =>
    Array.isArray(v) ? v : [],
  );
  return [schema, ...nested.flatMap((v) => expandSchema(v, root))];
}

/**
 * Omit each null that stands for a default, unless a union variant accepts null in that place. Unlike
 * `injectSchemaDefaults`, this does not pick a variant by the types of the other values, which
 * coercion and preprocessing can change. The path of each null that can stand for a default is
 * added to `defaulted`.
 */
function omitDefaultedNulls(
  value: unknown,
  schemas: unknown[],
  root: Record<string, unknown>,
  defaulted: string[][],
  path: string[] = [],
): unknown {
  const variants = schemas.flatMap((schema) => expandSchema(schema, root));

  if (value === null) {
    if (!variants.some((v) => 'default' in v)) return null;
    defaulted.push(path);
    return variants.some((v) => jsonSchemaAllowsNull(v, root)) ? null : undefined;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const itemSchemas = variants.map((v) => {
        const tuple = [v.prefixItems, v.items].find(Array.isArray);
        return tuple ? tuple[index] : v.items;
      });
      return omitDefaultedNulls(item, itemSchemas, root, defaulted, [...path, String(index)]);
    });
  }

  if (isJsonObject(value)) {
    const propertiesOf = (v: Record<string, unknown>) =>
      isJsonObject(v.properties) ? v.properties : {};
    // Skip variants that the value cannot be, because a tag differs or a required field is missing.
    const possible = variants.filter((v) =>
      Object.entries(propertiesOf(v)).every(([key, property]) => {
        if (!isJsonObject(property)) return true;
        if (key in value) return !('const' in property) || property.const === value[key];
        return 'default' in property || !Array.isArray(v.required) || !v.required.includes(key);
      }),
    );
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const itemSchemas = possible.map((v) => propertiesOf(v)[key] ?? v.additionalProperties);
        return [key, omitDefaultedNulls(item, itemSchemas, root, defaulted, [...path, key])];
      }),
    );
  }

  return value;
}

/** Whether `z.coerce` turned the null at this path into a value, instead of a variant accepting it. */
function isCoercedNull(args: unknown, data: unknown, path: string[]): boolean {
  const valueAt = (root: unknown) =>
    path.reduce<unknown>((value, key) => (value as Record<string, unknown> | null)?.[key], root);
  return valueAt(args) === null && [0, false, 'null'].includes(valueAt(data) as string);
}

function containsNull(value: unknown): boolean {
  if (value === null) return true;
  return typeof value === 'object' && Object.values(value as object).some(containsNull);
}

/**
 * Validate LLM-provided arguments against a tool's Zod schema. Strict tool schemas let the LLM send
 * null for a field with a default, so null is treated as an omitted field there.
 *
 * In a union, null can be a value for one variant and an omitted field for another. The JSON Schema
 * match ignores constraints such as `minLength`, so each distinct reading of the whole arguments is
 * tried in turn. The arguments as they are come last, and only if no reading could be validated.
 *
 * @internal
 */
export async function parseToolArguments(
  parameters: ZodSchema,
  args: object,
): Promise<ZodParseResult<object>> {
  if (!containsNull(args)) return parseZodSchema<object>(parameters, args);

  const candidates: unknown[] = [];
  const defaulted: string[][] = [];
  try {
    const schema = zodSchemaToJsonSchema(parameters, false) as Record<string, unknown>;
    candidates.push(
      injectSchemaDefaults(args, schema, schema, true),
      injectSchemaDefaults(args, schema, schema, false),
      omitDefaultedNulls(args, [schema], schema, defaulted),
    );
  } catch {
    // Not every Zod schema has a JSON Schema. Zod can still validate the arguments as they are.
  }
  candidates.push(args);

  // Refinements can have side effects, so never validate the same arguments twice.
  const distinct = candidates.filter(
    (candidate, index) =>
      candidates.findIndex((other) => isDeepStrictEqual(other, candidate)) === index,
  );

  let failure: ZodParseResult<object> | undefined;
  let thrown: ZodParseResult<object> | undefined;
  for (const candidate of distinct) {
    // A rejected default must not turn into a literal null, which `z.coerce` would accept.
    if (candidate === args && failure) break;
    try {
      const result = await parseZodSchema<object>(parameters, candidate);
      if (!result.success) {
        failure ??= result;
      } else if (defaulted.some((path) => isCoercedNull(candidate, result.data, path))) {
        failure ??= { success: false, error: new Error('null was coerced to another value') };
      } else {
        return result;
      }
    } catch (error) {
      thrown ??= { success: false, error };
    }
  }
  return (failure ?? thrown)!;
}

export async function executeToolCall(
  toolCall: FunctionCall,
  toolCtx: ToolContext,
): Promise<FunctionCallOutput> {
  const tool = toolCtx.getFunctionTool(toolCall.name);
  if (!tool) {
    const availableTools = sortedToolNames(toolCtx).join(', ');
    return FunctionCallOutput.create({
      callId: toolCall.callId,
      name: toolCall.name,
      output: `Unknown function: ${toolCall.name} - available tools: ${availableTools}`,
      isError: true,
    });
  }

  let args: object | undefined;
  let params: object | undefined;

  // Ensure valid JSON
  try {
    const rawArgs = toolCall.args || '{}';
    args = parseFunctionArguments(rawArgs);
    const canonicalArgs = JSON.stringify(args);
    if (canonicalArgs !== rawArgs) {
      toolCall.args = canonicalArgs;
    }
  } catch (error) {
    return FunctionCallOutput.create({
      callId: toolCall.callId,
      output: `Invalid JSON: ${error}`,
      isError: true,
    });
  }

  // Ensure valid arguments schema
  try {
    if (isZodSchema(tool.parameters)) {
      const result = await parseToolArguments(tool.parameters, args);
      if (result.success) {
        params = result.data;
      } else {
        return FunctionCallOutput.create({
          callId: toolCall.callId,
          output: `Arguments parsing failed: ${result.error}`,
          isError: true,
        });
      }
    } else {
      params = args;
    }
  } catch (error) {
    return FunctionCallOutput.create({
      callId: toolCall.callId,
      output: `Arguments parsing failed: ${error}`,
      isError: true,
    });
  }

  try {
    const result = await tool.execute(params, createToolOptions(toolCall.callId));
    const { output, replyRequired } = isToolResult(result)
      ? result
      : { output: result, replyRequired: true };
    return FunctionCallOutput.create({
      callId: toolCall.callId,
      output: output !== undefined ? JSON.stringify(output) : '',
      isError: false,
      replyRequired,
    });
  } catch (error) {
    return FunctionCallOutput.create({
      callId: toolCall.callId,
      output: `Tool execution failed: ${error}`,
      isError: true,
    });
  }
}

export interface FormatChatHistoryOptions {
  includeIds?: boolean;
  includeTimestamps?: boolean;
}

export type ChatContextValidationSeverity = 'error' | 'warning';

export interface ChatContextValidationIssue {
  severity: ChatContextValidationSeverity;
  code:
    | 'duplicate_id'
    | 'timestamp_order'
    | 'empty_message_content'
    | 'empty_text_term'
    | 'missing_image_term'
    | 'invalid_audio_term'
    | 'invalid_function_call'
    | 'invalid_function_call_args'
    | 'invalid_function_call_output'
    | 'orphan_function_call_output';
  index: number;
  itemId: string;
  message: string;
}

export interface ChatContextValidationResult {
  valid: boolean;
  errors: number;
  warnings: number;
  issues: ChatContextValidationIssue[];
}

/**
 * Render a chat context into a readable multiline string for debugging and logging.
 */
export function formatChatHistory(
  chatCtx: ChatContext,
  options: FormatChatHistoryOptions = {},
): string {
  const { includeIds = false, includeTimestamps = false } = options;

  if (chatCtx.items.length === 0) {
    return 'Chat history (0 items)';
  }

  const formattedItems = chatCtx.items.map((item, index) =>
    formatChatHistoryItem(item, index, {
      includeIds,
      includeTimestamps,
    }),
  );

  return [
    `Chat history (${chatCtx.items.length} items)`,
    ...formattedItems.flatMap((item) => ['', item]),
  ].join('\n');
}

/**
 * Validate structural integrity of chat context items/terms for realtime usage.
 */
export function validateChatContextStructure(chatCtx: ChatContext): ChatContextValidationResult {
  const issues: ChatContextValidationIssue[] = [];
  const ids = new Set<string>();
  const seenFunctionCallIds = new Set<string>();
  let previousCreatedAt = -Infinity;

  const pushIssue = (issue: ChatContextValidationIssue) => {
    issues.push(issue);
  };

  for (let index = 0; index < chatCtx.items.length; index += 1) {
    const item = chatCtx.items[index]!;

    if (ids.has(item.id)) {
      pushIssue({
        severity: 'error',
        code: 'duplicate_id',
        index,
        itemId: item.id,
        message: `Duplicate item id '${item.id}'`,
      });
    } else {
      ids.add(item.id);
    }

    if (item.createdAt < previousCreatedAt) {
      pushIssue({
        severity: 'error',
        code: 'timestamp_order',
        index,
        itemId: item.id,
        message: `Item createdAt (${item.createdAt}) is older than previous item (${previousCreatedAt})`,
      });
    }
    previousCreatedAt = item.createdAt;

    if (item.type === 'message') {
      if (item.content.length === 0) {
        pushIssue({
          severity: 'warning',
          code: 'empty_message_content',
          index,
          itemId: item.id,
          message: 'Message has empty content array',
        });
      }

      item.content.forEach((term, termIndex) => {
        if (typeof term === 'string') {
          if (term.trim().length === 0) {
            pushIssue({
              severity: 'warning',
              code: 'empty_text_term',
              index,
              itemId: item.id,
              message: `Message term[${termIndex}] is empty text`,
            });
          }
          return;
        }

        if (term.type === 'instructions') {
          return;
        }

        if (term.type === 'image_content') {
          if (!term.id || term.image === undefined || term.image === null) {
            pushIssue({
              severity: 'error',
              code: 'missing_image_term',
              index,
              itemId: item.id,
              message: `Message term[${termIndex}] has invalid image content`,
            });
          }
          return;
        }

        if (!Array.isArray(term.frame)) {
          pushIssue({
            severity: 'error',
            code: 'invalid_audio_term',
            index,
            itemId: item.id,
            message: `Message term[${termIndex}] has invalid audio content`,
          });
        }
      });
    } else if (item.type === 'function_call') {
      if (!item.name || !item.callId) {
        pushIssue({
          severity: 'error',
          code: 'invalid_function_call',
          index,
          itemId: item.id,
          message: 'Function call is missing name or callId',
        });
      } else {
        seenFunctionCallIds.add(item.callId);
      }

      try {
        JSON.parse(item.args);
      } catch {
        pushIssue({
          severity: 'warning',
          code: 'invalid_function_call_args',
          index,
          itemId: item.id,
          message: 'Function call args are not valid JSON',
        });
      }
    } else if (item.type === 'function_call_output') {
      if (!item.callId) {
        pushIssue({
          severity: 'error',
          code: 'invalid_function_call_output',
          index,
          itemId: item.id,
          message: 'Function call output is missing callId',
        });
      } else if (!seenFunctionCallIds.has(item.callId)) {
        pushIssue({
          severity: 'warning',
          code: 'orphan_function_call_output',
          index,
          itemId: item.id,
          message: `Function call output references unknown callId '${item.callId}'`,
        });
      }
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error').length;
  const warnings = issues.length - errors;
  return {
    valid: errors === 0,
    errors,
    warnings,
    issues,
  };
}

function formatChatHistoryItem(
  item: ChatItem,
  index: number,
  options: Required<FormatChatHistoryOptions>,
): string {
  const headerParts = [`[${index}]`];

  if (item.type === 'message') {
    headerParts.push('message', item.role);
  } else if (item.type === 'function_call') {
    headerParts.push('function_call', item.name, `call_id=${item.callId}`);
  } else if (item.type === 'function_call_output') {
    headerParts.push('function_call_output', item.name || '(unnamed)', `call_id=${item.callId}`);
    if (item.isError) {
      headerParts.push('error=true');
    }
  } else if (item.type === 'agent_handoff') {
    headerParts.push('agent_handoff');
  } else {
    headerParts.push('agent_config_update');
  }

  if (options.includeIds) {
    headerParts.push(`id=${item.id}`);
  }

  if (options.includeTimestamps) {
    headerParts.push(`created_at=${item.createdAt.toFixed(3)}`);
  }

  const body = formatChatHistoryItemBody(item);
  if (!body) {
    return headerParts.join(' ');
  }

  return `${headerParts.join(' ')}\n${indentBlock(body, '  ')}`;
}

function formatChatHistoryItemBody(item: ChatItem): string {
  if (item.type === 'message') {
    const content = item.content.map((part) => formatMessageContentPart(part)).join('\n');
    return content.trim() ? content : '(empty)';
  }

  if (item.type === 'function_call') {
    return prettyJsonText(item.args);
  }

  if (item.type === 'function_call_output') {
    return prettyJsonText(item.output);
  }

  if (item.type === 'agent_handoff') {
    return `${item.oldAgentId ?? '(none)'} -> ${item.newAgentId}`;
  }

  return JSON.stringify(
    {
      instructions: item.instructions,
      toolsAdded: item.toolsAdded,
      toolsRemoved: item.toolsRemoved,
    },
    null,
    2,
  );
}

function formatMessageContentPart(part: ChatContent): string {
  if (typeof part === 'string') {
    return part;
  }

  if (part.type === 'instructions') {
    return part.value;
  }

  if (part.type === 'image_content') {
    if (typeof part.image === 'string') {
      return `[image url=${truncateText(part.image, 120)}]`;
    }

    return `[image frame=${part.image.width}x${part.image.height}]`;
  }

  if (part.transcript) {
    return `[audio transcript=${JSON.stringify(truncateText(part.transcript, 120))}]`;
  }

  return `[audio frames=${part.frame.length}]`;
}

function prettyJsonText(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function indentBlock(text: string, indent: string): string {
  return text
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n');
}

/**
 * Get the longest common subsequence of IDs (in order) that appear in both
 * oldIds and newIds.
 *
 * @param oldIds - The old list of IDs.
 * @param newIds - The new list of IDs.
 * @returns The longest common subsequence of the two lists of IDs.
 */
function computeLCS(oldIds: string[], newIds: string[]): string[] {
  const uniqueIdsLCS = computeUniqueIdsLCS(oldIds, newIds);
  if (uniqueIdsLCS !== undefined) {
    return uniqueIdsLCS;
  }

  // Standard dynamic-programming LCS, O(n*m), for IDs that repeat.
  const n = oldIds.length;
  const m = newIds.length;
  const dp: number[][] = Array(n + 1)
    .fill(null)
    .map(() => Array(m + 1).fill(0));

  // Fill DP table
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (oldIds[i - 1] === newIds[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  // Backtrack to find the actual LCS sequence
  const lcsIds: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (oldIds[i - 1] === newIds[j - 1]) {
      lcsIds.push(oldIds[i - 1]!);
      i--;
      j--;
    } else if (dp[i - 1]![j]! > dp[i]![j - 1]!) {
      i--;
    } else {
      j--;
    }
  }

  return lcsIds.reverse();
}

function computeUniqueIdsLCS(oldIds: string[], newIds: string[]): string[] | undefined {
  const newIndex = new Map(newIds.map((itemId, index) => [itemId, index]));
  if (newIndex.size !== newIds.length || new Set(oldIds).size !== oldIds.length) {
    return undefined;
  }

  const positions = oldIds.flatMap((itemId) => {
    const position = newIndex.get(itemId);
    return position === undefined ? [] : [position];
  });
  // tails[k] is the smallest last position of an increasing run of length
  // k + 1, and tailAt[k] is the index in `positions` that ends that run.
  const tails: number[] = [];
  const tailAt: number[] = [];
  const previous = Array<number>(positions.length).fill(-1);
  for (const [at, position] of positions.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (tails[middle]! < position) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    const k = low;
    if (k > 0) {
      previous[at] = tailAt[k - 1]!;
    }
    if (k === tails.length) {
      tails.push(position);
      tailAt.push(at);
    } else {
      tails[k] = position;
      tailAt[k] = at;
    }
  }

  const lcsIds: string[] = [];
  let at = tailAt.at(-1) ?? -1;
  while (at !== -1) {
    lcsIds.push(newIds[positions[at]!]!);
    at = previous[at]!;
  }
  return lcsIds.reverse();
}

// Internal test hook; intentionally not exported from the package entry point.
export const _computeLCS = computeLCS;

interface DiffOps {
  toRemove: string[];
  toCreate: Array<[string | null, string]>; // (previous_item_id, id), if previous_item_id is null, add to the root
  toUpdate: Array<[string | null, string]>; // (previous_item_id, id), the items with the same id but different content
}

/**
 * Compute the minimal list of create/remove/update operations to transform oldCtx into newCtx.
 *
 * @param oldCtx - The old chat context.
 * @param newCtx - The new chat context.
 * @returns The minimal list of create/remove/update operations to transform oldCtx into newCtx.
 */
export function computeChatCtxDiff(oldCtx: ChatContext, newCtx: ChatContext): DiffOps {
  const oldIds = oldCtx.items.map((item: ChatItem) => item.id);
  const newIds = newCtx.items.map((item: ChatItem) => item.id);
  const lcsIds = new Set(computeLCS(oldIds, newIds));
  const oldCtxById = new Map(oldCtx.items.map((item) => [item.id, item]));

  const toRemove = oldCtx.items.filter((msg) => !lcsIds.has(msg.id)).map((msg) => msg.id);
  const toCreate: Array<[string | null, string]> = [];
  const toUpdate: Array<[string | null, string]> = [];

  let lastIdInSequence: string | null = null;
  for (const newItem of newCtx.items) {
    if (lcsIds.has(newItem.id)) {
      const oldItem = oldCtxById.get(newItem.id);
      if (
        oldItem?.type === 'message' &&
        newItem.type === 'message' &&
        oldItem.rawTextContent !== newItem.rawTextContent
      ) {
        toUpdate.push([lastIdInSequence, newItem.id]);
      }
      lastIdInSequence = newItem.id;
    } else {
      const prevId = lastIdInSequence; // null if root
      toCreate.push([prevId, newItem.id]);
      lastIdInSequence = newItem.id;
    }
  }

  return {
    toRemove,
    toCreate,
    toUpdate,
  };
}

export function toJsonSchema(
  schema: ToolInputSchema<any>,
  isOpenai: boolean = true,
  strict: boolean = false,
): JSONSchema7 {
  if (isZodSchema(schema)) {
    return zodSchemaToJsonSchema(schema, isOpenai, strict);
  }

  return schema as JSONSchema7;
}
