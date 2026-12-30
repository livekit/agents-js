// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APITimeoutError,
  DEFAULT_API_CONNECT_OPTIONS,
  Event,
  Future,
  llm,
  log,
  shortuuid,
} from '@livekit/agents';
import sharp from 'sharp';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { resolveAPIKey } from './common.js';
import {
  CLOSE_NORMAL,
  Connector,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MODEL,
  Refused,
  Retry,
  closeError,
  describe,
  joinPrompt,
  replyText,
  send,
  sessionCreate,
  wsURL,
} from './gateway_ws.js';
import type { VisionModels } from './models.js';

const CHAT_COMPLETIONS_HINT =
  'For chat completions, which vlmrun.LLM used previously, use openai.LLM.withVLMRun() from @livekit/agents-plugin-openai.';

/** Controls JPEG encoding for realtime vision frames. @public */
export interface ImageEncodeOptions {
  quality?: number;
  width?: number;
  height?: number;
}

/** Options for VLM Run realtime vision models. @public */
export interface LLMOptions {
  model?: VisionModels | string;
  apiKey?: string;
  baseURL?: string;
  maxTokens?: number;
  imageEncodeOptions?: ImageEncodeOptions;
  /** @internal Used to supply a WebSocket implementation in tests. */
  webSocketFactory?: (url: string, options: ClientOptions) => WebSocket;
  /** @deprecated Use `maxTokens`. */
  maxCompletionTokens?: number;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  client?: unknown;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  temperature?: number;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  topP?: number;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  parallelToolCalls?: boolean;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  toolChoice?: llm.ToolChoice;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  extraBody?: Record<string, unknown>;
  /** @deprecated Chat-completion option; ignored by the realtime LLM. */
  maxRetries?: number;
}

class UnusableImage extends APIError {
  constructor(message: string) {
    super(message, { retryable: false });
  }
}

/** VLM Run realtime vision model over the gateway WebSocket API. @public */
export class LLM extends llm.LLM {
  readonly #model: string;
  readonly #maxTokens?: number;
  readonly #imageEncodeOptions: Required<ImageEncodeOptions>;
  readonly #connector: Connector;
  readonly #lock = new AsyncLock();
  #session?: Session;
  #framesOnly = false;
  #promptWarned = false;
  #toolsWarned = false;
  #noImageWarned = false;
  #unusableImage?: string;
  #closed = false;
  #notBefore = 0;

  constructor(options: LLMOptions = {}) {
    super();
    const model = options.model ?? DEFAULT_MODEL;
    if (CHAT_MODELS.has(model)) {
      log().warn(
        { model, hint: CHAT_COMPLETIONS_HINT },
        'vlmrun.LLM uses the realtime API, but this is a chat completions model',
      );
    }
    const deprecated = [
      'client',
      'temperature',
      'topP',
      'parallelToolCalls',
      'toolChoice',
      'extraBody',
      'maxRetries',
    ].filter((name) => options[name as keyof LLMOptions] !== undefined);
    if (options.maxCompletionTokens !== undefined || deprecated.length) {
      log().warn(
        {
          options: [
            ...(options.maxCompletionTokens !== undefined ? ['maxCompletionTokens'] : []),
            ...deprecated,
          ],
          hint: CHAT_COMPLETIONS_HINT,
        },
        'deprecated vlmrun.LLM chat-completion options were provided',
      );
    }
    const key = resolveAPIKey(options.apiKey);
    if (!key) {
      throw new Error(
        'VLMRUN_API_KEY is required, either as argument or set VLMRUN_API_KEY environment variable',
      );
    }
    this.#model = model;
    this.#maxTokens = options.maxTokens ?? options.maxCompletionTokens;
    this.#imageEncodeOptions = {
      quality: options.imageEncodeOptions?.quality ?? 75,
      width: options.imageEncodeOptions?.width ?? 1024,
      height: options.imageEncodeOptions?.height ?? 1024,
    };
    this.#connector = new Connector(wsURL(options.baseURL), key, options.webSocketFactory);
  }

  override label(): string {
    return 'vlmrun.LLM';
  }

  override get model(): string {
    return this.#model;
  }

  override get provider(): string {
    return 'vlmrun';
  }

  override chat({
    chatCtx,
    toolCtx,
    connOptions = DEFAULT_API_CONNECT_OPTIONS,
  }: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): llm.LLMStream {
    return new VLMRunLLMStream(this, { chatCtx, toolCtx, connOptions });
  }

  override async aclose(): Promise<void> {
    this.#closed = true;
    const session = this.#session;
    this.#session = undefined;
    if (session) await session.close();
    await this.#connector.close();
    await super.aclose();
  }

  /** @internal */
  warnTools(): void {
    if (this.#toolsWarned) return;
    this.#toolsWarned = true;
    log().warn('VLM Run realtime models do not take tools; ignoring them');
  }

  /** @internal */
  warnNoImage(): void {
    if (this.#noImageWarned) return;
    this.#noImageWarned = true;
    log().warn(
      { hint: CHAT_COMPLETIONS_HINT },
      'vlmrun.LLM gives no reply until the conversation has an image: add the latest video frame to the user message after the turn completes, and turn off preemptive generation',
    );
  }

  /** @internal */
  get unusableImage(): string | undefined {
    return this.#unusableImage;
  }

  set unusableImage(id: string | undefined) {
    this.#unusableImage = id;
  }

  /** @internal */
  async answerContext(
    image: llm.ImageContent,
    turn: llm.ChatMessage | undefined,
    chatCtx: llm.ChatContext,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    const data = await encodeImage(image, this.#imageEncodeOptions);
    const userText = turn?.textContent?.trim();
    const prompt = joinPrompt(instructions(chatCtx), userText ? `User: ${userText}` : undefined);
    return this.#answerWithPrompt(data, prompt, timeoutMs, signal);
  }

  async #answerWithPrompt(
    data: Buffer,
    prompt: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<string> {
    const release = await this.#lock.acquire(signal);
    try {
      const session = await this.#open(prompt, timeoutMs, signal);
      if (data.byteLength > session.maxFrameBytes) {
        throw new UnusableImage('the encoded image is larger than VLM Run accepts');
      }
      if (session.pending.size) {
        await withTimeout(
          session.slotFree.wait(),
          timeoutMs,
          signal,
          () => new APITimeoutError({ message: 'VLM Run is still reading an earlier frame' }),
        );
      }
      if (session.ended) throw session.ended;
      const gap = session.lastFrameAt + session.minFrameGap - Date.now();
      if (gap > 0) await delay(gap, signal);
      if (session.ended) throw session.ended;
      signal.throwIfAborted();

      const frame = ++session.framesSent;
      const reply = new Future<string, APIError>();
      session.pending.set(frame, reply);
      session.slotFree.clear();
      try {
        await send(session.ws, data, { signal });
      } catch (error) {
        throw new APIConnectionError({ message: `failed to send to VLM Run: ${describe(error)}` });
      }
      session.lastFrameAt = Date.now();
      return await withTimeout(
        reply.await,
        timeoutMs,
        signal,
        () => new APITimeoutError({ message: `VLM Run did not reply within ${timeoutMs} ms` }),
      );
    } finally {
      release();
    }
  }

  async #open(prompt: string, timeoutMs: number, signal: AbortSignal): Promise<Session> {
    if (this.#closed) {
      throw new APIConnectionError({
        message: 'vlmrun.LLM is closed',
        options: { retryable: false },
      });
    }
    if (this.#session?.alive) {
      if (prompt !== this.#session.prompt) {
        if (!this.#framesOnly) {
          try {
            await send(this.#session.ws, JSON.stringify({ type: 'session.update', prompt }), {
              signal,
            });
          } catch (error) {
            throw new APIConnectionError({
              message: `failed to send to VLM Run: ${describe(error)}`,
            });
          }
          this.#session.prompt = prompt;
        } else if (!this.#promptWarned) {
          this.#promptWarned = true;
          log().warn(
            { model: this.#model },
            'the VLM Run model takes its prompt only when a session opens; the prompt changed since then and does not reach it',
          );
        }
      }
      return this.#session;
    }
    if (this.#session) this.#connector.closeSoon(this.#session.ws);
    this.#session = undefined;

    const deadline = Date.now() + timeoutMs;
    const wait = this.#notBefore - Date.now();
    if (wait > timeoutMs) {
      throw new APIConnectionError({
        message: `VLM Run asked to wait ${(wait / 1000).toFixed(1)} s before the next session`,
        options: { retryable: false },
      });
    }
    if (wait > 0) await delay(wait, signal);
    try {
      const opened = await this.#connector.open(
        sessionCreate({ model: this.#model, prompt, maxTokens: this.#maxTokens }),
        deadline,
        signal,
      );
      if (this.#closed) {
        opened.stopHeartbeat();
        opened.ws.close();
        throw new APIConnectionError({
          message: 'vlmrun.LLM is closed',
          options: { retryable: false },
        });
      }
      if (opened.created.audio == null) this.#framesOnly = true;
      this.#session = new Session(opened.ws, opened.created, prompt, opened.stopHeartbeat);
      return this.#session;
    } catch (error) {
      if (error instanceof Retry) {
        if (error.retryAfterMs && error.retryAfterMs > 0) {
          this.#notBefore = Math.max(this.#notBefore, Date.now() + error.retryAfterMs);
        }
        throw error.error;
      }
      if (error instanceof Refused) throw error.error;
      if (error instanceof APIError) throw error;
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new APITimeoutError({
          message: `VLM Run realtime connection failed: no session within ${timeoutMs} ms`,
        });
      }
      throw new APIError(`VLM Run realtime session failed: ${describe(error)}`);
    }
  }
}

class VLMRunLLMStream extends llm.LLMStream {
  constructor(
    private readonly vlmrun: LLM,
    options: {
      chatCtx: llm.ChatContext;
      toolCtx?: llm.ToolContextLike;
      connOptions: APIConnectOptions;
    },
  ) {
    super(vlmrun, options);
  }

  protected override async run(): Promise<void> {
    if (this.toolCtx?.tools.length) this.vlmrun.warnTools();
    const image = latestImage(this.chatCtx);
    if (!image) {
      this.vlmrun.warnNoImage();
      return;
    }
    if (image.id === this.vlmrun.unusableImage) return;
    const turn = userTurn(this.chatCtx);
    try {
      const text = await this.vlmrun.answerContext(
        image,
        turn,
        this.chatCtx,
        this.connOptions.timeoutMs,
        this.abortController.signal,
      );
      this.queue.put({
        id: shortuuid('vlmrun-reply-'),
        delta: { role: 'assistant', content: text },
      });
    } catch (error) {
      if (this.abortController.signal.aborted) return;
      if (!(error instanceof UnusableImage)) throw error;
      this.vlmrun.unusableImage = image.id;
      log().warn(
        { error: error.message },
        'vlmrun.LLM gives no reply until the conversation has a new image: it cannot use the latest one',
      );
      if (turn?.content.includes(image)) throw error;
    }
  }
}

class Session {
  readonly maxFrameBytes: number;
  readonly minFrameGap: number;
  lastFrameAt = 0;
  framesSent = 0;
  readonly pending = new Map<number, Future<string, APIError>>();
  readonly slotFree = new Event();
  ended?: APIError;
  #reason = '';

  constructor(
    readonly ws: WebSocket,
    created: Record<string, unknown>,
    public prompt: string,
    private readonly stopHeartbeat: () => void,
  ) {
    this.maxFrameBytes = Number(created.max_frame_bytes || DEFAULT_MAX_FRAME_BYTES);
    this.minFrameGap = created.max_fps ? 1_000 / Number(created.max_fps) : 0;
    this.slotFree.set();
    ws.on('message', this.#onMessage);
    ws.once('close', this.#onClose);
    ws.once('error', this.#onError);
  }

  get alive(): boolean {
    return !this.ended && this.ws.readyState === WebSocket.OPEN;
  }

  async close(): Promise<void> {
    this.#detach();
    this.#end(
      new APIConnectionError({ message: 'vlmrun.LLM is closed', options: { retryable: false } }),
    );
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.ws.terminate();
          resolve();
        }, 1_000);
        this.ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        this.ws.close();
      });
    }
  }

  #onMessage = (data: RawData, binary: boolean) => {
    if (binary) return;
    try {
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (event.type === 'realtime.delta.v1alpha' && event.frame_id !== undefined) {
        this.#settle(
          frameNumber(event.frame_id) + 1,
          replyText((event.content ?? {}) as Record<string, unknown>),
        );
      } else if (event.type === 'frame.dropped') {
        this.#settle(
          frameNumber(event.frame),
          undefined,
          new APIError(`VLM Run did not reply: frame dropped: ${event.reason}`),
        );
      } else if (event.type === 'error' && event.frame !== undefined) {
        this.#settle(
          frameNumber(event.frame),
          undefined,
          new APIError(`VLM Run did not reply: ${event.message}`, { body: event }),
        );
      } else if (event.type === 'error') {
        log().warn({ error: event.message }, 'VLM Run realtime error');
      }
    } catch (error) {
      log().error({ error }, 'VLM Run realtime session failed');
      this.#end(new APIError(`VLM Run realtime session failed: ${describe(error)}`));
    }
  };

  #onClose = (code: number, reason: Buffer) => {
    this.#reason = reason.toString();
    let error: APIError = new APIConnectionError({
      message: 'the VLM Run realtime session closed',
    });
    if (code === CLOSE_NORMAL && this.#reason !== 'spent') {
      error = new APIConnectionError({
        message: `VLM Run ended the realtime session (reason ${JSON.stringify(this.#reason)}) before it replied`,
      });
    } else {
      error = closeError(code, this.#reason).error;
    }
    this.#detach();
    this.#end(error);
  };

  #onError = (error: Error) => {
    this.#detach();
    this.#end(
      new APIConnectionError({ message: `VLM Run realtime connection failed: ${describe(error)}` }),
    );
  };

  #detach(): void {
    this.stopHeartbeat();
    this.ws.off('message', this.#onMessage);
    this.ws.off('close', this.#onClose);
    this.ws.off('error', this.#onError);
  }

  #end(error: APIError): void {
    this.ended ??= error;
    for (const pending of this.pending.values()) if (!pending.done) pending.reject(this.ended);
    this.pending.clear();
    this.slotFree.set();
  }

  #settle(frame: number, text?: string, error?: APIError): void {
    const pending = this.pending.get(frame);
    this.pending.delete(frame);
    if (!this.pending.size) this.slotFree.set();
    if (!pending || pending.done) return;
    if (error) pending.reject(error);
    else pending.resolve(text ?? '');
  }
}

function frameNumber(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    throw new Error('invalid VLM Run frame id');
  }
  const frame = Number(value);
  if (!Number.isInteger(frame)) throw new Error('invalid VLM Run frame id');
  return frame;
}

class AsyncLock {
  #locked = false;
  readonly #waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (error: Error) => void;
    signal: AbortSignal;
  }> = [];

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (!this.#locked) {
      this.#locked = true;
      return Promise.resolve(() => this.#release());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal };
      const abort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      };
      signal.addEventListener('abort', abort, { once: true });
      waiter.resolve = (release) => {
        signal.removeEventListener('abort', abort);
        resolve(release);
      };
      this.#waiters.push(waiter);
    });
  }

  #release(): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(() => this.#release());
    else this.#locked = false;
  }
}

function userTurn(chatCtx: llm.ChatContext): llm.ChatMessage | undefined {
  for (const item of [...chatCtx.items].reverse()) {
    if (item.type === 'message' && item.role === 'assistant') return undefined;
    if (item.type === 'message' && item.role === 'user') return item;
  }
  return undefined;
}

function latestImage(chatCtx: llm.ChatContext): llm.ImageContent | undefined {
  for (const item of [...chatCtx.items].reverse()) {
    if (item.type !== 'message') continue;
    for (const content of [...item.content].reverse()) {
      if (typeof content === 'object' && content.type === 'image_content') return content;
    }
  }
  return undefined;
}

function instructions(chatCtx: llm.ChatContext): string {
  return chatCtx.items
    .filter(
      (item): item is llm.ChatMessage =>
        item.type === 'message' && (item.role === 'system' || item.role === 'developer'),
    )
    .map((item) => item.textContent?.trim())
    .filter((text): text is string => Boolean(text))
    .join('\n');
}

async function encodeImage(
  image: llm.ImageContent,
  options: Required<ImageEncodeOptions>,
): Promise<Buffer> {
  if (typeof image.image === 'string') {
    if (!image.image.startsWith('data:')) {
      throw new UnusableImage(
        'vlmrun.LLM sends the image itself and cannot fetch a URL: pass a video frame or a data: URL',
      );
    }
    const comma = image.image.indexOf(',');
    try {
      if (comma < 0 || !/;base64$/i.test(image.image.slice(0, comma)))
        throw new Error('invalid data URL');
      const header = image.image.slice(0, comma);
      const data = Buffer.from(image.image.slice(comma + 1).replace(/\s/g, ''), 'base64');
      if (!data.length) throw new Error('empty image');
      await sharp(data).raw().toBuffer();
      if (/^data:image\/jpeg/i.test(header)) return data;
      return await sharp(data)
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: options.quality })
        .toBuffer();
    } catch (error) {
      throw new UnusableImage(
        `vlmrun.LLM could not read the image's data: URL: ${describe(error)}`,
      );
    }
  }
  try {
    const serialized = await llm.serializeImage(image);
    const data = Buffer.from(serialized.base64Data!, 'base64');
    return await sharp(data)
      .resize({
        width: options.width,
        height: options.height,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: options.quality })
      .toBuffer();
  } catch (error) {
    throw new UnusableImage(`vlmrun.LLM could not encode the video frame: ${describe(error)}`);
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  timeoutError: () => Error,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => finish(timeoutError()), timeoutMs);
    const abort = () =>
      finish(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    const finish = (error?: unknown, value?: T) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value as T);
    };
    signal.addEventListener('abort', abort, { once: true });
    void promise.then((value) => finish(undefined, value), finish);
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

const CHAT_MODELS = new Set<string>([
  'qwen/qwen3.8-27b',
  'qwen/qwen4-35b-a3b',
  'qwen/qwen3.5-0.8b',
  'google/gemma4-26b-a4b-it',
  'google/diffusiongemma-26b-a4b-it',
  'thinkingmachines/inkling-2-mini',
]);
