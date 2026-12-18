// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
// SPDX-License-Identifier: Apache-2.0
import type {
  Client,
  ClientOptions,
  RequestOptions,
  Transport,
} from '@modelcontextprotocol/client';
import type { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type { JSONSchema7 } from 'json-schema';
import { log } from '../log.js';
import { waitUntilAborted } from '../utils.js';
import { isStopResponse } from '../voice/stop_response.js';
import { AsyncToolset, type AsyncToolsetCreateOptions } from './async_toolset.js';
import {
  type DuplicateMode,
  type FunctionTool,
  type JSONObject,
  ToolError,
  ToolFlag,
  type ToolOptions,
  type ToolsetContext,
  isToolError,
  tool,
} from './tool_context.js';

export interface MCPToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export type MCPToolContent = { type: string; [key: string]: unknown };

export interface MCPToolCallResult {
  content: MCPToolContent[];
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

export interface MCPToolResultContext {
  toolName: string;
  arguments: JSONObject;
  result: MCPToolCallResult;
}

export type MCPToolResultResolver = (ctx: MCPToolResultContext) => unknown | Promise<unknown>;

export interface MCPToolOptions {
  flags?: number;
  onDuplicate?: DuplicateMode;
  reportProgress?: boolean;
}
export interface MCPServerOptions {
  /** Connection and per-request timeout in milliseconds, from 1 to 2,147,483,647. Defaults to 5000. */
  clientSessionTimeout?: number;
  toolResultResolver?: MCPToolResultResolver;
}

const MCP_SERVER_UNAVAILABLE =
  'MCP server connection is unavailable. Please check that the MCP server is still running.';
const MCP_TOOL_CALL_FAILED = 'MCP tool call failed unexpectedly.';
const MCP_TOOL_RESULT_PROCESSING_FAILED = 'MCP tool result processing failed unexpectedly.';
const MCP_SDK_PACKAGE = '@modelcontextprotocol/client';
const MCP_SDK_INSTALL_MESSAGE =
  `The '${MCP_SDK_PACKAGE}' package is required to use MCP servers. ` +
  `Install it with: pnpm add ${MCP_SDK_PACKAGE}`;

const DEFAULT_TOOL_OPTIONS: Required<MCPToolOptions> = {
  flags: ToolFlag.NONE,
  onDuplicate: 'allow',
  reportProgress: false,
};
const defaultToolResultResolver: MCPToolResultResolver = ({ result }) => {
  return JSON.stringify(result.content.length === 1 ? result.content[0] : result.content);
};

async function loadMCPModule<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_MODULE_NOT_FOUND' &&
      error.message.includes(MCP_SDK_PACKAGE)
    ) {
      throw new Error(MCP_SDK_INSTALL_MESSAGE, { cause: error });
    }
    throw error;
  }
}

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'SdkError') {
    return 'code' in error && error.code === 'CONNECTION_CLOSED';
  }
  if (error.name === 'ProtocolError') return false;
  return /(?:connection|transport|stream|resource).*(?:closed|broken)|(?:closed|broken).*(?:connection|transport|stream|resource)/i.test(
    `${error.name}: ${error.message}`,
  );
}

function safeErrorType(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function isMCPToolCallResult(result: unknown): result is MCPToolCallResult {
  return (
    typeof result === 'object' &&
    result !== null &&
    'content' in result &&
    Array.isArray(result.content)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTransport(value: unknown): value is Transport {
  return (
    isRecord(value) &&
    typeof value.start === 'function' &&
    typeof value.send === 'function' &&
    typeof value.close === 'function'
  );
}

function isMCPInputSchema(value: unknown, validator: AjvJsonSchemaValidator): value is JSONSchema7 {
  if (!isRecord(value) || value.type !== 'object') return false;
  try {
    const dialect = value.$schema ?? 'https://json-schema.org/draft/2020-12/schema';
    if (typeof dialect !== 'string') return false;
    const validateSchema = validator.getValidator({
      $schema: dialect,
      $ref: dialect,
    });
    if (!validateSchema(value).valid) return false;
    validator.getValidator(value);
    return true;
  } catch {
    return false;
  }
}

export abstract class MCPServer {
  protected logger = log();
  private client: Client | null = null;
  private connectingClient: Client | null = null;
  private connectingTransport: Transport | null = null;
  private reconnectOnNextCall = false;
  private initializing?: {
    generation: number;
    abortController: AbortController;
    promise: Promise<void>;
  };
  private connectionGeneration = 0;
  private cachedTools?: MCPToolDescriptor[];
  private toolListGeneration = 0;
  private listeners = new Set<() => void | Promise<void>>();
  private readonly clientSessionTimeout: number;
  private readonly toolResultResolver: MCPToolResultResolver;

  constructor(options: MCPServerOptions = {}) {
    this.clientSessionTimeout =
      options.clientSessionTimeout === undefined ? 5000 : options.clientSessionTimeout;
    if (
      !Number.isInteger(this.clientSessionTimeout) ||
      this.clientSessionTimeout < 1 ||
      this.clientSessionTimeout > 2_147_483_647
    ) {
      throw new RangeError(
        'clientSessionTimeout must be an integer from 1 to 2147483647 milliseconds',
      );
    }
    this.toolResultResolver = options.toolResultResolver ?? defaultToolResultResolver;
  }

  get initialized(): boolean {
    return this.client !== null;
  }

  invalidateCache(): void {
    this.cachedTools = undefined;
    this.toolListGeneration += 1;
  }

  onToolsChanged(listener: () => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected async notifyToolsChanged(): Promise<void> {
    this.invalidateCache();
    const results = await Promise.allSettled(
      [...this.listeners].map((listener) => Promise.resolve().then(listener)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn(
          { errorType: safeErrorType(result.reason) },
          'failed to refresh MCP tools after change',
        );
      }
    }
  }

  async initialize(): Promise<void> {
    const requestedGeneration = this.connectionGeneration;
    while (!this.client && requestedGeneration === this.connectionGeneration) {
      const initializing = this.initializing;
      if (initializing) {
        try {
          await initializing.promise;
        } catch (error) {
          if (initializing.generation === requestedGeneration) throw error;
        }
        continue;
      }

      const connectionGeneration = requestedGeneration;
      const abortController = new AbortController();
      const entry = {
        generation: connectionGeneration,
        abortController,
        promise: (async () => {
          const { Client: ClientCtor } = await loadMCPModule(
            () => import('@modelcontextprotocol/client'),
          );
          const clientOptions: ClientOptions = {
            versionNegotiation: { mode: 'auto' },
            listChanged: {
              tools: {
                autoRefresh: false,
                debounceMs: 0,
                onChanged: () => void this.notifyToolsChanged(),
              },
            },
          };
          const client = new ClientCtor(
            { name: 'livekit-agents', version: '1.0.0' },
            clientOptions,
          );
          this.connectingClient = client;
          let transport: Transport | undefined;
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            const createdTransport = await this.createTransport();
            if (!isTransport(createdTransport)) throw new Error('Invalid MCP transport');
            transport = createdTransport;
            if (connectionGeneration !== this.connectionGeneration) return;
            // Discovery probes precede Client's transport attachment; close them explicitly.
            this.connectingTransport = transport;
            timeout = setTimeout(
              () => abortController.abort(new Error('MCP server connection timed out')),
              this.clientSessionTimeout,
            );
            const connected = await waitUntilAborted(
              client
                .connect(transport, this.requestOptions(undefined, abortController.signal))
                .then(async () => {
                  if (abortController.signal.aborted) await this.closeClient(client);
                }),
              abortController.signal,
            );
            if (connected.isAborted) throw abortController.signal.reason;
            if (connectionGeneration !== this.connectionGeneration) {
              return;
            }
            this.client = client;
          } finally {
            clearTimeout(timeout);
            if (this.connectingClient === client) {
              this.connectingClient = null;
              this.connectingTransport = null;
              if (this.client !== client) {
                await Promise.all([
                  this.closeClient(client),
                  ...(transport ? [this.closeClient(transport)] : []),
                ]);
              }
            }
          }
        })(),
      };
      entry.promise = entry.promise.finally(() => {
        if (this.initializing === entry) this.initializing = undefined;
      });
      this.initializing = entry;
      await entry.promise;
    }
  }

  async aclose(): Promise<void> {
    this.connectionGeneration += 1;
    this.reconnectOnNextCall = false;
    const initializing = this.initializing;
    const client = this.client;
    const connectingClient = this.connectingClient;
    const connectingTransport = this.connectingTransport;
    this.connectingClient = null;
    this.connectingTransport = null;
    this.resetConnection();
    initializing?.abortController.abort(new Error('MCP server closed during initialization'));
    await Promise.all([
      ...(connectingTransport ? [this.closeClient(connectingTransport)] : []),
      ...(connectingClient ? [this.closeClient(connectingClient)] : []),
    ]);
    await initializing?.promise.catch(() => undefined);
    if (client && client !== connectingClient) {
      await this.closeClient(client);
    }
  }

  async listTools(options: Record<string, MCPToolOptions> = {}): Promise<FunctionTool[]> {
    const descriptors = this.filterTools(await this.listRawTools());
    return Promise.all(
      descriptors.map((descriptor) =>
        this.makeTool(descriptor, { ...DEFAULT_TOOL_OPTIONS, ...options[descriptor.name] }),
      ),
    );
  }

  protected abstract createTransport(): Promise<unknown>;

  protected filterTools(tools: readonly MCPToolDescriptor[]): readonly MCPToolDescriptor[] {
    return tools;
  }

  private async listRawTools(): Promise<MCPToolDescriptor[]> {
    const client = this.client;
    if (!client) throw new Error('MCPServer is not initialized');
    if (this.cachedTools) return this.cachedTools;

    try {
      const toolListGeneration = this.toolListGeneration;
      const { tools } = await client.listTools(undefined, {
        ...this.requestOptions(),
        cacheMode: 'refresh',
      });

      if (toolListGeneration === this.toolListGeneration) {
        this.cachedTools = tools;
      }
      return tools;
    } catch (error) {
      if (isConnectionError(error)) {
        await this.disconnectClient(client);
        throw new Error(MCP_SERVER_UNAVAILABLE);
      }
      throw error;
    }
  }

  private async makeTool(
    descriptor: MCPToolDescriptor,
    options: Required<MCPToolOptions>,
  ): Promise<FunctionTool<JSONObject>> {
    const { name } = descriptor;
    const { AjvJsonSchemaValidator } = await loadMCPModule(
      () => import('@modelcontextprotocol/client/validators/ajv'),
    );
    // Each tool gets its own cache so reused $ids cannot mask changed schemas.
    if (!isMCPInputSchema(descriptor.inputSchema, new AjvJsonSchemaValidator())) {
      throw new ToolError(`Tool '${name}' has an invalid input schema.`);
    }
    return tool({
      name,
      description: descriptor.description ?? '',
      parameters: descriptor.inputSchema,
      meta:
        descriptor._meta && Object.keys(descriptor._meta).length > 0 ? descriptor._meta : undefined,
      flags: options.flags,
      onDuplicate: options.onDuplicate,
      execute: (args, { ctx, abortSignal }) =>
        this.executeTool(name, args, options, ctx, abortSignal),
    });
  }

  private async executeTool(
    name: string,
    args: JSONObject,
    options: Required<MCPToolOptions>,
    ctx: ToolOptions['ctx'],
    abortSignal: AbortSignal,
  ): Promise<unknown> {
    let client = this.client;
    if (!client && this.reconnectOnNextCall) {
      try {
        await this.initialize();
      } catch {
        throw new ToolError(MCP_SERVER_UNAVAILABLE);
      }
      client = this.client;
      if (client && this.reconnectOnNextCall) {
        this.reconnectOnNextCall = false;
        await this.notifyToolsChanged();
      }
    }
    if (!client) throw new ToolError(MCP_SERVER_UNAVAILABLE);

    let response: unknown;
    try {
      response = await client.callTool(
        { name, arguments: args },
        this.requestOptions(
          options.reportProgress
            ? ({ message }) => {
                if (message) {
                  void ctx.update(message).catch((error) => {
                    this.logger.warn(
                      { errorType: safeErrorType(error), toolName: name },
                      'failed to report progress for MCP tool',
                    );
                  });
                }
              }
            : undefined,
          abortSignal,
        ),
      );
    } catch (error) {
      if (isConnectionError(error)) {
        await this.disconnectClient(client);
        throw new ToolError(MCP_SERVER_UNAVAILABLE);
      }
      throw new ToolError(MCP_TOOL_CALL_FAILED);
    }
    if (!isMCPToolCallResult(response)) {
      throw new ToolError(`Tool '${name}' returned an unsupported legacy result.`);
    }

    if (response.isError)
      throw new ToolError(
        response.content
          .map((part) =>
            'text' in part && typeof part.text === 'string' ? part.text : JSON.stringify(part),
          )
          .join('\n'),
      );
    if (this.toolResultResolver === defaultToolResultResolver && response.content.length === 0) {
      throw new ToolError(`Tool '${name}' completed without producing a result.`);
    }
    try {
      const resolved = await this.toolResultResolver({
        toolName: name,
        arguments: args,
        result: response,
      });
      if (resolved instanceof Error) throw resolved;
      return resolved;
    } catch (error) {
      if (isToolError(error) || isStopResponse(error)) throw error;
      throw new ToolError(MCP_TOOL_RESULT_PROCESSING_FAILED);
    }
  }

  private requestOptions(
    onprogress?: RequestOptions['onprogress'],
    signal?: AbortSignal,
  ): RequestOptions {
    return { timeout: this.clientSessionTimeout, onprogress, signal };
  }

  private resetConnection(): void {
    this.client = null;
    this.invalidateCache();
  }

  private async disconnectClient(client: Client): Promise<void> {
    if (this.client !== client) return;
    this.resetConnection();
    this.reconnectOnNextCall = true;
    await this.closeClient(client);
  }

  private async closeClient(client: Pick<Client, 'close'>): Promise<void> {
    try {
      await client.close();
    } catch (error) {
      this.logger.warn({ errorType: safeErrorType(error) }, 'error closing MCP client');
    }
  }
}

export type MCPHTTPTransportType = 'sse' | 'streamable_http';

export interface MCPServerHTTPOptions extends MCPServerOptions {
  url: string;
  transportType?: MCPHTTPTransportType;
  /** Tool names to expose. An empty list exposes no tools; omit to expose all tools. */
  allowedTools?: string[];
  headers?: Record<string, string>;
  /** Allow plaintext HTTP. Intended only for trusted local development. */
  allowInsecureHttp?: boolean;
}
export class MCPServerHTTP extends MCPServer {
  readonly url: string;
  readonly transportType: MCPHTTPTransportType;
  private readonly requestInit: { headers: Record<string, string> } = { headers: {} };
  private readonly allowed?: Set<string>;

  constructor(options: MCPServerHTTPOptions) {
    super(options);
    const url = new URL(options.url);
    if (
      url.protocol !== 'https:' &&
      !(options.allowInsecureHttp === true && url.protocol === 'http:')
    ) {
      throw new Error(
        'MCPServerHTTP requires an https: URL. Set allowInsecureHttp to true only for trusted local development.',
      );
    }
    this.url = options.url;
    this.headers = options.headers ?? {};
    this.allowed = options.allowedTools === undefined ? undefined : new Set(options.allowedTools);
    this.transportType =
      options.transportType ??
      (url.pathname.toLowerCase().replace(/\/+$/, '').endsWith('/mcp') ? 'streamable_http' : 'sse');
  }

  /** Headers for future requests. Assign a new object to rotate credentials without reconnecting. */
  get headers(): Readonly<Record<string, string>> {
    return { ...this.requestInit.headers };
  }

  set headers(headers: Record<string, string>) {
    this.requestInit.headers = { ...headers };
  }

  protected override async createTransport(): Promise<unknown> {
    const requestInit = this.requestInit;
    if (this.transportType === 'streamable_http') {
      const { StreamableHTTPClientTransport } = await loadMCPModule(
        () => import('@modelcontextprotocol/client'),
      );
      return new StreamableHTTPClientTransport(new URL(this.url), { requestInit });
    }
    const { SSEClientTransport } = await loadMCPModule(
      () => import('@modelcontextprotocol/client'),
    );
    return new SSEClientTransport(new URL(this.url), { requestInit });
  }

  protected override filterTools(
    tools: readonly MCPToolDescriptor[],
  ): readonly MCPToolDescriptor[] {
    const allowed = this.allowed;
    return allowed ? tools.filter(({ name }) => allowed.has(name)) : tools;
  }
}
export interface MCPServerStdioOptions extends MCPServerOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export class MCPServerStdio extends MCPServer {
  readonly command: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;

  constructor(options: MCPServerStdioOptions) {
    super(options);
    this.command = options.command;
    this.args = options.args ?? [];
    this.env = options.env;
    this.cwd = options.cwd;
  }

  protected override async createTransport(): Promise<unknown> {
    const { StdioClientTransport } = await loadMCPModule(
      () => import('@modelcontextprotocol/client/stdio'),
    );
    return new StdioClientTransport({
      command: this.command,
      args: this.args,
      env: this.env,
      cwd: this.cwd,
    });
  }
}

export interface MCPToolsetOptions {
  id: string;
  mcpServer: MCPServer;
  toolOptions?: Record<string, MCPToolOptions>;
  toolHandling?: AsyncToolsetCreateOptions['toolHandling'];
}

const serverOwners = new WeakMap<
  MCPServer,
  { toolsets: Set<MCPToolset>; closing?: Promise<void> }
>();

export class MCPToolset extends AsyncToolset {
  private readonly server: MCPServer;
  private readonly options: Record<string, MCPToolOptions>;
  private unsubscribe?: () => void;
  private refreshPromise?: Promise<void>;
  private refreshRequested = false;
  private activation?: { context: ToolsetContext; abortController: AbortController };
  private availableTools: FunctionTool[] = [];
  private toolFilter?: (tool: FunctionTool) => boolean;
  private closePromise?: Promise<void>;

  constructor({ id, mcpServer, toolOptions, toolHandling }: MCPToolsetOptions) {
    super({ id, tools: [], toolHandling });
    this.server = mcpServer;
    this.options = toolOptions ?? {};
  }

  override async setup(ctx: ToolsetContext): Promise<void> {
    if (this.closePromise) await this.closePromise;
    this.closePromise = undefined;
    this.activation?.abortController.abort();
    this.activation = { context: ctx, abortController: new AbortController() };
    this.unsubscribe ??= this.server.onToolsChanged(() => this.requestRefresh());
    const owners = this.serverOwners();
    owners.toolsets.add(this);
    await owners.closing;
    await this.requestRefresh();
  }

  override aclose(): Promise<void> {
    this.closePromise ??= this.close();
    return this.closePromise;
  }

  /**
   * Reload tools from the server. The toolset must be active in an agent session.
   * Concurrent calls wait for all pending reloads and share the final result.
   * Resolves after the active session applies the updated tools.
   */
  async refresh(): Promise<void> {
    if (!this.activation) throw new Error('MCPToolset is not active');
    this.server.invalidateCache();
    await this.requestRefresh();
  }

  /**
   * Replace the tool filter. It applies locally and persists across refreshes and reconnects.
   * Call {@link MCPToolset.refresh} to wait for the active session to apply the filtered tools.
   */
  filterTools(predicate: (tool: FunctionTool) => boolean): this {
    const tools = this.availableTools.filter(predicate);
    this.toolFilter = predicate;
    this.activation?.context.updateTools(tools);
    return this;
  }

  private async close(): Promise<void> {
    this.activation?.abortController.abort();
    this.activation = undefined;
    this.refreshRequested = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const owners = this.serverOwners();
    owners.toolsets.delete(this);
    this.availableTools = [];
    this._setTools([]);

    try {
      await super.aclose();
    } finally {
      await this.closeServerIfUnused();
      await this.settleRefresh();
    }
  }

  private serverOwners(): { toolsets: Set<MCPToolset>; closing?: Promise<void> } {
    let owners = serverOwners.get(this.server);
    if (!owners) {
      owners = { toolsets: new Set() };
      serverOwners.set(this.server, owners);
    }
    return owners;
  }

  private async closeServerIfUnused(): Promise<void> {
    const owners = this.serverOwners();
    if (owners.toolsets.size > 0) return;
    const closing = owners.closing ?? this.server.aclose();
    owners.closing = closing;
    try {
      await closing;
    } finally {
      if (owners.closing === closing) owners.closing = undefined;
      if (owners.toolsets.size === 0) serverOwners.delete(this.server);
    }
  }

  private async requestRefresh(): Promise<void> {
    this.refreshRequested = true;
    this.refreshPromise ??= Promise.resolve().then(() => this.refreshTools());
    await this.refreshPromise;
  }

  private async refreshTools(): Promise<void> {
    try {
      while (this.refreshRequested) {
        this.refreshRequested = false;
        const activation = this.activation;
        if (!activation) continue;

        try {
          await this.server.initialize();
          const tools = await this.server.listTools(this.options);
          if (activation === this.activation) {
            const availableTools = tools.map((tool) => this.scopeTool(tool));
            const filtered = this.toolFilter
              ? availableTools.filter(this.toolFilter)
              : availableTools;
            this.availableTools = availableTools;
            await waitUntilAborted(
              Promise.resolve(activation.context.updateTools(filtered)),
              activation.abortController.signal,
            );
          }
        } catch (error) {
          if (activation === this.activation && !this.refreshRequested) throw error;
        }
      }
    } finally {
      this.refreshPromise = undefined;
    }
  }

  private scopeTool(tool: FunctionTool): FunctionTool {
    return {
      ...tool,
      execute: async (args, options) => {
        if (!this.activation) throw new ToolError(MCP_SERVER_UNAVAILABLE);
        return tool.execute(args, options);
      },
    };
  }

  private async settleRefresh(): Promise<void> {
    await this.refreshPromise?.catch(() => undefined);
  }
}
