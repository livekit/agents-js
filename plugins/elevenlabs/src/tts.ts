// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  AudioByteStream,
  type TimedString,
  asError,
  createTimedString,
  getBaseLanguage,
  log,
  normalizeLanguage,
  shortuuid,
  stream,
  telemetry,
  tokenize,
  tts,
} from '@livekit/agents';
import { Mutex } from '@livekit/mutex';
import type { AudioFrame } from '@livekit/rtc-node';
import { WebSocket } from 'ws';
import {
  type TTSEncoding,
  type TTSModels,
  isDialogueModel,
  supportsCloneStrength,
} from './models.js';

const { ATTR_LK_ERROR } = telemetry.traceTypes;

// ElevenLabs Free plans cannot use Warren via the API.
const DEFAULT_VOICE_ID = '7QN34D2r3hCNwbOYIeK0';
const API_BASE_URL_V1 = 'https://api.elevenlabs.io/v1';
const AUTHORIZATION_HEADER = 'xi-api-key';
const WS_INACTIVITY_TIMEOUT = 180;
const DEFAULT_ENCODING: TTSEncoding = 'pcm_22050';
const DIALOGUE_KEEP_ALIVE_INTERVAL = 10_000;
// The server closes sockets that receive nothing for 20 seconds with input_timeout_exceeded.
const DIALOGUE_IDLE_RETIRE = 15_000;
const DIALOGUE_IDLE_POLL = 1_000;
const DIALOGUE_VOICE_SETTINGS_FIELDS = new Set<keyof VoiceSettings>([
  'stability',
  'similarity_boost',
  'clone_strength',
]);

export interface VoiceSettings {
  stability: number; // [0.0 - 1.0]
  similarity_boost: number; // [0.0 - 1.0]
  style?: number; // [0.0 - 1.0]
  speed?: number; // [0.8 - 1.2]
  use_speaker_boost?: boolean;
  clone_strength?: number; // [0.0 - 1.0], eleven_v4 only
}

export interface Voice {
  id: string;
  name: string;
  category: string;
  settings?: VoiceSettings;
}

export interface PronunciationDictionaryLocator {
  pronunciation_dictionary_id: string;
  version_id: string;
}

export interface TTSOptions {
  apiKey?: string;
  // New interface
  voiceId?: string;
  voiceSettings?: VoiceSettings;
  /**
   * TTS model to use. Defaults to `eleven_turbo_v2_5`. `eleven_v3`, `eleven_v3_conversational`,
   * `eleven_v4` and `eleven_v4_turbo` go through ElevenLabs' text-to-dialogue API instead
   * (single voice per instance, same as other models).
   */
  model?: TTSModels | string;
  /**
   * Language code used to enforce a language for the model and text normalization. If the
   * model does not support language overrides, it will be ignored.
   */
  language?: string;
  // Legacy interface (backward compatibility)
  voice?: Voice;
  modelID?: TTSModels | string;
  languageCode?: string;
  // Common options
  baseURL?: string;
  encoding?: TTSEncoding;
  streamingLatency?: number;
  wordTokenizer?: tokenize.WordTokenizer | tokenize.SentenceTokenizer;
  chunkLengthSchedule?: number[];
  enableSsmlParsing?: boolean;
  enableLogging?: boolean;
  inactivityTimeout?: number;
  syncAlignment?: boolean;
  applyTextNormalization?: 'auto' | 'on' | 'off';
  applyLanguageTextNormalization?: boolean;
  preferredAlignment?: 'normalized' | 'original';
  autoMode?: boolean;
  pronunciationDictionaryLocators?: PronunciationDictionaryLocator[];
}

// Internal options type with resolved defaults
interface ResolvedTTSOptions {
  apiKey: string;
  voiceId: string;
  voiceSettings?: VoiceSettings;
  model: TTSModels | string;
  language?: string;
  baseURL: string;
  encoding: TTSEncoding;
  sampleRate: number;
  streamingLatency?: number;
  wordTokenizer: tokenize.WordTokenizer | tokenize.SentenceTokenizer;
  chunkLengthSchedule?: number[];
  enableSsmlParsing: boolean;
  enableLogging: boolean;
  inactivityTimeout: number;
  syncAlignment: boolean;
  applyTextNormalization: 'auto' | 'on' | 'off';
  applyLanguageTextNormalization?: boolean;
  preferredAlignment: 'normalized' | 'original';
  autoMode: boolean;
  pronunciationDictionaryLocators?: PronunciationDictionaryLocator[];
}

// Internal types for connection management
interface SynthesizeContent {
  contextId: string;
  text: string;
  flush: boolean;
}

interface CloseContext {
  contextId: string;
  force?: boolean;
}

interface StreamData {
  stream: SynthesizeStream;
  waiter: {
    resolve: (value: void) => void;
    reject: (error: Error) => void;
  };
  textBuffer: string;
  startTimesMs: number[];
  durationsMs: number[];
  /** First word offset for timestamp normalization (removes leading silence) */
  firstWordOffsetMs: number | null;
  timeoutMs: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  /** Set once close_context is sent: no more input, only provider output is pending */
  inputClosed?: boolean;
  terminate: () => void;
}

type ConnectionMessage = SynthesizeContent | CloseContext;

// Helper Functions

function sampleRateFromFormat(encoding: TTSEncoding): number {
  const split = encoding.split('_');
  return parseInt(split[1]!, 10);
}

function synthesizeUrl(opts: ResolvedTTSOptions): string {
  const { baseURL, voiceId, encoding, streamingLatency } = opts;
  let url = `${baseURL}/text-to-speech/${voiceId}/stream?output_format=${encoding}&enable_logging=${String(opts.enableLogging).toLowerCase()}`;
  if (streamingLatency !== undefined) {
    url += `&optimize_streaming_latency=${streamingLatency}`;
  }
  return url;
}

function dialogueSynthesizeUrl(opts: ResolvedTTSOptions): string {
  return `${opts.baseURL}/text-to-dialogue/stream?output_format=${opts.encoding}&enable_logging=${String(opts.enableLogging).toLowerCase()}`;
}

function multiStreamUrl(opts: ResolvedTTSOptions): string {
  const baseURL = opts.baseURL.replace('https://', 'wss://').replace('http://', 'ws://');
  const params: string[] = [];
  params.push(`model_id=${opts.model}`);
  params.push(`output_format=${opts.encoding}`);
  if (opts.language) {
    params.push(`language_code=${getBaseLanguage(opts.language)}`);
  }
  params.push(`enable_ssml_parsing=${opts.enableSsmlParsing}`);
  params.push(`enable_logging=${opts.enableLogging}`);
  params.push(`inactivity_timeout=${opts.inactivityTimeout}`);
  params.push(`apply_text_normalization=${opts.applyTextNormalization}`);
  if (opts.applyLanguageTextNormalization !== undefined) {
    params.push(`apply_language_text_normalization=${opts.applyLanguageTextNormalization}`);
  }
  if (opts.syncAlignment) {
    params.push('sync_alignment=true');
  }
  if (opts.autoMode !== undefined) {
    params.push(`auto_mode=${opts.autoMode}`);
  }
  return `${baseURL}/text-to-speech/${opts.voiceId}/multi-stream-input?${params.join('&')}`;
}

function dialogueMultiStreamUrl(opts: ResolvedTTSOptions): string {
  const baseURL = opts.baseURL.replace('https://', 'wss://').replace('http://', 'ws://');
  const params = [
    `model_id=${opts.model}`,
    `output_format=${opts.encoding}`,
    `enable_logging=${opts.enableLogging}`,
    `apply_text_normalization=${opts.applyTextNormalization}`,
  ];
  if (opts.language) {
    params.splice(2, 0, `language_code=${getBaseLanguage(opts.language)}`);
  }
  if (opts.syncAlignment) {
    params.push('sync_alignment=true');
  }
  return `${baseURL}/text-to-dialogue/multi-stream-input?${params.join('&')}`;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const key in obj) {
    if (obj[key] !== undefined) {
      result[key] = obj[key];
    }
  }
  return result;
}

function voiceSettingsPayload(opts: ResolvedTTSOptions): Partial<VoiceSettings> | undefined {
  if (!opts.voiceSettings) return undefined;
  const settings = stripUndefined(opts.voiceSettings);
  if (!supportsCloneStrength(opts.model)) delete settings.clone_strength;
  return settings;
}

function dialogueVoiceSettings(opts: ResolvedTTSOptions): Record<string, number> | undefined {
  if (!opts.voiceSettings) return undefined;
  const settings: Record<string, number> = {
    stability: opts.voiceSettings.stability,
    similarity: opts.voiceSettings.similarity_boost,
  };
  if (opts.voiceSettings.clone_strength !== undefined && supportsCloneStrength(opts.model)) {
    settings.clone_strength = opts.voiceSettings.clone_strength;
  }
  return settings;
}

function pronunciationDictionaryLocators(opts: ResolvedTTSOptions) {
  return opts.pronunciationDictionaryLocators?.map((locator) => ({
    pronunciation_dictionary_id: locator.pronunciation_dictionary_id,
    version_id: locator.version_id,
  }));
}

/**
 * Convert alignment data to timed words.
 * Returns the timed words and remaining text buffer.
 *
 * @param firstWordOffsetMs - Optional offset to normalize timestamps (subtract from all).
 *   ElevenLabs returns absolute timestamps from the start of TTS audio, which may include
 *   leading silence. By normalizing to 0, we ensure proper sync with the synchronizer.
 */
function toTimedWords(
  text: string,
  startTimesMs: number[],
  durationsMs: number[],
  flush: boolean = false,
  firstWordOffsetMs: number = 0,
): [TimedString[], string] {
  if (!text || startTimesMs.length === 0 || durationsMs.length === 0) {
    return [[], text || ''];
  }

  const lastStartTime = startTimesMs[startTimesMs.length - 1]!;
  const lastDuration = durationsMs[durationsMs.length - 1]!;
  const timestamps = [...startTimesMs, lastStartTime + lastDuration];

  const words = tokenize.basic.splitWords(text, false);
  const timedWords: TimedString[] = [];

  if (words.length === 0) {
    return [[], text];
  }

  const startIndices = words.map((w) => w[1]);
  let end = 0;

  // We don't know if the last word is complete, always leave it as remaining
  for (let i = 0; i < startIndices.length - 1; i++) {
    const start = startIndices[i]!;
    const nextStart = startIndices[i + 1]!;
    end = nextStart;
    // Normalize timestamps by subtracting the first word offset
    const startT = Math.max(0, (timestamps[start] ?? 0) - firstWordOffsetMs) / 1000;
    const endT = Math.max(0, (timestamps[nextStart] ?? 0) - firstWordOffsetMs) / 1000;
    timedWords.push(
      createTimedString({
        text: text.slice(start, nextStart),
        startTime: startT,
        endTime: endT,
      }),
    );
  }

  if (flush && words.length > 0) {
    const lastWordStart = startIndices[startIndices.length - 1]!;
    const startT = Math.max(0, (timestamps[lastWordStart] ?? 0) - firstWordOffsetMs) / 1000;
    const endT = Math.max(0, (timestamps[timestamps.length - 1] ?? 0) - firstWordOffsetMs) / 1000;
    timedWords.push(
      createTimedString({
        text: text.slice(lastWordStart),
        startTime: startT,
        endTime: endT,
      }),
    );
    end = text.length;
  } else if (words.length > 0) {
    end = startIndices[startIndices.length - 1]!;
  }

  return [timedWords, text.slice(end)];
}

class Connection {
  #opts: ResolvedTTSOptions;
  #ws: WebSocket | null = null;
  #isCurrent = true;
  #activeContexts = new Set<string>();
  #inputQueue: ConnectionMessage[] = [];
  #contextData = new Map<string, StreamData>();
  #sendTask: Promise<void> | null = null;
  #recvTask: Promise<void> | null = null;
  #closed = false;
  #logger = log();
  #inputQueueResolver: (() => void) | null = null;
  #closingContexts = new Set<string>();
  #lastContextSend = new Map<string, number>();
  #lastSend = performance.now();

  constructor(opts: ResolvedTTSOptions) {
    this.#opts = opts;
  }

  get voiceId(): string {
    return this.#opts.voiceId;
  }

  get isCurrent(): boolean {
    return this.#isCurrent;
  }

  get closed(): boolean {
    return this.#closed;
  }

  markNonCurrent(): void {
    this.#isCurrent = false;
  }

  async connect(): Promise<void> {
    if (this.#ws || this.#closed) {
      return;
    }

    const url = isDialogueModel(this.#opts.model)
      ? dialogueMultiStreamUrl(this.#opts)
      : multiStreamUrl(this.#opts);
    const headers = { [AUTHORIZATION_HEADER]: this.#opts.apiKey };

    return new Promise((resolve, reject) => {
      this.#ws = new WebSocket(url, { headers });

      this.#ws.on('open', () => {
        this.#sendTask = this.#sendLoop();
        this.#recvTask = this.#recvLoop();
        resolve();
      });

      this.#ws.on('error', (error) => {
        this.#logger.error({ error }, 'WebSocket connection error');
        reject(new APIConnectionError({ message: `WebSocket error: ${error.message}` }));
      });
    });
  }

  registerStream(
    contextId: string,
    stream: SynthesizeStream,
    waiter: { resolve: (value: void) => void; reject: (error: Error) => void },
    timeoutMs: number,
    terminate: () => void,
  ): void {
    this.#contextData.set(contextId, {
      stream,
      waiter,
      textBuffer: '',
      startTimesMs: [],
      durationsMs: [],
      firstWordOffsetMs: null,
      timeoutMs,
      terminate,
    });
  }

  unregisterStream(contextId: string): void {
    const ctx = this.#contextData.get(contextId);
    if (ctx?.timeoutTimer) clearTimeout(ctx.timeoutTimer);
    this.#contextData.delete(contextId);
  }

  sendContent(content: SynthesizeContent): void {
    if (this.#closed || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
      throw new APIConnectionError({ message: 'WebSocket connection is closed' });
    }
    this.#inputQueue.push(content);
    this.#inputQueueResolver?.();
  }

  closeContext(contextId: string): void {
    if (this.#closed || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
      throw new APIConnectionError({ message: 'WebSocket connection is closed' });
    }
    this.#inputQueue.push({ contextId });
    this.#inputQueueResolver?.();
  }

  #sendJson(data: Record<string, unknown>): void {
    if (!this.#ws) return;
    this.#ws.send(JSON.stringify(data));
    this.#lastSend = performance.now();
  }

  #nextKeepAliveDelay(): number {
    const now = performance.now();
    let nextDue = this.#lastSend + DIALOGUE_IDLE_RETIRE;
    if (this.#contextData.size > 0 || this.#activeContexts.size > 0) {
      // Retirement waits for the last context, so poll for it once the deadline passes.
      nextDue = Math.max(nextDue, now + DIALOGUE_IDLE_POLL);
    }
    for (const contextId of this.#activeContexts) {
      if (this.#closingContexts.has(contextId)) continue;
      const lastSent = this.#lastContextSend.get(contextId) ?? now;
      nextDue = Math.min(nextDue, lastSent + DIALOGUE_KEEP_ALIVE_INTERVAL);
    }
    return Math.max(0, nextDue - now);
  }

  async #sendDueKeepAlives(): Promise<void> {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    for (const contextId of this.#activeContexts) {
      if (this.#closingContexts.has(contextId)) continue;
      const lastSent = this.#lastContextSend.get(contextId);
      if (lastSent === undefined || now - lastSent >= DIALOGUE_KEEP_ALIVE_INTERVAL) {
        this.#sendJson({ context_id: contextId, keep_alive: true });
        this.#lastContextSend.set(contextId, now);
      }
    }
  }

  async #waitForInput(timeout?: number): Promise<void> {
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer) clearTimeout(timer);
        if (this.#inputQueueResolver === done) this.#inputQueueResolver = null;
        resolve();
      };
      this.#inputQueueResolver = done;
      if (timeout !== undefined) timer = setTimeout(done, timeout);
    });
  }

  /**
   * Stop a context whose stream failed or was interrupted, dropping its unsent messages. A context
   * the provider opened and was not yet asked to close gets one close_context so it stops
   * generating. A context that was never opened, was already closed, or already ended on the
   * provider side gets nothing more.
   */
  cancelContext(contextId: string, error: Error): void {
    const context = this.#contextData.get(contextId);
    this.#inputQueue = this.#inputQueue.filter((message) => message.contextId !== contextId);
    const needsClose = this.#activeContexts.has(contextId) && !this.#closingContexts.has(contextId);

    context?.waiter.reject(error);
    this.#cleanupContext(contextId);

    if (needsClose && !this.#closed && this.#ws?.readyState === WebSocket.OPEN) {
      // Cleanup detached the context, so the close must bypass the active-context check.
      this.#inputQueue.push({ contextId, force: true });
      this.#inputQueueResolver?.();
    }
  }

  async #sendLoop(): Promise<void> {
    const dialogue = isDialogueModel(this.#opts.model);
    try {
      while (!this.#closed) {
        if (this.#inputQueue.length === 0) {
          await this.#waitForInput(dialogue ? this.#nextKeepAliveDelay() : undefined);
        }

        if (this.#closed) break;

        const msg = this.#inputQueue.shift();
        if (!msg) {
          if (dialogue) {
            if (
              this.#contextData.size === 0 &&
              this.#activeContexts.size === 0 &&
              performance.now() >= this.#lastSend + DIALOGUE_IDLE_RETIRE
            ) {
              // Close first so a prewarm loop can replace the socket before the server timeout.
              break;
            }
            await this.#sendDueKeepAlives();
          }
          continue;
        }

        if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
          break;
        }

        if ('text' in msg) {
          // SynthesizeContent
          const content = msg as SynthesizeContent;
          // A context that ended, failed, or was asked to close must not be opened again.
          if (
            !this.#contextData.has(content.contextId) ||
            this.#closingContexts.has(content.contextId)
          ) {
            continue;
          }
          const isNewContext = !this.#activeContexts.has(content.contextId);

          if (isNewContext) {
            const voiceSettings = voiceSettingsPayload(this.#opts) ?? {};

            const initPkt: Record<string, unknown> = dialogue
              ? {
                  context_id: content.contextId,
                  voices: [this.#opts.voiceId],
                }
              : {
                  text: ' ',
                  voice_settings: voiceSettings,
                  context_id: content.contextId,
                };

            if (dialogue) {
              const settings = dialogueVoiceSettings(this.#opts);
              if (settings) initPkt.voice_settings = settings;
            } else if (this.#opts.chunkLengthSchedule) {
              initPkt.generation_config = {
                chunk_length_schedule: this.#opts.chunkLengthSchedule,
              };
            }

            const locators = pronunciationDictionaryLocators(this.#opts);
            if (locators) {
              initPkt.pronunciation_dictionary_locators = locators;
            }

            if (dialogue) {
              this.#sendJson(initPkt);
            } else {
              this.#ws.send(JSON.stringify(initPkt));
            }
            this.#activeContexts.add(content.contextId);
          }

          const pkt: Record<string, unknown> = dialogue
            ? {
                context_id: content.contextId,
                inputs: [{ text: content.text, voice_id: this.#opts.voiceId }],
              }
            : {
                text: content.text,
                context_id: content.contextId,
              };
          if (content.flush) {
            pkt.flush = true;
          }

          this.#startTimeoutTimer(content.contextId);
          if (dialogue) {
            this.#sendJson(pkt);
          } else {
            this.#ws.send(JSON.stringify(pkt));
          }
          if (dialogue) this.#lastContextSend.set(content.contextId, performance.now());
        } else {
          // CloseContext
          const closeMsg = msg as CloseContext;
          if (
            closeMsg.force ||
            (this.#activeContexts.has(closeMsg.contextId) &&
              !this.#closingContexts.has(closeMsg.contextId))
          ) {
            if (!closeMsg.force) this.#closingContexts.add(closeMsg.contextId);
            const closePkt = {
              context_id: closeMsg.contextId,
              close_context: true,
            };
            this.#markInputClosed(closeMsg.contextId);
            if (dialogue) {
              this.#sendJson(closePkt);
            } else {
              this.#ws.send(JSON.stringify(closePkt));
            }
          }
        }

        if (dialogue) await this.#sendDueKeepAlives();
      }
    } catch (e) {
      this.#logger.warn(
        { api: dialogue ? 'text-to-dialogue' : 'TTS', error: e },
        'ElevenLabs send loop failed',
      );
    } finally {
      if (!this.#closed) {
        await this.close('send');
      }
    }
  }

  async #recvLoop(): Promise<void> {
    if (!this.#ws) return;
    const dialogue = isDialogueModel(this.#opts.model);

    const messageChannel = stream.createStreamChannel<Record<string, unknown>>();

    const onMessage = (rawData: Buffer) => {
      try {
        const parsed = JSON.parse(rawData.toString());
        messageChannel.write(parsed);
      } catch (e) {
        this.#logger.warn({ error: e }, 'failed to parse WebSocket message');
      }
    };

    const onClose = (code: number) => {
      if (!this.#closed && this.#contextData.size > 0) {
        messageChannel.abort(
          new APIStatusError({
            message: dialogue
              ? 'ElevenLabs dialogue websocket connection closed unexpectedly'
              : 'ElevenLabs websocket connection closed unexpectedly',
            options: { statusCode: code },
          }),
        );
      } else {
        messageChannel.close();
      }
    };

    const onError = (error: Error) => {
      messageChannel.abort(error);
    };

    this.#ws.on('message', onMessage);
    this.#ws.on('close', onClose);
    this.#ws.on('error', onError);

    const reader = messageChannel.stream().getReader();

    try {
      while (!this.#closed) {
        const result = await reader.read();
        if (result.done || this.#closed) break;

        const data = result.value;
        const contextId = (dialogue ? data.context_id : data.contextId || data.context_id) as
          | string
          | undefined;
        const ctx = contextId ? this.#contextData.get(contextId) : undefined;

        if (data.error) {
          this.#logger.error(
            {
              contextId,
              api: dialogue ? 'text-to-dialogue' : 'TTS',
              [ATTR_LK_ERROR]: data.error,
            },
            'ElevenLabs returned a TTS error',
          );
          if (contextId) {
            if (ctx) {
              ctx.terminate();
              ctx.waiter.reject(
                new APIError(data.error as string, { retryable: dialogue ? false : true }),
              );
            }
            this.#cleanupContext(contextId);
          }
          continue;
        }

        if (!ctx) {
          if (!dialogue && data.type === 'flush_done') {
            this.#logger.debug(
              { context_id: contextId, 'lk.pii.data': data },
              'ignoring elevenlabs flush_done message for inactive context',
            );
            continue;
          }

          if (contextId) {
            this.#logger.debug(
              {
                context_id: contextId,
                'lk.pii.data': data,
                contextId,
                api: dialogue ? 'text-to-dialogue' : 'TTS',
              },
              'ignoring ElevenLabs message for inactive context',
            );
            if (data[dialogue ? 'is_final' : 'isFinal']) {
              this.#cleanupContext(contextId);
              if (!this.#isCurrent && this.#activeContexts.size === 0) break;
            }
          } else {
            this.#logger.debug(
              { 'lk.pii.data': data, api: dialogue ? 'text-to-dialogue' : 'TTS' },
              'received unexpected ElevenLabs message',
            );
          }
          continue;
        }

        const stream = ctx.stream;

        // Process alignment data
        const alignment = dialogue
          ? (data.alignment as Record<string, unknown>)
          : this.#opts.preferredAlignment === 'normalized'
            ? (data.normalizedAlignment as Record<string, unknown>)
            : (data.alignment as Record<string, unknown>);

        if (alignment && stream) {
          const chars = alignment.chars as string[] | undefined;
          const starts = (
            dialogue
              ? alignment.char_start_times_ms
              : alignment.charStartTimesMs || alignment.charsStartTimesMs
          ) as number[] | undefined;
          const durs = (
            dialogue
              ? alignment.char_durations_ms
              : alignment.charDurationsMs || alignment.charsDurationsMs
          ) as number[] | undefined;

          if (
            chars &&
            starts &&
            durs &&
            chars.length === durs.length &&
            starts.length === durs.length
          ) {
            ctx.textBuffer += chars.join('');

            // Handle chars with multiple characters
            for (let i = 0; i < chars.length; i++) {
              const char = chars[i]!;
              const start = starts[i]!;
              const dur = durs[i]!;

              // Capture the first word's start time for normalization
              // This removes leading silence from timestamps
              if (!dialogue && ctx.firstWordOffsetMs === null && start > 0) {
                ctx.firstWordOffsetMs = start;
              }

              if (char.length > 1) {
                for (let j = 0; j < char.length - 1; j++) {
                  ctx.startTimesMs.push(start);
                  ctx.durationsMs.push(0);
                }
              }
              ctx.startTimesMs.push(start);
              ctx.durationsMs.push(dur);
            }

            const [timedWords, remainingText] = toTimedWords(
              ctx.textBuffer,
              ctx.startTimesMs,
              ctx.durationsMs,
              false,
              dialogue ? 0 : ctx.firstWordOffsetMs ?? 0,
            );

            if (timedWords.length > 0) {
              stream.pushTimedTranscript(timedWords);
            }

            ctx.textBuffer = remainingText;
            ctx.startTimesMs = ctx.startTimesMs.slice(-remainingText.length);
            ctx.durationsMs = ctx.durationsMs.slice(-remainingText.length);
          }
        }

        if (data.audio) {
          const audioData = Buffer.from(data.audio as string, 'base64');
          stream.pushAudio(audioData);
          if (ctx.timeoutTimer) {
            clearTimeout(ctx.timeoutTimer);
            ctx.timeoutTimer = undefined;
          }
          if (ctx.inputClosed) {
            // the final response is still pending, keep the idle timeout active
            this.#startTimeoutTimer(contextId!);
          }
        }

        if (data[dialogue ? 'is_final' : 'isFinal']) {
          // Flush remaining alignment data
          if (ctx.textBuffer) {
            const [timedWords] = toTimedWords(
              ctx.textBuffer,
              ctx.startTimesMs,
              ctx.durationsMs,
              true,
              dialogue ? 0 : ctx.firstWordOffsetMs ?? 0,
            );
            if (timedWords.length > 0) {
              stream.pushTimedTranscript(timedWords);
            }
          }

          stream.markDone();
          ctx.waiter.resolve();
          this.#cleanupContext(contextId!);

          if (!this.#isCurrent && this.#activeContexts.size === 0) {
            this.#logger.debug('no active contexts, shutting down connection');
            break;
          }
        }
      }
    } catch (e) {
      this.#logger.warn(
        { api: dialogue ? 'text-to-dialogue' : 'TTS', error: e },
        'ElevenLabs receive loop failed',
      );
      for (const ctx of this.#contextData.values()) {
        if (ctx.timeoutTimer) clearTimeout(ctx.timeoutTimer);
        ctx.terminate();
        ctx.waiter.reject(asError(e));
      }
      this.#contextData.clear();
    } finally {
      reader.releaseLock();
      this.#ws?.off('message', onMessage);
      this.#ws?.off('close', onClose);
      this.#ws?.off('error', onError);
      if (!this.#closed) {
        await this.close('recv');
      }
    }
  }

  #startTimeoutTimer(contextId: string): void {
    const ctx = this.#contextData.get(contextId);
    if (!ctx || ctx.timeoutTimer) return;

    const label = isDialogueModel(this.#opts.model) ? '11labs text-to-dialogue' : '11labs tts';
    ctx.timeoutTimer = setTimeout(() => {
      ctx.waiter.reject(
        new APITimeoutError({
          message: `${label} timed out after ${ctx.timeoutMs}ms`,
          options: { retryable: false },
        }),
      );
      ctx.terminate();
      this.#cleanupContext(contextId);
    }, ctx.timeoutMs);
  }

  /** Arm the timeout for the final response once no more input will be sent */
  #markInputClosed(contextId: string): void {
    const ctx = this.#contextData.get(contextId);
    if (!ctx) return;
    ctx.inputClosed = true;
    this.#startTimeoutTimer(contextId);
  }

  #cleanupContext(contextId: string): void {
    this.unregisterStream(contextId);
    this.#activeContexts.delete(contextId);
    this.#closingContexts.delete(contextId);
    this.#lastContextSend.delete(contextId);
  }

  async close(caller?: 'send' | 'recv'): Promise<void> {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.#inputQueueResolver?.();

    for (const ctx of this.#contextData.values()) {
      if (ctx.timeoutTimer) clearTimeout(ctx.timeoutTimer);
      ctx.waiter.reject(new APIStatusError({ message: 'connection closed' }));
    }
    this.#contextData.clear();

    if (this.#ws) {
      this.#ws.close();
      this.#ws = null;
    }

    if (this.#sendTask && caller !== 'send') {
      await this.#sendTask.catch(() => {});
    }
    if (this.#recvTask && caller !== 'recv') {
      await this.#recvTask.catch(() => {});
    }
  }

  async waitUntilClosed(): Promise<void> {
    await this.#recvTask;
  }
}

export class TTS extends tts.TTS {
  #opts: ResolvedTTSOptions;
  #streams = new Set<SynthesizeStream>();
  #currentConnection: Connection | null = null;
  #connectionLock = new Mutex();
  #prewarmController: AbortController | null = null;
  #logger = log();

  label = 'elevenlabs.TTS';

  constructor(opts: TTSOptions = {}) {
    const autoMode = opts.autoMode ?? opts.chunkLengthSchedule === undefined;
    const encoding = opts.encoding ?? DEFAULT_ENCODING;
    const sampleRate = sampleRateFromFormat(encoding);
    const syncAlignment = opts.syncAlignment ?? true;

    super(sampleRate, 1, {
      streaming: true,
      alignedTranscript: syncAlignment,
    });

    const apiKey = opts.apiKey ?? process.env.ELEVEN_API_KEY;
    if (!apiKey) {
      throw new Error(
        'ElevenLabs API key is required, either as argument or set ELEVEN_API_KEY environmental variable',
      );
    }

    let wordTokenizer = opts.wordTokenizer;
    if (!wordTokenizer) {
      wordTokenizer = autoMode
        ? new tokenize.blingfire.SentenceTokenizer({ xmlAware: opts.enableSsmlParsing })
        : new tokenize.basic.WordTokenizer(false);
    } else if (autoMode && !(wordTokenizer instanceof tokenize.SentenceTokenizer)) {
      this.#logger.warn(
        { hint: 'use SentenceTokenizer instead of WordTokenizer' },
        'autoMode expects complete sentences or phrases',
      );
    }

    // Handle legacy options for backward compatibility
    const voiceId = opts.voiceId ?? opts.voice?.id ?? DEFAULT_VOICE_ID;
    const voiceSettings = opts.voiceSettings ?? opts.voice?.settings;
    const model = opts.model ?? opts.modelID ?? 'eleven_turbo_v2_5';
    const rawLanguage = opts.language ?? opts.languageCode;
    const language = rawLanguage ? normalizeLanguage(rawLanguage) : undefined;

    this.#opts = {
      apiKey,
      voiceId,
      voiceSettings,
      model,
      language,
      baseURL: opts.baseURL ?? API_BASE_URL_V1,
      encoding,
      sampleRate,
      streamingLatency: opts.streamingLatency,
      wordTokenizer,
      chunkLengthSchedule: opts.chunkLengthSchedule,
      enableSsmlParsing: opts.enableSsmlParsing ?? false,
      enableLogging: opts.enableLogging ?? true,
      inactivityTimeout: opts.inactivityTimeout ?? WS_INACTIVITY_TIMEOUT,
      syncAlignment: opts.syncAlignment ?? true,
      applyTextNormalization: opts.applyTextNormalization ?? 'auto',
      applyLanguageTextNormalization: opts.applyLanguageTextNormalization,
      preferredAlignment: opts.preferredAlignment ?? 'normalized',
      autoMode,
      pronunciationDictionaryLocators: opts.pronunciationDictionaryLocators,
    };
    this.#warnIfModelIgnoresOptions();
  }

  #warnIfModelIgnoresOptions(): void {
    if (
      this.#opts.voiceSettings?.clone_strength !== undefined &&
      !supportsCloneStrength(this.#opts.model)
    ) {
      this.#logger.warn(
        { model: this.#opts.model },
        'voiceSettings.clone_strength is not supported by this model; ignoring',
      );
    }

    if (!isDialogueModel(this.#opts.model)) return;
    const ignored: string[] = [];
    if (this.#opts.chunkLengthSchedule !== undefined) ignored.push('chunkLengthSchedule');
    if (this.#opts.streamingLatency !== undefined) ignored.push('streamingLatency');
    if (this.#opts.enableSsmlParsing) ignored.push('enableSsmlParsing');
    if (this.#opts.applyLanguageTextNormalization !== undefined) {
      ignored.push('applyLanguageTextNormalization');
    }
    if (this.#opts.voiceSettings) {
      for (const key of Object.keys(stripUndefined(this.#opts.voiceSettings))) {
        if (!DIALOGUE_VOICE_SETTINGS_FIELDS.has(key as keyof VoiceSettings)) {
          ignored.push(`voiceSettings.${key}`);
        }
      }
    }
    if (ignored.length > 0) {
      this.#logger.warn(
        { model: this.#opts.model, ignoredOptions: ignored },
        'ElevenLabs text-to-dialogue does not support these options; ignoring them',
      );
    }
  }

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    return 'ElevenLabs';
  }

  async listVoices(): Promise<Voice[]> {
    const response = await fetch(`${this.#opts.baseURL}/voices`, {
      headers: { [AUTHORIZATION_HEADER]: this.#opts.apiKey },
    });
    const data = (await response.json()) as {
      voices: { voice_id: string; name: string; category: string }[];
    };
    return data.voices.map((v) => ({
      id: v.voice_id,
      name: v.name,
      category: v.category,
    }));
  }

  updateOptions(opts: {
    voiceId?: string;
    voiceSettings?: VoiceSettings;
    model?: TTSModels | string;
    language?: string;
    pronunciationDictionaryLocators?: PronunciationDictionaryLocator[];
  }): void {
    let changed = false;

    if (opts.model !== undefined && opts.model !== this.#opts.model) {
      this.#opts.model = opts.model;
      changed = true;
    }

    if (opts.voiceId !== undefined && opts.voiceId !== this.#opts.voiceId) {
      this.#opts.voiceId = opts.voiceId;
      changed = true;
    }

    if (opts.voiceSettings !== undefined) {
      this.#opts.voiceSettings = opts.voiceSettings;
      changed = true;
    }

    if (opts.language !== undefined && opts.language !== this.#opts.language) {
      this.#opts.language = normalizeLanguage(opts.language);
      changed = true;
    }

    if (opts.pronunciationDictionaryLocators !== undefined) {
      this.#opts.pronunciationDictionaryLocators = opts.pronunciationDictionaryLocators;
      changed = true;
    }

    if (opts.model !== undefined || opts.voiceSettings !== undefined) {
      this.#warnIfModelIgnoresOptions();
    }

    if (changed && this.#currentConnection) {
      this.#currentConnection.markNonCurrent();
      this.#currentConnection = null;
    }
  }

  async currentConnection(): Promise<Connection> {
    const unlock = await this.#connectionLock.lock();
    try {
      if (
        this.#currentConnection &&
        this.#currentConnection.isCurrent &&
        !this.#currentConnection.closed
      ) {
        return this.#currentConnection;
      }

      const conn = new Connection({ ...this.#opts });
      await conn.connect();
      this.#currentConnection = conn;
      return conn;
    } finally {
      unlock();
    }
  }

  override prewarm(): void {
    if (this.#prewarmController) return;
    const controller = new AbortController();
    this.#prewarmController = controller;
    void this.#runPrewarm(controller.signal).finally(() => {
      if (this.#prewarmController === controller) this.#prewarmController = null;
    });
  }

  async #runPrewarm(signal: AbortSignal): Promise<void> {
    let retryDelay = 1_000;
    while (!signal.aborted) {
      try {
        const conn = await this.currentConnection();
        retryDelay = 1_000;
        if (signal.aborted) {
          await conn.close();
          return;
        }
        if (!isDialogueModel(this.#opts.model)) return;

        // Retired dialogue sockets are replaced so the next turn still gets a warm connection.
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          signal.addEventListener('abort', onAbort, { once: true });
          void conn.waitUntilClosed().finally(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      } catch (error) {
        if (error instanceof APIStatusError && !error.retryable) {
          this.#logger.warn({ error }, 'elevenlabs prewarm stopped after non-retryable API error');
          return;
        }
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, retryDelay);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        retryDelay = Math.min(retryDelay * 2, 30_000);
      }
    }
  }

  synthesize(text: string): ChunkedStream {
    return new ChunkedStream(this, text, { ...this.#opts });
  }

  stream(options?: { connOptions?: APIConnectOptions }): SynthesizeStream {
    const stream = new SynthesizeStream(this, { ...this.#opts }, options?.connOptions);
    this.#streams.add(stream);
    return stream;
  }

  async close(): Promise<void> {
    this.#prewarmController?.abort();
    this.#prewarmController = null;

    for (const stream of this.#streams) {
      stream.close();
    }
    this.#streams.clear();

    if (this.#currentConnection) {
      await this.#currentConnection.close();
      this.#currentConnection = null;
    }
  }
}

export class ChunkedStream extends tts.ChunkedStream {
  #tts: TTS;
  #opts: ResolvedTTSOptions;
  #logger = log();

  label = 'elevenlabs.ChunkedStream';

  constructor(tts: TTS, text: string, opts: ResolvedTTSOptions) {
    super(text, tts);
    this.#tts = tts;
    this.#opts = opts;
  }

  protected async run(): Promise<void> {
    const voiceSettings = voiceSettingsPayload(this.#opts);
    const extraParams: Record<string, string | boolean> = {};
    if (this.#opts.language) {
      extraParams.language_code = getBaseLanguage(this.#opts.language);
    }
    if (this.#opts.applyLanguageTextNormalization !== undefined) {
      extraParams.apply_language_text_normalization = this.#opts.applyLanguageTextNormalization;
    }

    const requestId = shortuuid();
    const bstream = new AudioByteStream(this.#opts.sampleRate, 1);

    try {
      const dialogue = isDialogueModel(this.#opts.model);
      const settings = dialogueVoiceSettings(this.#opts);
      const body = dialogue
        ? {
            inputs: [{ text: this.inputText, voice_id: this.#opts.voiceId }],
            model_id: this.#opts.model,
            apply_text_normalization: this.#opts.applyTextNormalization,
            ...(settings ? { settings } : {}),
            ...(this.#opts.language ? { language_code: getBaseLanguage(this.#opts.language) } : {}),
            ...(this.#opts.pronunciationDictionaryLocators
              ? {
                  pronunciation_dictionary_locators: pronunciationDictionaryLocators(this.#opts),
                }
              : {}),
          }
        : {
            text: this.inputText,
            model_id: this.#opts.model,
            voice_settings: voiceSettings,
            apply_text_normalization: this.#opts.applyTextNormalization,
            ...extraParams,
          };
      const response = await fetch(
        dialogue ? dialogueSynthesizeUrl(this.#opts) : synthesizeUrl(this.#opts),
        {
          method: 'POST',
          headers: {
            [AUTHORIZATION_HEADER]: this.#opts.apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: this.abortSignal,
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new APIStatusError({
          message: `ElevenLabs API error: ${errorText}`,
          options: { statusCode: response.status },
        });
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.startsWith('audio/')) {
        const content = await response.text();
        throw new APIError(`ElevenLabs returned non-audio data: ${content}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new APIError('No response body');
      }

      let lastFrame: AudioFrame | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        for (const frame of bstream.write(value)) {
          if (lastFrame) {
            this.queue.put({ requestId, segmentId: requestId, frame: lastFrame, final: false });
          }
          lastFrame = frame;
        }
      }

      // Flush remaining data
      for (const frame of bstream.flush()) {
        if (lastFrame) {
          this.queue.put({ requestId, segmentId: requestId, frame: lastFrame, final: false });
        }
        lastFrame = frame;
      }

      if (lastFrame) {
        this.queue.put({ requestId, segmentId: requestId, frame: lastFrame, final: true });
      }
    } catch (e) {
      if (e instanceof APIError) {
        throw e;
      }
      if (e instanceof Error && e.name === 'AbortError') {
        return;
      }
      throw new APIConnectionError({ message: `Connection error: ${e}` });
    }
  }
}

export class SynthesizeStream extends tts.SynthesizeStream {
  #tts: TTS;
  #opts: ResolvedTTSOptions;
  readonly #contextId: string;
  #contextRegistered = false;
  #logger = log();
  #audioQueue: Buffer[] = [];
  #timedTranscriptQueue: TimedString[] = [];
  #streamDone = false;

  label = 'elevenlabs.SynthesizeStream';

  constructor(tts: TTS, opts: ResolvedTTSOptions, connOptions?: APIConnectOptions) {
    super(tts, connOptions);
    this.#tts = tts;
    this.#opts = opts;
    this.#contextId = shortuuid();
  }

  get contextId(): string {
    return this.#contextId;
  }

  pushAudio(data: Buffer): void {
    // Don't push if stream is closed/aborted
    if (this.closed || this.abortController.signal.aborted) {
      return;
    }
    this.#audioQueue.push(data);
  }

  pushTimedTranscript(timedWords: TimedString[]): void {
    this.#timedTranscriptQueue.push(...timedWords);
  }

  markDone(): void {
    this.#streamDone = true;
  }

  protected async run(): Promise<void> {
    if (this.abortSignal.aborted) return;

    this.#audioQueue.length = 0;
    this.#timedTranscriptQueue.length = 0;
    this.#streamDone = false;

    const requestId = this.#contextId;
    const segmentId = this.#contextId;
    let connection: Connection;
    try {
      connection = await this.#tts.currentConnection();
    } catch (e) {
      throw new APIConnectionError({ message: 'could not connect to ElevenLabs' });
    }

    if (this.abortSignal.aborted) return;

    // Keep audio correlated with the public stream ID while isolating each provider context.
    const contextId = this.#contextRegistered ? shortuuid() : this.#contextId;
    this.#contextRegistered = true;
    const sentTokenizerStream = this.#opts.wordTokenizer.stream();
    const bstream = new AudioByteStream(this.#opts.sampleRate, 1);

    // Set once this attempt failed or was interrupted: nothing more may be sent for its context.
    let stopped = false;
    let waiterReject: ((reason: Error) => void) | undefined;
    const waiterPromise = new Promise<void>((resolve, reject) => {
      waiterReject = reject;
      connection.registerStream(
        contextId,
        this,
        { resolve, reject },
        this.connOptions.timeoutMs,
        () => {
          stopped = true;
          this.#streamDone = true;
          sentTokenizerStream.close();
          if (!this.input.closed) this.input.close();
        },
      );
    });
    let contextClosed = false;

    const closeContext = (suppressErrors = false) => {
      if (contextClosed) {
        return;
      }

      if (suppressErrors) {
        contextClosed = true;
        try {
          connection.closeContext(contextId);
        } catch {
          // The connection may already be closed during cancellation.
        }
        return;
      }

      connection.closeContext(contextId);
      contextClosed = true;
    };

    // Handle abort - reject the waiter so Promise.all can complete
    const abortHandler = () => {
      if (waiterReject) {
        waiterReject(new Error('Stream aborted'));
      }
    };
    this.abortController.signal.addEventListener('abort', abortHandler, { once: true });

    const inputTask = async () => {
      for await (const data of this.input) {
        if (this.abortController.signal.aborted) break;
        if (data === SynthesizeStream.FLUSH_SENTINEL) {
          sentTokenizerStream.flush();
          continue;
        }
        sentTokenizerStream.pushText(data);
      }
      sentTokenizerStream.endInput();
    };

    const sentenceStreamTask = async () => {
      const flushOnChunk =
        this.#opts.wordTokenizer instanceof tokenize.SentenceTokenizer && this.#opts.autoMode;

      let xmlContent: string[] = [];

      for await (const data of sentTokenizerStream) {
        if (this.abortController.signal.aborted) break;

        let text = data.token;
        const xmlStartTokens = ['<phoneme', '<break'];
        const xmlEndTokens = ['</phoneme>', '/>'];

        if (
          (this.#opts.enableSsmlParsing &&
            xmlStartTokens.some((start) => text.startsWith(start))) ||
          xmlContent.length > 0
        ) {
          xmlContent.push(text);

          if (xmlEndTokens.some((end) => text.includes(end))) {
            text = xmlContent.join(' ');
            xmlContent = [];
          } else {
            continue;
          }
        }

        if (stopped) return;
        const formattedText = `${text} `; // must always end with a space
        this.markStarted();
        connection.sendContent({
          contextId,
          text: formattedText,
          flush: flushOnChunk,
        });
      }

      if (xmlContent.length > 0) {
        this.#logger.warn('ElevenLabs stream ended with incomplete xml content');
      }

      if (stopped || contextClosed || this.abortSignal.aborted) return;
      // Send final empty text to signal end of input
      connection.sendContent({ contextId, text: '', flush: true });
      closeContext();
    };

    const audioProcessTask = async () => {
      let lastFrame: AudioFrame | undefined;
      let pendingTimedTranscripts: TimedString[] = [];

      const sendLastFrame = (final: boolean) => {
        if (lastFrame) {
          // Include timedTranscripts with the audio frame
          this.queue.put({
            requestId,
            segmentId,
            providerRequestId: contextId,
            frame: lastFrame,
            final,
            timedTranscripts:
              pendingTimedTranscripts.length > 0 ? pendingTimedTranscripts : undefined,
          });
          lastFrame = undefined;
          pendingTimedTranscripts = [];
        }
      };

      while (!this.abortController.signal.aborted) {
        // Drain timed transcript queue
        while (this.#timedTranscriptQueue.length > 0) {
          pendingTimedTranscripts.push(this.#timedTranscriptQueue.shift()!);
        }

        // Process audio queue
        while (this.#audioQueue.length > 0) {
          const audioData = this.#audioQueue.shift()!;
          for (const frame of bstream.write(audioData)) {
            sendLastFrame(false);
            lastFrame = frame;
          }
        }

        // Exit when stream is done and queue is empty
        if (this.#streamDone && this.#audioQueue.length === 0) {
          break;
        }

        // Small delay to avoid busy waiting
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // Drain any remaining timed transcripts
      while (this.#timedTranscriptQueue.length > 0) {
        pendingTimedTranscripts.push(this.#timedTranscriptQueue.shift()!);
      }

      // Flush remaining
      for (const frame of bstream.flush()) {
        sendLastFrame(false);
        lastFrame = frame;
      }

      sendLastFrame(true);
    };

    const tasks = [inputTask(), sentenceStreamTask(), audioProcessTask(), waiterPromise];
    try {
      await Promise.all(tasks);
    } catch (e) {
      stopped = true;
      // cancelContext sends the only close this context still needs.
      contextClosed = true;
      if (!this.input.closed) this.input.close();
      sentTokenizerStream.close();
      this.#streamDone = true;
      connection.cancelContext(contextId, e instanceof Error ? e : new Error(String(e)));
      await Promise.allSettled(tasks);

      // If aborted, this is a normal termination - don't throw
      if (this.abortController.signal.aborted) {
        return;
      }

      if (e instanceof APIError) {
        throw e;
      }
      throw new APIStatusError({ message: 'Could not synthesize' });
    } finally {
      connection.unregisterStream(contextId);
      closeContext(true);
      sentTokenizerStream.close();
      // Clean up abort listener
      this.abortController.signal.removeEventListener('abort', abortHandler);
    }
  }

  close(): void {
    // Clear audio buffers to prevent memory leak
    this.#audioQueue.length = 0;
    this.#timedTranscriptQueue.length = 0;
    this.#streamDone = true;
    super.close();
  }
}
