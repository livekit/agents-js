// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APITimeoutError,
  type AudioBuffer,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  asLanguageCode,
  createTimedString,
  getBaseLanguage,
  log,
  mergeFrames,
  shortuuid,
  stt,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import type { WebSocket } from 'ws';
import {
  DEFAULT_BASE_URL,
  authHeaders,
  connectWebSocket,
  safeCloseWebSocket,
  statusError,
  toBuffer,
  toRetryableConnectionError,
} from './connection.js';
import type { STTExpect, STTLanguages, STTScripts } from './models.js';

const MODEL = 'vartaloop-stt';
// Speech-to-text is in alpha and has keys of its own; the account's key is the fallback.
const API_KEY_ENVS = ['VARTALOOP_STT_API_KEY', 'VARTALOOP_API_KEY'];
const LANGUAGES: readonly string[] = ['hi', 'en', 'auto'];
const SCRIPTS: readonly string[] = ['native', 'roman', 'deva'];
const EXPECTS: readonly string[] = ['free', 'digits', 'amount', 'date', 'time'];

// A connection that gives no sign of life for one to two of these periods is dead. The server
// answers the ping sent in each of them.
const HEARTBEAT_MS = 5_000;
// The most audio kept to be sent again if the connection breaks: all of it while the user speaks,
// otherwise a little more than it takes to notice that the connection is dead.
const REPLAY_SPEECH_MS = 30_000;
const REPLAY_QUIET_MS = 2 * HEARTBEAT_MS + 2_000;
// How long the last final may take once the input has ended.
const FINAL_RESPONSE_TIMEOUT_MS = 10_000;
const USAGE_INTERVAL_MS = 5_000;
// Wall-time ceiling for one recording (at most 2 minutes of audio).
const HTTP_TOTAL_TIMEOUT_MS = 60_000;
// Close codes that say the request itself is wrong: the same one would be refused again.
const FINAL_CLOSE_CODES: readonly number[] = [1002, 1003, 1007, 1008, 1009, 1010];

const FINALIZE = JSON.stringify({ type: 'finalize' });
const END = JSON.stringify({ type: 'end' });

/** Options of the Vartaloop STT. */
export interface STTOptions {
  /**
   * `hi` for Hindi and Hinglish, English words included, `en` for English, `auto` for callers who
   * may speak either.
   * @defaultValue 'hi'
   */
  language: STTLanguages | string;
  /**
   * How the transcript is written: `native` (Hindi in Devanagari and English in Latin letters),
   * `roman` or `deva`.
   * @defaultValue 'native'
   */
  script: STTScripts | string;
  /**
   * Emit interim transcripts.
   * @defaultValue true
   */
  interimResults: boolean;
  /**
   * The pause, in milliseconds, after which the server ends an utterance and sends its final
   * transcript. At 160 the text is there early and the session's turn detection still decides when
   * to answer. Use a longer pause with `turnDetection: 'stt'`, and 0 with
   * `turnDetection: 'manual'`: the session then flushes the stream at the end of a turn.
   * @defaultValue 160
   */
  endpointingMs: number;
  /**
   * What the user is asked for, which decides how numbers are written: `digits` (phone numbers,
   * codes), `amount`, `date`, `time` or `free`. {@link STT.updateOptions} changes it in the middle
   * of a call.
   * @defaultValue 'free'
   */
  expect: STTExpect | string;
  /**
   * Keep numbers as words.
   * @defaultValue false
   */
  verbatim: boolean;
  /**
   * The Vartaloop API key. Read from `VARTALOOP_STT_API_KEY`, then from `VARTALOOP_API_KEY`, when
   * not given.
   */
  apiKey?: string;
  /**
   * The API base URL.
   * @defaultValue 'https://api.vartaloop.ai'
   */
  baseUrl: string;
}

const defaultSTTOptions: STTOptions = {
  language: 'hi',
  script: 'native',
  interimResults: true,
  endpointingMs: 160,
  expect: 'free',
  verbatim: false,
  baseUrl: DEFAULT_BASE_URL,
};

/** The server's name for `language`: a region (`hi-IN`) makes no difference to it. */
const serverLanguage = (language: string): string => {
  const code = ['auto', 'multi'].includes(language) ? 'auto' : getBaseLanguage(language);
  if (!LANGUAGES.includes(code)) {
    // the server does not refuse it, and may answer with empty transcripts
    log().warn(
      `language '${language}' is not one of ${LANGUAGES.join(', ')}, Vartaloop may not recognize it`,
    );
  }
  return code;
};

const resolveOptions = (current: STTOptions, changes: Partial<STTOptions>): STTOptions => {
  const given = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
  const opts: STTOptions = { ...current, ...given };
  if (given.language !== undefined) opts.language = serverLanguage(opts.language);
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  if (!opts.apiKey) {
    throw new Error(
      `Vartaloop API key is required, whether as an argument or as $${API_KEY_ENVS.join(' or $')}`,
    );
  }
  if (!SCRIPTS.includes(opts.script)) {
    throw new Error(`script must be one of ${SCRIPTS.join(', ')}`);
  }
  if (!EXPECTS.includes(opts.expect)) {
    throw new Error(`expect must be one of ${EXPECTS.join(', ')}`);
  }
  if (!(opts.endpointingMs >= 0)) {
    throw new Error('endpointingMs must be 0 (off) or more');
  }
  return opts;
};

/**
 * Whether the session should flush the stream at the end of a turn. Its flush comes after the turn
 * detector, when the user may be speaking again, and would cut that word in two: only if nothing
 * else ends an utterance.
 */
const needsFlush = (opts: STTOptions): boolean => opts.endpointingMs === 0;

/** Whether a connection opened with `a` serves `b`: `expect` has a message of its own. */
const sameConnection = (a: STTOptions, b: STTOptions): boolean =>
  (Object.keys({ ...a, ...b }) as (keyof STTOptions)[]).every(
    (key) => a[key] === b[key] || key === 'expect' || key === 'interimResults',
  );

/** The settings both endpoints take; only what differs from the server's defaults. */
const query = (opts: STTOptions): URLSearchParams => {
  const params = new URLSearchParams({ language: opts.language });
  if (opts.script !== 'native') params.set('script', opts.script);
  if (opts.expect !== 'free') params.set('expect', opts.expect);
  if (opts.verbatim) params.set('verbatim', 'true');
  return params;
};

/** What the server hears; times are in milliseconds from the connection's first audio. */
interface Transcript {
  text?: string;
  /** The words as they were said, Hindi always in Devanagari. */
  spoken?: string;
  confidence?: number;
  words?: { word: string; start_ms: number; end_ms: number; confidence?: number }[];
  start_ms: number;
  end_ms: number;
  /** When the voice ended, if a pause ended the utterance. */
  speech_end_ms?: number;
  /** Whether this answers a finalize or the end of the input. */
  from_finalize?: boolean;
}

type ServerEvent =
  | { type: 'ready' }
  | { type: 'speech_started'; start_ms: number }
  | ({ type: 'partial' | 'final' } & Transcript)
  | { type: 'error'; status?: number; error?: string };

/**
 * Speech-to-text over the Vartaloop API: Hindi, Hinglish and English.
 *
 * @remarks
 * `stream()` keeps one WebSocket (`WS /v1/stt/stream`) per conversation: audio goes in as it comes
 * from the room, interim transcripts come back while the user speaks and a final one at every
 * pause. `recognize()` sends one recording to `POST /v1/stt`.
 */
export class STT extends stt.STT {
  #opts: STTOptions;
  #streams = new Set<WeakRef<SpeechStream>>();
  label = 'vartaloop.STT';

  get model(): string {
    return MODEL;
  }

  get provider(): string {
    return 'Vartaloop';
  }

  /**
   * Create a new instance of Vartaloop STT.
   *
   * @remarks
   * `apiKey` must be set to your Vartaloop API key, either using the argument or by setting the
   * `VARTALOOP_STT_API_KEY` or `VARTALOOP_API_KEY` environment variable.
   */
  constructor(opts: Partial<STTOptions> = {}) {
    const apiKey = API_KEY_ENVS.map((name) => process.env[name]).find(Boolean);
    const resolved = resolveOptions({ ...defaultSTTOptions, apiKey }, opts);
    super({
      streaming: true,
      interimResults: resolved.interimResults,
      alignedTranscript: 'word',
      manualFlush: needsFlush(resolved),
    });
    this.#opts = resolved;
  }

  /**
   * Update the STT options, also of the open streams.
   *
   * @remarks
   * `expect` and `interimResults` apply at once. The others open a new connection, which takes over
   * the utterance in progress.
   */
  updateOptions(opts: Partial<STTOptions>) {
    this.#opts = resolveOptions(this.#opts, opts);
    this.updateCapabilities({
      interimResults: this.#opts.interimResults,
      manualFlush: needsFlush(this.#opts),
    });
    for (const ref of this.#streams) {
      const stream = ref.deref();
      if (stream) {
        stream._updateOptions(this.#opts);
      } else {
        this.#streams.delete(ref);
      }
    }
  }

  async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent> {
    const frame = mergeFrames(buffer);
    const opts = this.#opts;
    const timeout = AbortSignal.timeout(HTTP_TOTAL_TIMEOUT_MS);
    let transcript: Transcript;
    try {
      const response = await fetch(`${opts.baseUrl}/v1/stt?${query(opts)}`, {
        method: 'POST',
        headers: { ...authHeaders(opts.apiKey!), 'Content-Type': 'audio/wav' },
        body: toWav(monoPcm(frame), frame.sampleRate),
        signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
      });
      if (!response.ok) throw sttError(response.status, await response.text());
      transcript = (await response.json()) as Transcript;
    } catch (e) {
      if (e instanceof APIError || abortSignal?.aborted) throw e;
      if (timeout.aborted) {
        throw new APITimeoutError({ message: 'Vartaloop STT request timed out' });
      }
      throw toRetryableConnectionError(e);
    }
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      alternatives: [toSpeechData(transcript, opts.language, 0)],
    };
  }

  stream(options?: { connOptions?: APIConnectOptions }): SpeechStream {
    const stream = new SpeechStream(this, this.#opts, options?.connOptions);
    this.#streams.add(new WeakRef(stream));
    return stream;
  }

  override async close(): Promise<void> {
    for (const ref of this.#streams) {
      ref.deref()?.close();
    }
    this.#streams.clear();
  }
}

/**
 * One conversation over `WS /v1/stt/stream`.
 *
 * @remarks
 * The server ends an utterance by itself after `endpointingMs` of silence; a flush asks for what is
 * still open (`finalize`). Nothing is lost when the connection breaks or is replaced: the audio
 * that no final has covered yet is sent again on the next one.
 */
export class SpeechStream extends stt.SpeechStream {
  label = 'vartaloop.SpeechStream';
  #opts: STTOptions;
  #connectTimeoutMs: number;
  #requestId = shortuuid();
  #speaking = false;
  #finalizing = false; // a finalize is waiting for its final
  #unreportedMs = 0;

  #sampleRate = 0; // known from the first frame
  // Audio without a final, and where it starts on the connection's clock.
  #openAudio: Buffer[] = [];
  #openBytes = 0;
  #openFromMs = 0;
  // The connection's first sample on the stream's clock, and that clock on the session's.
  #connectionMs = 0;
  #timeOffset?: number;

  // The connection in use: send it a message, or replace it.
  #sendNow?: (message: string) => void;
  #reconnect?: () => void;

  constructor(stt: STT, opts: STTOptions, connOptions?: APIConnectOptions) {
    // No sample rate: the audio is sent at the rate it comes in and the server resamples it. A
    // resampler on this side holds back 20 to 40 ms of the newest audio, at 8 kHz over 100.
    super(stt, undefined, connOptions);
    this.#opts = opts;
    this.#connectTimeoutMs = (connOptions ?? DEFAULT_API_CONNECT_OPTIONS).timeoutMs;
  }

  /** @internal */
  _updateOptions(opts: STTOptions) {
    const before = this.#opts;
    this.#opts = opts;
    this.#applyOptions(before);
  }

  /** Bring a connection that was opened with the options `from` up to the current ones. */
  #applyOptions(from: STTOptions) {
    const { expect } = this.#opts;
    if (expect !== from.expect) this.#sendNow?.(JSON.stringify({ type: 'expect', expect }));
    if (!sameConnection(this.#opts, from)) this.#reconnect?.();
  }

  protected async run(): Promise<void> {
    // The audio has no gaps, whatever happens to a connection: the time a retry takes, which the
    // base class adds to the offset, passes in the input queue and is not ours to add again.
    this.#timeOffset ??= this.startTimeOffset;
    let reconnect = true;
    while (reconnect && !this.abortSignal.aborted) {
      // the next connection's clock starts with the audio that is still open
      this.#connectionMs += this.#openFromMs;
      this.#openFromMs = 0;
      const opts = this.#opts;
      const ws = await this.#connect(opts);
      try {
        reconnect = await this.#talk(ws, opts);
      } finally {
        this.#reportUsage();
        safeCloseWebSocket(ws);
      }
    }
  }

  async #connect(opts: STTOptions): Promise<WebSocket> {
    const params = query(opts);
    if (opts.endpointingMs) params.set('endpointing', String(opts.endpointingMs));
    try {
      return await connectWebSocket({
        url: `${opts.baseUrl.replace(/^http/, 'ws')}/v1/stt/stream?${params}`,
        headers: authHeaders(opts.apiKey!),
        timeoutMs: this.#connectTimeoutMs,
        abortSignal: this.abortSignal,
      });
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      throw status === 401 ? sttError(status, '') : e;
    }
  }

  /** One connection, until the input ends (false) or another connection is wanted (true). */
  async #talk(ws: WebSocket, opts: STTOptions): Promise<boolean> {
    const outcome = new Future<boolean>();
    const settle = (result: boolean | Error) => {
      if (outcome.done) return;
      if (result instanceof Error) {
        outcome.reject(result instanceof APIError ? result : toRetryableConnectionError(result));
      } else {
        outcome.resolve(result);
      }
    };
    let ended = false;
    let alive = true;
    const isAlive = () => {
      alive = true;
    };

    const onMessage = (data: Parameters<typeof toBuffer>[0], isBinary: boolean) => {
      alive = true;
      if (isBinary || outcome.done) return;
      try {
        this.#onEvent(JSON.parse(toBuffer(data).toString('utf8')) as ServerEvent);
      } catch (e) {
        settle(e as Error);
      }
    };
    const onClose = (code: number) => {
      if (ended && !this.#finalizing) {
        settle(false);
        return;
      }
      settle(
        new APIConnectionError({
          message: `Vartaloop closed the connection (code ${code})`,
          options: { retryable: !FINAL_CLOSE_CODES.includes(code) },
        }),
      );
    };
    ws.on('message', onMessage);
    ws.on('ping', isAlive);
    ws.on('pong', isAlive);
    ws.on('error', settle);
    ws.on('close', onClose);
    const onAbort = () => settle(false);
    this.abortSignal.addEventListener('abort', onAbort, { once: true });

    const heartbeat = setInterval(() => {
      if (!alive) {
        settle(new APIConnectionError({ message: 'Vartaloop stopped answering' }));
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, HEARTBEAT_MS);
    let lastFinal: NodeJS.Timeout | undefined;

    this.#sendNow = (message) => ws.send(message);
    this.#reconnect = () => settle(true);
    this.#applyOptions(opts); // what was changed while this connection was being opened

    const sender = new AbortController();
    const sending = this.#sendAudio(ws, sender.signal)
      .then((finished) => {
        if (!finished) return;
        // the server answers with the last final and closes
        ended = true;
        this.#finalizing = true;
        ws.send(END);
        lastFinal = setTimeout(
          () => settle(new APITimeoutError({ message: 'Vartaloop did not send the last final' })),
          FINAL_RESPONSE_TIMEOUT_MS,
        );
      })
      .catch(settle);

    try {
      return await outcome.await;
    } finally {
      this.#sendNow = undefined;
      this.#reconnect = undefined;
      clearInterval(heartbeat);
      sender.abort();
      await sending;
      clearTimeout(lastFinal);
      this.abortSignal.removeEventListener('abort', onAbort);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    }
  }

  /** Send the input until it ends (true) or `signal` stops it (false). */
  async #sendAudio(ws: WebSocket, signal: AbortSignal): Promise<boolean> {
    let formatSent = false;
    const send = (pcm: Buffer) => {
      if (!formatSent) {
        ws.send(JSON.stringify({ type: 'start', format: `audio/l16;rate=${this.#sampleRate}` }));
        formatSent = true;
      }
      ws.send(pcm);
      this.#unreportedMs += this.#durationMs(pcm.length);
      if (this.#unreportedMs >= USAGE_INTERVAL_MS) this.#reportUsage();
    };

    // what the previous connection left open
    if (this.#openBytes) send(Buffer.concat(this.#openAudio));
    if (this.#finalizing) ws.send(FINALIZE);

    while (!signal.aborted) {
      let next: Awaited<ReturnType<typeof this.input.next>>;
      try {
        // A cancelled read leaves the next frame in the queue for the next connection.
        next = await this.input.next({ signal });
      } catch (e) {
        if (signal.aborted) return false;
        throw e;
      }
      if (next.done) return true;
      // noted before it is sent, so that nothing is lost if this connection ends here
      if (next.value === SpeechStream.FLUSH_SENTINEL) {
        this.#finalizing = true;
        ws.send(FINALIZE);
      } else {
        const frame = next.value as AudioFrame;
        this.#sampleRate = frame.sampleRate;
        const pcm = monoPcm(frame);
        this.#keep(pcm);
        send(pcm);
      }
    }
    return false;
  }

  #onEvent(event: ServerEvent) {
    switch (event.type) {
      case 'error':
        throw sttError(event.status ?? 500, event.error ?? 'unknown error');

      case 'speech_started':
        this.markProviderProgress();
        this.#startSpeaking();
        break;

      case 'partial':
        if (!event.text) return;
        this.markProviderProgress();
        // without endpointing the first words are the first sign of speech
        this.#startSpeaking();
        if (this.#opts.interimResults) {
          this.#put({
            type: stt.SpeechEventType.INTERIM_TRANSCRIPT,
            alternatives: [this.#speechData(event)],
          });
        }
        break;

      case 'final': {
        this.markProviderProgress();
        this.#forget(this.#bytes(event.end_ms - this.#openFromMs));
        if (event.from_finalize) this.#finalizing = false;
        const data = this.#speechData(event);
        // A flush is answered also when nothing was left to say, since committing a turn waits for
        // the answer. Once the input has ended nobody does.
        if (data.text || (event.from_finalize && !this.input.closed)) {
          this.#put({ type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [data] });
        }
        if (this.#speaking) {
          this.#speaking = false;
          // with the time the voice ended, from which the session counts its delays
          this.#put({ type: stt.SpeechEventType.END_OF_SPEECH, alternatives: [data] });
        }
        break;
      }
    }
  }

  #speechData(transcript: Transcript): stt.SpeechData {
    const offset = this.#timeOffset! + this.#connectionMs / 1000;
    return toSpeechData(transcript, this.#opts.language, offset);
  }

  #startSpeaking() {
    if (this.#speaking) return;
    this.#speaking = true;
    this.#put({ type: stt.SpeechEventType.START_OF_SPEECH });
  }

  #put(event: stt.SpeechEvent) {
    if (!this.queue.closed) this.queue.put({ requestId: this.#requestId, ...event });
  }

  #reportUsage() {
    if (!this.#unreportedMs) return;
    this.#put({
      type: stt.SpeechEventType.RECOGNITION_USAGE,
      recognitionUsage: { audioDuration: this.#unreportedMs / 1000 },
    });
    this.#unreportedMs = 0;
  }

  #durationMs(bytes: number): number {
    return this.#sampleRate ? (bytes / 2 / this.#sampleRate) * 1000 : 0;
  }

  /** The bytes of `ms` of audio, in whole samples. */
  #bytes(ms: number): number {
    return 2 * Math.floor((ms / 1000) * this.#sampleRate);
  }

  #keep(pcm: Buffer) {
    this.#openAudio.push(pcm);
    this.#openBytes += pcm.length;
    this.#forget(
      this.#openBytes - this.#bytes(this.#speaking ? REPLAY_SPEECH_MS : REPLAY_QUIET_MS),
    );
  }

  #forget(bytes: number) {
    let left = Math.min(bytes, this.#openBytes);
    if (left <= 0) return;
    this.#openBytes -= left;
    this.#openFromMs += this.#durationMs(left);
    while (left > 0) {
      const first = this.#openAudio[0]!;
      if (first.length > left) {
        this.#openAudio[0] = first.subarray(left);
        return;
      }
      this.#openAudio.shift();
      left -= first.length;
    }
  }
}

/** `offset`, in seconds, puts the server's clock on the session's. */
const toSpeechData = (t: Transcript, language: string, offset: number): stt.SpeechData => {
  if (language === 'auto') {
    // the server does not name the language it heard; it writes Hindi in Devanagari
    language = !t.spoken || /[\u0900-\u097f]/.test(t.spoken) ? 'hi' : 'en';
  }
  const seconds = (ms: number | undefined) => (ms === undefined ? 0 : ms / 1000 + offset);
  const words = t.words?.length ? t.words : undefined;
  return {
    language: asLanguageCode(language),
    text: t.text ?? '',
    startTime: seconds(words?.[0]!.start_ms),
    // where the voice ended, if a pause ended the utterance, is exact; the end of a word is not
    endTime: seconds(t.speech_end_ms ?? words?.at(-1)!.end_ms),
    confidence: t.confidence ?? 0,
    words: words?.map((w) =>
      createTimedString({
        text: w.word,
        startTime: seconds(w.start_ms),
        endTime: seconds(w.end_ms),
        confidence: w.confidence,
        startTimeOffset: offset,
      }),
    ),
  };
};

const sttError = (status: number, message: string) =>
  statusError(
    status,
    status === 401 ? 'the API key was refused (speech-to-text may need a key of its own)' : message,
    { requestId: null },
  );

/** The samples of `frame` as 16-bit mono PCM. */
const monoPcm = ({ data, channels }: AudioFrame): Buffer => {
  if (channels > 1) {
    const mono = new Int16Array(data.length / channels);
    for (let i = 0; i < mono.length; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += data[i * channels + c]!;
      mono[i] = Math.round(sum / channels);
    }
    data = mono;
  }
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
};

/** 16-bit mono PCM with a WAV header. */
const toWav = (pcm: Buffer, sampleRate: number) => {
  const wav = new Uint8Array(44 + pcm.length);
  const header = Buffer.from(wav.buffer, 0, 44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // channels
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  wav.set(pcm, 44);
  return wav;
};
