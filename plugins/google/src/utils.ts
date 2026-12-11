// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as types from '@google/genai';
import type { FunctionDeclaration, Schema } from '@google/genai';
import { llm, log } from '@livekit/agents';
import type { JSONSchema7 } from 'json-schema';
import { GeminiTool, type LLMTools } from './tools.js';

/**
 * JSON Schema v7
 * @see https://tools.ietf.org/html/draft-handrews-json-schema-validation-01
 */
export type JSONSchema7Definition = JSONSchema7 | boolean;

/**
 * Converts JSON Schema 7 to OpenAPI Schema 3.0
 */
// Adapted from https://github.com/vercel/ai/blob/d4485fece81e2643b95dd48e71a70bb89897c4d4/packages/google/src/convert-json-schema-to-openapi-schema.ts
export function convertJSONSchemaToOpenAPISchema(jsonSchema: JSONSchema7Definition): unknown {
  // parameters need to be undefined if they are empty objects:
  if (jsonSchema == null || isEmptyObjectSchema(jsonSchema)) {
    return undefined;
  }

  if (typeof jsonSchema === 'boolean') {
    return { type: 'boolean', properties: {} };
  }

  const {
    type,
    description,
    required,
    properties,
    items,
    allOf,
    anyOf,
    oneOf,
    format,
    const: constValue,
    minLength,
    enum: enumValues,
  } = jsonSchema;

  const result: Record<string, unknown> = {};

  if (description) result.description = description;
  if (required) result.required = required;
  if (format) result.format = format;

  if (constValue !== undefined) {
    result.enum = [constValue];
  }

  // Handle type
  if (type) {
    if (Array.isArray(type)) {
      if (type.includes('null')) {
        result.type = type.filter((t) => t !== 'null')[0];
        result.nullable = true;
      } else {
        result.type = type;
      }
    } else if (type === 'null') {
      result.type = 'null';
    } else {
      result.type = type;
    }
  }

  // Handle enum
  if (enumValues !== undefined) {
    result.enum = enumValues;
  }

  if (properties != null) {
    result.properties = Object.entries(properties).reduce(
      (acc, [key, value]) => {
        acc[key] = convertJSONSchemaToOpenAPISchema(value);
        return acc;
      },
      {} as Record<string, unknown>,
    );
    result.propertyOrdering = Object.keys(properties);
  }

  if (items) {
    result.items = Array.isArray(items)
      ? items.map(convertJSONSchemaToOpenAPISchema)
      : convertJSONSchemaToOpenAPISchema(items);
  }

  if (allOf) {
    result.allOf = allOf.map(convertJSONSchemaToOpenAPISchema);
  }
  if (anyOf) {
    // Handle cases where anyOf includes a null type
    if (anyOf.some((schema) => typeof schema === 'object' && schema?.type === 'null')) {
      const nonNullSchemas = anyOf.filter(
        (schema) => !(typeof schema === 'object' && schema?.type === 'null'),
      );

      if (nonNullSchemas.length === 1) {
        // If there's only one non-null schema, convert it and make it nullable
        const converted = convertJSONSchemaToOpenAPISchema(
          nonNullSchemas[0] as JSONSchema7Definition,
        );
        if (typeof converted === 'object') {
          result.nullable = true;
          Object.assign(result, converted);
        }
      } else {
        // If there are multiple non-null schemas, keep them in anyOf
        result.anyOf = nonNullSchemas.map(convertJSONSchemaToOpenAPISchema);
        result.nullable = true;
      }
    } else {
      result.anyOf = anyOf.map(convertJSONSchemaToOpenAPISchema);
    }
  }
  if (oneOf) {
    result.oneOf = oneOf.map(convertJSONSchemaToOpenAPISchema);
  }

  if (minLength !== undefined) {
    result.minLength = minLength;
  }

  return result;
}

function isEmptyObjectSchema(jsonSchema: JSONSchema7Definition): boolean {
  return (
    jsonSchema != null &&
    typeof jsonSchema === 'object' &&
    jsonSchema.type === 'object' &&
    (jsonSchema.properties == null || Object.keys(jsonSchema.properties).length === 0) &&
    !jsonSchema.additionalProperties
  );
}

function validateGeminiSchema(schema: JSONSchema7Definition): void {
  if (typeof schema === 'boolean') return;

  for (const field of [
    'maxItems',
    'maxLength',
    'maxProperties',
    'minItems',
    'minLength',
    'minProperties',
    'maximum',
    'minimum',
  ] as const) {
    if (schema[field] !== undefined && typeof schema[field] !== 'number') {
      throw new TypeError(`${field} must be a number`);
    }
  }

  if (schema.properties) {
    for (const property of Object.values(schema.properties)) {
      validateGeminiSchema(property);
    }
  }
  if (schema.items) {
    const items = Array.isArray(schema.items) ? schema.items : [schema.items];
    for (const item of items) validateGeminiSchema(item);
  }
  for (const alternatives of [schema.allOf, schema.anyOf, schema.oneOf]) {
    if (alternatives) {
      for (const alternative of alternatives) validateGeminiSchema(alternative);
    }
  }
}

export function toFunctionDeclarations(
  toolCtx: llm.ToolContext,
  useParametersJsonSchema = true,
): FunctionDeclaration[] {
  const functionDeclarations: FunctionDeclaration[] = [];

  // Provider tools are not supported by the Gemini schema; `sortedToolEntries` yields only
  // function tools (sorted by name), so they are skipped here.
  for (const [name, tool] of llm.sortedToolEntries(toolCtx)) {
    try {
      const { description, parameters } = tool;
      const jsonSchema = llm.toJsonSchema(parameters, false);

      // Create a deep copy to prevent the Google GenAI library from mutating the schema
      const schemaCopy = JSON.parse(JSON.stringify(jsonSchema));

      const declaration: FunctionDeclaration = {
        name,
        description,
      };
      if (useParametersJsonSchema) {
        declaration.parametersJsonSchema = isEmptyObjectSchema(schemaCopy) ? undefined : schemaCopy;
      } else {
        declaration.parameters = convertJSONSchemaToOpenAPISchema(schemaCopy) as Schema;
        if (declaration.parameters) {
          validateGeminiSchema(declaration.parameters as JSONSchema7Definition);
        }
      }
      functionDeclarations.push(declaration);
    } catch (cause) {
      throw new Error(`tool ${name} has a schema Gemini rejected`, { cause });
    }
  }

  return functionDeclarations;
}

export function toToolsConfig({
  toolCtx,
  geminiTools,
  toolBehavior,
  allowMixedTools = true,
  useParametersJsonSchema = true,
}: {
  toolCtx?: llm.ToolContext;
  geminiTools?: LLMTools;
  toolBehavior?: types.Behavior;
  allowMixedTools?: boolean;
  useParametersJsonSchema?: boolean;
}): [types.Tool[] | undefined, boolean] {
  const tools: types.Tool[] = [];
  let hasFunctionTools = false;

  if (toolCtx) {
    const functionDeclarations = toFunctionDeclarations(toolCtx, useParametersJsonSchema);
    if (functionDeclarations.length > 0) {
      hasFunctionTools = true;
      tools.push({
        functionDeclarations:
          toolBehavior !== undefined
            ? functionDeclarations.map((declaration) => ({
                ...declaration,
                behavior: toolBehavior,
              }))
            : functionDeclarations,
      });
    }
  }

  const providerTools: types.Tool[] = [];
  if (geminiTools !== undefined) {
    providerTools.push(geminiTools);
  }

  if (toolCtx !== undefined) {
    for (const tool of toolCtx.providerTools) {
      if (tool instanceof GeminiTool) {
        providerTools.push(tool.toToolConfig());
      }
    }
  }

  // generateContent only supports combining built-in tools with function tools on the
  // Gemini 3 Developer API: https://ai.google.dev/gemini-api/docs/tool-combination
  if (hasFunctionTools && providerTools.length > 0 && !allowMixedTools) {
    log().warn(
      'ignoring provider tools; combining them with function tools requires the Gemini 3 Developer API (Vertex AI is not supported)',
    );
    return [tools.length > 0 ? tools : undefined, false];
  }

  tools.push(...providerTools);
  return [tools.length > 0 ? tools : undefined, hasFunctionTools && providerTools.length > 0];
}

const DEFAULT_GEMINI_API_VERSION = 'v1beta';

/**
 * Keep Gemini Developer API clients on `v1beta`, the default before `@google/genai` 3
 * moved it to `v1`.
 *
 * An explicit `apiVersion` or `httpOptions.apiVersion` wins, then `GOOGLE_GENAI_API_VERSION`
 * (`beta` means `v1beta`). Vertex AI clients keep their previous `v1beta1` default
 * independently of the environment setting.
 *
 * @internal
 */
export function withDefaultApiVersion(options: types.GoogleGenAIOptions): types.GoogleGenAIOptions {
  if (options.apiVersion || options.httpOptions?.apiVersion) return options;
  // same backend choice as the SDK: explicit flags, then GOOGLE_GENAI_USE_ENTERPRISE,
  // then GOOGLE_GENAI_USE_VERTEXAI
  const env = (process.env.GOOGLE_GENAI_USE_ENTERPRISE ?? process.env.GOOGLE_GENAI_USE_VERTEXAI)
    ?.trim()
    .toLowerCase();
  const enterprise = options.enterprise ?? options.vertexai ?? env === 'true';
  const envVersion = process.env.GOOGLE_GENAI_API_VERSION?.trim();
  const developerApiVersion =
    !envVersion || envVersion === 'beta' ? DEFAULT_GEMINI_API_VERSION : envVersion;
  const apiVersion = enterprise ? 'v1beta1' : developerApiVersion;
  return { ...options, httpOptions: { ...options.httpOptions, apiVersion } };
}
