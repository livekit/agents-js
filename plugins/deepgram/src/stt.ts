// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  type AudioBuffer,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  Future,
  Task,
  createTimedString,
  getBaseLanguage,
  log,
  mergeFrames,
  normalizeLanguage,
  stt,
  waitForAbort,
  waitForWebSocketOpen,
  waitUntilAborted,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { WebSocket } from 'ws';
import {
  HEARTBEAT_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  PeriodicCollector,
  startWebSocketHeartbeat,
} from './_utils.js';
import type { STTLanguages, STTModels } from './models.js';

export interface STTOptions {
  apiKey?: string;
  language?: STTLanguages | string;
  /**
   * Languages to bias recognition toward, sent as the repeatable `language_hint` parameter on the
   * streaming connection. Deepgram applies the hint only to `nova-3` / `nova-3-general` in
   * `language: 'multi'` mode; on any other model or language it is kept here but left off the
   * wire, with one warning.
   */
  languageHint?: string[];
  detectLanguage: boolean;
  interimResults: boolean;
  punctuate: boolean;
  model: STTModels | string;
  smartFormat: boolean;
  noDelay: boolean;
  endpointing: number;
  fillerWords: boolean;
  sampleRate: number;
  numChannels: number;
  keywords: [string, number][];
  keyterm: string[];
  profanityFilter: boolean;
  /**
   * Redact sensitive information from the transcription. Accepts a single value or list of
   * values. Supported values: "pci", "numbers", "ssn", "true" (redact all).
   * See https://developers.deepgram.com/docs/redaction for details.
   */
  redact: string | string[];
  utteranceEndMs?: number | null;
  replace?: Record<string, string> | null;
  search?: string[] | null;
  dictation: boolean;
  diarize: boolean;
  numerals: boolean;
  mipOptOut: boolean;
  baseUrl: string;
  /**
   * How long an open turn may go without any message from Deepgram before the stream commits it
   * and reconnects. Not applied when `interimResults` is off, where Deepgram is silent until it
   * finalizes a segment.
   */
  turnStallTimeoutMs: number;
}

const defaultSTTOptions: STTOptions = {
  apiKey: process.env.DEEPGRAM_API_KEY,
  language: 'en-US',
  detectLanguage: false,
  interimResults: true,
  punctuate: true,
  model: 'nova-3',
  smartFormat: true,
  noDelay: true,
  endpointing: 25,
  fillerWords: false,
  sampleRate: 16000,
  numChannels: 1,
  keywords: [],
  keyterm: [],
  profanityFilter: false,
  redact: [],
  utteranceEndMs: null,
  replace: null,
  search: null,
  dictation: false,
  diarize: false,
  numerals: false,
  mipOptOut: false,
  baseUrl: 'wss://api.deepgram.com',
  turnStallTimeoutMs: 10_000,
};

/** Deepgram applies `language_hint` only in Nova-3 multi language mode. */
function isMultiLanguage(language: string | undefined): boolean {
  return (language ?? '').trim().toLowerCase() === 'multi';
}

/**
 * The Nova-3 models Deepgram accepts `language_hint` on. Mirrors the gateway's list:
 * a model added elsewhere for another reason must not start
 * receiving a parameter the vendor may reject.
 */
const LANGUAGE_HINT_MODELS = new Set(['nova-3', 'nova-3-general']);

/** Whether the model and the session language together make a `languageHint` applicable. */
function languageHintApplies(model: string | undefined, language: string | undefined): boolean {
  return isMultiLanguage(language) && LANGUAGE_HINT_MODELS.has((model ?? '').trim().toLowerCase());
}

export class STT extends stt.STT {
  #opts: STTOptions;
  #logger = log();
  // session keyterm propagation)
  #streams = new Set<WeakRef<SpeechStream>>();
  #userKeyterm: string[];
  #sessionKeyterms: string[] = [];
  #languageHintWarned = false;
  label = 'deepgram.STT';
  private abortController = new AbortController();

  get model(): string {
    return this.#opts.model;
  }

  get provider(): string {
    return 'Deepgram';
  }

  constructor(opts: Partial<STTOptions> = defaultSTTOptions) {
    super({
      streaming: true,
      interimResults: opts.interimResults ?? defaultSTTOptions.interimResults,
      alignedTranscript: 'word',
      keyterms: true,
    });
    if (opts.apiKey === undefined && defaultSTTOptions.apiKey === undefined) {
      throw new Error(
        'Deepgram API key is required, whether as an argument or as $DEEPGRAM_API_KEY',
      );
    }

    this.#opts = {
      ...defaultSTTOptions,
      ...opts,
      language: opts.language ? normalizeLanguage(opts.language) : defaultSTTOptions.language,
    };

    if (this.#opts.detectLanguage) {
      this.#opts.language = undefined;
    } else {
      this.#opts.model = this.#validateModel(this.#opts.model, this.#opts.language);
    }

    this.#warnLanguageHintIgnored();

    this.#userKeyterm = [...this.#opts.keyterm];
  }

  async _recognize(buffer: AudioBuffer, abortSignal?: AbortSignal): Promise<stt.SpeechEvent> {
    const frame = mergeFrames(buffer);
    const listenURL = new URL(`${this.#opts.baseUrl.replace(/^ws/, 'http')}/v1/listen`);
    const params = {
      model: this.#opts.model,
      punctuate: this.#opts.punctuate,
      detect_language: this.#opts.detectLanguage,
      smart_format: this.#opts.smartFormat,
      keywords: this.#opts.keywords.map((x) => x.join(':')),
      profanity_filter: this.#opts.profanityFilter,
      numerals: this.#opts.numerals,
      mip_opt_out: this.#opts.mipOptOut,
      language: this.#opts.language,
      ...(this.#opts.keyterm.length > 0 ? { keyterm: this.#opts.keyterm } : {}),
      ...(this.#opts.redact.length > 0 ? { redact: this.#opts.redact } : {}),
    };

    appendSearchParams(listenURL, params);

    if (this.#opts.diarize) {
      this.#logger.warn('speaker diarization is not supported in non-streaming mode, ignoring');
    }

    const resp = await fetch(listenURL, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.#opts.apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'audio/wav',
      },
      body: new Blob([new Uint8Array(createWav(frame))], { type: 'audio/wav' }),
      signal: abortSignal ?? null,
    });

    if (!resp.ok) {
      throw new Error(
        `Deepgram STT REST request failed with status ${resp.status}: ${await resp.text()}`,
      );
    }

    return prerecordedTranscriptionToSpeechEvent(
      this.#opts.language,
      await resp.json(),
      this.#opts.punctuate || this.#opts.smartFormat,
    );
  }

  updateOptions(opts: Partial<STTOptions>) {
    const language =
      opts.language !== undefined ? normalizeLanguage(opts.language) : this.#opts.language;
    const model =
      opts.model !== undefined || opts.language !== undefined
        ? this.#validateModel(opts.model ?? this.#opts.model, language)
        : this.#opts.model;

    const nextOpts = { ...opts };
    if (nextOpts.keyterm !== undefined) {
      this.#userKeyterm = [...nextOpts.keyterm];
      nextOpts.keyterm = [...new Set([...this.#userKeyterm, ...this.#sessionKeyterms])];
    }

    this.#opts = {
      ...this.#opts,
      ...nextOpts,
      language,
      model,
    };

    this.#warnLanguageHintIgnored();
  }

  override _updateSessionKeyterms(keyterms: string[]): void {
    if (
      keyterms.length === this.#sessionKeyterms.length &&
      keyterms.every((t, i) => t === this.#sessionKeyterms[i])
    ) {
      return;
    }
    this.#sessionKeyterms = [...keyterms];
    const merged = [...new Set([...this.#userKeyterm, ...keyterms])];
    this.#opts.keyterm = merged;
    for (const ref of this.#streams) {
      const stream = ref.deref();
      if (!stream) {
        this.#streams.delete(ref);
        continue;
      }
      if (stream._speaking) {
        // defer the reconnect to the end of the utterance so we don't cut it off
        stream._pendingKeyterm = merged;
      } else {
        stream.updateOptions({ keyterm: merged });
      }
    }
  }

  #validateModel(model: STTModels | string, language?: string) {
    if (
      language &&
      getBaseLanguage(language) !== 'en' &&
      [
        'nova-2-meeting',
        'nova-2-phonecall',
        'nova-2-finance',
        'nova-2-conversationalai',
        'nova-2-voicemail',
        'nova-2-video',
        'nova-2-medical',
        'nova-2-drivethru',
        'nova-2-automotive',
      ].includes(model)
    ) {
      this.#logger.warn(
        { model, language },
        'Deepgram model does not support language; falling back to nova-2-general',
      );
      return 'nova-2-general';
    }

    return model;
  }

  /**
   * Warn once per instance that a `languageHint` is being left off the wire, since Deepgram
   * applies one only to nova-3 in multi language mode. The hint stays in the options, so a later
   * language change back into `multi` sends it again.
   */
  #warnLanguageHintIgnored(): void {
    if (this.#languageHintWarned) return;
    if (!this.#opts.languageHint?.length) return;
    if (languageHintApplies(this.#opts.model, this.#opts.language)) return;
    this.#languageHintWarned = true;
    this.#logger.warn(
      { model: this.#opts.model, language: this.#opts.language },
      'ignoring `languageHint`: it only applies to nova-3 with language "multi"',
    );
  }

  stream(options?: { connOptions?: APIConnectOptions }): SpeechStream {
    // Deepgram only supports language detection for prerecorded audio, not streaming.
    if (this.#opts.detectLanguage || this.#opts.language === undefined) {
      throw new Error(
        'language detection is not supported in streaming mode, please disable it and specify a language',
      );
    }
    const stream = new SpeechStream(this, this.#opts, options?.connOptions);
    this.#streams.add(new WeakRef(stream));
    return stream;
  }

  async close() {
    this.abortController.abort();
  }
}

/**
 * How far a replay reaches past the heartbeat's blind spot. A socket that dies without closing is
 * noticed only when its pong is overdue, so it can swallow audio for a full heartbeat interval plus
 * the pong timeout before the reconnect. The margin covers the reconnect itself.
 */
const REPLAY_MARGIN_MS = 2000;

/**
 * Deepgram can still attribute audio just before an empty result to the speech that follows it, so
 * the last half second of reported silence stays in the replay.
 */
const REPLAY_SILENCE_KEPT_IN_S = 0.5;

/** Where the last recognized word of a result ends, when the result times its words. */
function lastWordEndInS(json: unknown): number | undefined {
  const words = (json as { channel?: { alternatives?: { words?: unknown }[] } }).channel
    ?.alternatives?.[0]?.words;
  if (!Array.isArray(words)) return undefined;
  let endInS: number | undefined;
  for (const word of words as { end?: unknown }[]) {
    if (typeof word.end === 'number' && (endInS === undefined || word.end > endInS))
      endInS = word.end;
  }
  return endInS;
}

/** Chunk durations are summed, so comparisons with Deepgram's window ignore the last digits. */
const REPLAY_EPSILON_IN_S = 1e-6;

interface ReplayChunk {
  data: Int16Array;
  durationInS: number;
  /** Where the chunk ends on the current connection's timeline, in seconds. */
  endInS: number;
  /** Where the chunk ends on the stream's timeline, in seconds, whichever connection carries it. */
  streamEndInS: number;
  /** A Finalize boundary at this point of the audio, not audio itself. */
  finalize?: true;
}

export class SpeechStream extends stt.SpeechStream {
  #opts: STTOptions;
  #logger = log();
  #speaking = false;
  #lastAlternatives: stt.SpeechData[] | null = null;
  /** Where the interim held in #lastAlternatives ends on the current connection's timeline. */
  #lastInterimEndInS: number | undefined = undefined;
  #consecutiveDrops = 0;
  #connectionAnswered = false;
  #connectionServed = false;
  #connectedAtMs = 0;
  #connOptions: APIConnectOptions | undefined;
  #audioBstream: AudioByteStream;
  /**
   * Audio sent since Deepgram last finalized a result: what a connection that died silently may
   * have swallowed, for the next one.
   */
  #replay: ReplayChunk[] = [];
  #sentInS = 0;
  /**
   * Stream position where the audio sent so far ends. The base class advances `startTimeOffset` by
   * wall time on every retry, which runs behind this when audio arrives faster than realtime.
   */
  #audioEndInS = 0;
  #resetWS = new Future();
  #requestId = '';
  // keyterms set while the user is speaking; applied at END_OF_SPEECH (latest wins)
  /** @internal */
  _pendingKeyterm: string[] | null = null;
  #audioDurationCollector: PeriodicCollector<number>;
  label = 'deepgram.SpeechStream';

  constructor(stt: STT, opts: STTOptions, connOptions?: APIConnectOptions) {
    super(stt, opts.sampleRate, connOptions);
    this.#opts = opts;
    this.#connOptions = connOptions;
    this.#audioBstream = new AudioByteStream(
      opts.sampleRate,
      opts.numChannels,
      Math.floor(opts.sampleRate / 10),
    );
    this.closed = false;
    this.#audioDurationCollector = new PeriodicCollector(
      (duration) => this.onAudioDurationReport(duration),
      { duration: 5.0 },
    );
  }

  protected async run() {
    // The base class adds the wall time of this whole call to the offset when it retries, so the
    // offset must leave `run` as it came in however many sockets it dialed: redials inside it move
    // the offset for their own transcripts only.
    const entryOffset = this.startTimeOffset;
    try {
      await this.#runConnections();
    } finally {
      this.startTimeOffset = entryOffset;
    }
  }

  /**
   * Deepgram times words from the first sample a connection receives, which is the oldest replayed
   * chunk. Without a replay, the first connection of a `run` continues from the later of the audio
   * already sent and the wall time the base class advanced the offset by, and a later one from the
   * audio already sent.
   */
  #connectionOffsetInS(firstConnection: boolean): number {
    const oldest = this.#replay[0];
    if (oldest) return Math.max(0, oldest.streamEndInS - oldest.durationInS);
    if (firstConnection) return Math.max(this.startTimeOffset, this.#audioEndInS);
    return this.#audioEndInS;
  }

  async #runConnections() {
    const maxRetry = 32;
    let retries = 0;
    let firstConnection = true;
    let ws: WebSocket;

    while (!this.input.closed && !this.closed) {
      const streamURL = new URL(`${this.#opts.baseUrl}/v1/listen`);
      const params = {
        model: this.#opts.model,
        punctuate: this.#opts.punctuate,
        smart_format: this.#opts.smartFormat,
        dictation: this.#opts.dictation,
        diarize: this.#opts.diarize,
        numerals: this.#opts.numerals,
        no_delay: this.#opts.noDelay,
        interim_results: this.#opts.interimResults,
        encoding: 'linear16',
        vad_events: true,
        sample_rate: this.#opts.sampleRate,
        channels: this.#opts.numChannels,
        endpointing: this.#opts.endpointing || false,
        filler_words: this.#opts.fillerWords,
        keywords: this.#opts.keywords.map((x) => x.join(':')),
        keyterm: this.#opts.keyterm,
        profanity_filter: this.#opts.profanityFilter,
        utterance_end_ms: this.#opts.utteranceEndMs,
        replace: this.#opts.replace,
        search: this.#opts.search,
        language: this.#opts.language,
        // the hint applies only to nova-3 in multi language mode; Deepgram rejects it anywhere
        // else. The option itself is never cleared, so a language change back into `multi`
        // sends it again.
        language_hint: languageHintApplies(this.#opts.model, this.#opts.language)
          ? this.#opts.languageHint
          : undefined,
        mip_opt_out: this.#opts.mipOptOut,
        ...(this.#opts.redact.length > 0 ? { redact: this.#opts.redact } : {}),
      };
      appendSearchParams(streamURL, params);

      try {
        ws = new WebSocket(streamURL, {
          headers: { Authorization: `Token ${this.#opts.apiKey}` },
        });
        await waitForWebSocketOpen(ws, 'Deepgram');
      } catch (error) {
        if (error instanceof APIStatusError || error instanceof APIConnectionError) throw error;
        throw new APIConnectionError({
          message: `failed to connect to Deepgram (${errorName(error)})`,
        });
      }

      this.startTimeOffset = this.#connectionOffsetInS(firstConnection);
      firstConnection = false;

      try {
        await this.#runWS(ws);
        // An options update replaced the connection: that is not a drop, but a connection that
        // served still clears the ones before it.
        if (this.#settleConnection()) retries = 0;
      } catch (e) {
        if (e instanceof APIError && !e.retryable) throw e;
        if (this.#connectionServed) retries = 0;
        if (!this.closed && !this.input.closed) {
          if (retries >= maxRetry) {
            throw e;
          }

          const retryDelayMs = Math.min(retries * 5000, 10000);
          retries++;

          this.#logger.warn(
            { error: e, retryDelayMs, retryCount: retries, maxRetry },
            'Deepgram STT connection failed; retrying',
          );
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        } else {
          this.#logger.debug(
            { error: e, inputClosed: this.input.closed, streamClosed: this.closed },
            'Deepgram STT disconnected during shutdown',
          );
        }
      }
    }

    this.closed = true;
  }

  /** @internal */
  get _speaking(): boolean {
    return this.#speaking;
  }

  updateOptions(opts: Partial<STTOptions>) {
    this.#opts = { ...this.#opts, ...opts };
    if (opts.keyterm !== undefined) {
      this._pendingKeyterm = null;
    }
    this.#resetWS.resolve();
  }

  #onEndOfSpeech() {
    if (this._pendingKeyterm !== null) {
      this.updateOptions({ keyterm: this._pendingKeyterm });
      this._pendingKeyterm = null;
    }
  }

  #commitOpenTurn() {
    if (!this.#speaking) return;
    this.#speaking = false;
    const alternatives = this.#lastAlternatives;
    this.#lastAlternatives = null;
    if (!this.queue.closed) {
      if (alternatives && alternatives.length > 0) {
        this.queue.put({
          type: stt.SpeechEventType.FINAL_TRANSCRIPT,
          alternatives: [alternatives[0]!, ...alternatives.slice(1)],
        });
        // The interim's words are committed here, so only the audio past its window is replayed.
        this.#forgetTranscribed(this.#lastInterimEndInS);
      }
      this.queue.put({ type: stt.SpeechEventType.END_OF_SPEECH });
    }
    if (this._pendingKeyterm !== null) {
      this.#opts = { ...this.#opts, keyterm: this._pendingKeyterm };
      this._pendingKeyterm = null;
    }
  }

  #remember(frame: AudioFrame, durationInS: number) {
    this.#sentInS += durationInS;
    this.#audioEndInS = this.startTimeOffset + this.#sentInS;
    this.#replay.push({
      data: frame.data,
      durationInS,
      endInS: this.#sentInS,
      streamEndInS: this.#audioEndInS,
    });
    const reachInS = (HEARTBEAT_INTERVAL_MS + PONG_TIMEOUT_MS + REPLAY_MARGIN_MS) / 1000;
    while (this.#replay.length > 0 && this.#replay[0]!.endInS <= this.#sentInS - reachInS) {
      this.#replay.shift();
    }
  }

  /** Drops the audio Deepgram has transcribed, all of it when the result does not say how far that is. */
  #forgetTranscribed(windowEndInS: number | undefined) {
    if (typeof windowEndInS !== 'number') {
      this.#replay = [];
      return;
    }
    const owed: ReplayChunk[] = [];
    for (const entry of this.#replay) {
      if (entry.endInS <= windowEndInS + REPLAY_EPSILON_IN_S) continue;
      const heardInS = entry.durationInS - (entry.endInS - windowEndInS);
      if (heardInS <= REPLAY_EPSILON_IN_S) {
        owed.push(entry);
        continue;
      }
      // The window ends inside this chunk: only the samples past it are still owed.
      const heardValues = Math.round(heardInS * this.#opts.sampleRate * this.#opts.numChannels);
      owed.push({
        data: entry.data.slice(heardValues),
        durationInS: entry.endInS - windowEndInS,
        endInS: entry.endInS,
        streamEndInS: entry.streamEndInS,
      });
    }
    this.#replay = owed;
  }

  #markAnswered() {
    this.#connectionAnswered = true;
  }

  // A connection that answered and then outlived the stall window proves the drops before it were
  // not a dead endpoint, so neither the give-up budget nor the redial back-off carries over from
  // them. One that answered and died inside the window is how a misbehaving endpoint looks, so it
  // counts as a drop like any other.
  #settleConnection(): boolean {
    const outlivedStallWindow = Date.now() - this.#connectedAtMs >= this.#opts.turnStallTimeoutMs;
    this.#connectionServed = this.#connectionAnswered && outlivedStallWindow;
    if (this.#connectionServed) this.#consecutiveDrops = 0;
    return this.#connectionServed;
  }

  #dropError(message: string): APIConnectionError {
    this.#settleConnection();
    this.#consecutiveDrops += 1;
    const maxRetry = this.#connOptions?.maxRetry ?? DEFAULT_API_CONNECT_OPTIONS.maxRetry;
    const retryable = this.#consecutiveDrops <= maxRetry;
    if (!retryable) {
      this.#logger.error(
        { consecutiveDrops: this.#consecutiveDrops, maxRetry },
        'Deepgram dropped repeatedly without completing a turn, giving up',
      );
    }
    return new APIConnectionError({ message, options: { retryable } });
  }

  async #runWS(ws: WebSocket) {
    this.#resetWS = new Future();
    this.#connectionAnswered = false;
    this.#connectionServed = false;
    this.#connectedAtMs = Date.now();
    let closing = false;
    let failConnection: (message: string) => void = () => undefined;
    // Scoped to this connection. An abandoned `input.next()` stays parked inside the
    // queue and shifts the next frame off it for a promise nobody awaits, so a sender
    // left over from a previous attempt steals audio from the current one. The read
    // has to be cancelled, not merely raced against.
    const attempt = new AbortController();

    let turnStallTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTurnStallTimer = () => {
      clearTimeout(turnStallTimer);
      turnStallTimer = undefined;
    };
    const armTurnStallTimer = () => {
      clearTurnStallTimer();
      if (!this.#speaking || !this.#opts.interimResults) return;
      turnStallTimer = setTimeout(() => {
        this.#logger.warn(
          { turnStallTimeoutMs: this.#opts.turnStallTimeoutMs },
          'Deepgram stopped producing mid-turn, committing the open turn and reconnecting',
        );
        failConnection('Deepgram stopped producing mid-turn');
        ws.close();
      }, this.#opts.turnStallTimeoutMs);
    };
    armTurnStallTimer();

    const keepalive = setInterval(() => {
      try {
        ws.send(JSON.stringify({ type: 'KeepAlive' }));
      } catch {
        clearInterval(keepalive);
        return;
      }
    }, 5000);

    ws.once('pong', () => {
      if (!attempt.signal.aborted) this.#markAnswered();
    });

    // the KeepAlive above is an application-level message: it keeps Deepgram from
    // timing the session out, but it cannot tell us whether the socket is still
    // there. Only a ping that goes unanswered can.
    const stopHeartbeat = startWebSocketHeartbeat(ws, () =>
      this.#logger.warn('Deepgram did not answer a ping in time, terminating the socket'),
    );

    // gets cancelled also when sendTask is complete
    const wsMonitor = Task.from(async (controller) => {
      const closed = new Promise<void>((_, reject) => {
        let handled = false;
        failConnection = (message) => {
          if (handled) return;
          handled = true;
          this.#commitOpenTurn();
          attempt.abort();
          reject(this.#dropError(message));
        };
        ws.once('close', (code) => {
          if (!closing) {
            this.#logger.error({ code }, 'Deepgram WebSocket closed unexpectedly');
            failConnection('Deepgram WebSocket closed unexpectedly');
          }
        });
        ws.once('error', (error) => {
          if (!closing) failConnection(`Deepgram WebSocket failed (${errorName(error)})`);
        });
      });

      await Promise.race([closed, waitForAbort(controller.signal)]);
    });

    const sendTask = async () => {
      const stream = this.#audioBstream;

      try {
        this.#sentInS = 0;
        for (const entry of this.#replay) {
          this.#sentInS += entry.durationInS;
          entry.endInS = this.#sentInS;
          ws.send(entry.finalize ? JSON.stringify({ type: 'Finalize' }) : entry.data);
        }

        while (!this.closed) {
          const { result, isAborted } = await waitUntilAborted(
            this.input.next({ signal: attempt.signal }),
            this.abortSignal,
          );
          if (isAborted) return;
          if (result.done) {
            break;
          }

          const data = result.value;

          let frames: AudioFrame[];
          let hasEnded = false;
          if (data === SpeechStream.FLUSH_SENTINEL) {
            frames = stream.flush();
            hasEnded = true;
          } else if (
            data.sampleRate === this.#opts.sampleRate &&
            data.channels === this.#opts.numChannels
          ) {
            frames = stream.write(data.data.buffer as ArrayBuffer);
          } else {
            throw new Error(`sample rate or channel count of frame does not match`);
          }

          for await (const frame of frames) {
            const frameDuration = frame.samplesPerChannel / frame.sampleRate;
            this.#audioDurationCollector.push(frameDuration);
            this.#remember(
              frame,
              frame.data.length / (this.#opts.sampleRate * this.#opts.numChannels),
            );
            ws.send(frame.data.buffer);
          }

          if (hasEnded) {
            this.#audioDurationCollector.flush();
            this.#replay.push({
              data: new Int16Array(0),
              durationInS: 0,
              endInS: this.#sentInS,
              streamEndInS: this.startTimeOffset + this.#sentInS,
              finalize: true,
            });
            ws.send(JSON.stringify({ type: 'Finalize' }));
          }
        }
      } catch (e) {
        if (attempt.signal.aborted) return; // teardown, not a failure of this send
        throw e;
      } finally {
        closing = true;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        wsMonitor.cancel();
      }
    };

    const listenTask = Task.from(async (controller) => {
      const putMessage = (message: stt.SpeechEvent) => {
        if (!this.queue.closed) {
          try {
            this.queue.put(message);
          } catch (e) {
            // ignore
          }
        }
      };

      const listenMessage = new Promise<void>((resolve, reject) => {
        ws.on('message', (msg) => {
          // A connection given up on has handed what it had not transcribed to its replacement, so
          // a late message from it describes audio another connection now owns.
          if (attempt.signal.aborted) return;
          try {
            const json = JSON.parse(msg.toString());
            switch (json['type']) {
              case 'SpeechStarted': {
                // This is a normal case. Deepgram's SpeechStarted events
                // are not correlated with speech_final or utterance end.
                // It's possible that we receive two in a row without an endpoint
                // It's also possible we receive a transcript without a SpeechStarted event.
                if (this.#speaking) break;
                this.#speaking = true;
                putMessage({ type: stt.SpeechEventType.START_OF_SPEECH });
                break;
              }
              // see this page:
              // https://developers.deepgram.com/docs/understand-endpointing-interim-results#using-endpointing-speech_final
              // for more information about the different types of events
              case 'Results': {
                this.#markAnswered();
                const metadata = json['metadata'];
                const requestId = metadata['request_id'];
                const isFinal = json['is_final'];
                const isEndpoint = json['speech_final'];
                this.#requestId = requestId;

                const alternatives = liveTranscriptionToSpeechData(
                  this.#opts.language!,
                  json,
                  this.startTimeOffset,
                  this.#opts.punctuate || this.#opts.smartFormat,
                );

                const windowEndInS =
                  typeof json['start'] === 'number' && typeof json['duration'] === 'number'
                    ? json['start'] + json['duration']
                    : undefined;
                const heard = Boolean(alternatives[0] && alternatives[0].text);
                if (isFinal) this.#forgetTranscribed(windowEndInS);
                else if (!heard && !this.#speaking && typeof windowEndInS === 'number') {
                  this.#forgetTranscribed(windowEndInS - REPLAY_SILENCE_KEPT_IN_S);
                }

                // If, for some reason, we didn't get a SpeechStarted event but we got
                // a transcript with text, we should start speaking. It's rare but has
                // been observed.
                if (alternatives[0] && alternatives[0].text) {
                  if (!this.#speaking) {
                    this.#speaking = true;
                    putMessage({
                      type: stt.SpeechEventType.START_OF_SPEECH,
                    });
                  }

                  if (isFinal) {
                    this.#lastAlternatives = null;
                    putMessage({
                      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
                      alternatives: [alternatives[0], ...alternatives.slice(1)],
                    });
                  } else {
                    this.#lastAlternatives = alternatives;
                    this.#lastInterimEndInS = lastWordEndInS(json) ?? windowEndInS;
                    putMessage({
                      type: stt.SpeechEventType.INTERIM_TRANSCRIPT,
                      alternatives: [alternatives[0], ...alternatives.slice(1)],
                    });
                  }
                }

                // if we receive an endpoint, only end the speech if
                // we either had a SpeechStarted event or we have a seen
                // a non-empty transcript (deepgram doesn't have a SpeechEnded event)
                if (isEndpoint && this.#speaking) {
                  this.#speaking = false;
                  this.#lastAlternatives = null;
                  putMessage({ type: stt.SpeechEventType.END_OF_SPEECH });
                  this.#onEndOfSpeech();
                }

                break;
              }
              case 'Metadata': {
                break;
              }
              case 'UtteranceEnd': {
                this.#markAnswered();
                if (this.#speaking) {
                  this.#speaking = false;
                  this.#lastAlternatives = null;
                  putMessage({ type: stt.SpeechEventType.END_OF_SPEECH });
                  this.#onEndOfSpeech();
                }
                break;
              }
              default: {
                this.#logger
                  .child({ 'lk.pii.message': json })
                  .warn('received unexpected message from Deepgram');
                break;
              }
            }

            armTurnStallTimer();
            if (this.closed || closing) {
              resolve();
            }
          } catch (err) {
            this.#logger.error(
              { error: err, 'lk.pii.message': msg.toString() },
              'Deepgram STT failed to process message',
            );
            reject(err);
          }
        });
      });

      await Promise.race([listenMessage, waitForAbort(controller.signal)]);
    }, this.abortController);

    const sendPromise = sendTask();
    try {
      await Promise.race([
        this.#resetWS.await,
        // wsMonitor.result, not wsMonitor: Task is not thenable, so passing the
        // object made Promise.all resolve it instantly and the monitor's rejection
        // was never observed. A dropped socket could not reach the retry below.
        Promise.all([sendPromise, listenTask.result, wsMonitor.result]),
      ]);
    } finally {
      closing = true;
      ws.close();
      clearTurnStallTimer();
      clearInterval(keepalive);
      stopHeartbeat();
      // settle this attempt's sender before the caller opens the next socket
      attempt.abort();
      await sendPromise.catch(() => {});
    }
  }

  private onAudioDurationReport(duration: number) {
    if (this.queue.closed) return;
    const usageEvent: stt.SpeechEvent = {
      type: stt.SpeechEventType.RECOGNITION_USAGE,
      requestId: this.#requestId,
      recognitionUsage: {
        audioDuration: duration,
      },
    };
    this.queue.put(usageEvent);
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function appendSearchParams(url: URL, params: Record<string, unknown>) {
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null) return;

    if (Array.isArray(value)) {
      value.forEach((item) => url.searchParams.append(key, String(item)));
    } else if (typeof value === 'object') {
      Object.entries(value).forEach(([term, replacement]) => {
        url.searchParams.append(key, `${term}:${replacement}`);
      });
    } else {
      url.searchParams.append(key, String(value));
    }
  });
}

function createWav(frame: AudioFrame): Buffer {
  const bitsPerSample = 16;
  const byteRate = (frame.sampleRate * frame.channels * bitsPerSample) / 8;
  const blockAlign = (frame.channels * bitsPerSample) / 8;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frame.data.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(frame.channels, 22);
  header.writeUInt32LE(frame.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(frame.data.byteLength, 40);

  const pcm = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  return Buffer.concat([header, pcm]);
}

/**
 * Return the word form matching the transcript requested from Deepgram.
 *
 * Both punctuate and smart_format produce a formatted transcript. When either is enabled,
 * Deepgram provides punctuated_word alongside word. Fall back to word when it is absent or empty.
 */
function wordText(word: { [id: string]: any }, usePunctuatedWord: boolean): string {
  const raw = word['word'] ?? '';
  return usePunctuatedWord ? word['punctuated_word'] || raw : raw;
}

const liveTranscriptionToSpeechData = (
  language: STTLanguages | string,
  data: { [id: string]: any },
  startTimeOffset: number = 0,
  usePunctuatedWord: boolean = true,
): stt.SpeechData[] => {
  const alts: any[] = data['channel']['alternatives'];

  return alts.map((alt) => {
    const wordsData: any[] = alt['words'] ?? [];
    const detectedLanguage =
      language === 'multi' ? alt['languages']?.[0] ?? language : alt['language'] ?? language;

    return {
      language: normalizeLanguage(detectedLanguage),
      startTime: wordsData.length ? wordsData[0]['start'] + startTimeOffset : startTimeOffset,
      endTime: wordsData.length
        ? wordsData[wordsData.length - 1]['end'] + startTimeOffset
        : startTimeOffset,
      confidence: alt['confidence'],
      text: alt['transcript'],
      words: wordsData.map((word) =>
        createTimedString({
          text: wordText(word, usePunctuatedWord),
          startTime: (word['start'] ?? 0) + startTimeOffset,
          endTime: (word['end'] ?? 0) + startTimeOffset,
          confidence: word['confidence'] ?? 0.0,
          startTimeOffset,
        }),
      ),
    };
  });
};

function prerecordedTranscriptionToSpeechEvent(
  language: STTLanguages | string | undefined,
  data: { [id: string]: any },
  usePunctuatedWord: boolean = true,
): stt.SpeechEvent {
  const channel = data['results']['channels'][0];
  const detectedLanguage = channel['detected_language'] ?? '';
  const alternatives = channel['alternatives'].map((alt: { [id: string]: any }) => {
    const wordsData: any[] = alt['words'] ?? [];

    return {
      language: normalizeLanguage(language ?? detectedLanguage),
      startTime: wordsData.length ? wordsData[0]['start'] : 0,
      endTime: wordsData.length ? wordsData[wordsData.length - 1]['end'] : 0,
      confidence: alt['confidence'],
      text: alt['transcript'],
      words: wordsData.map((word) =>
        createTimedString({
          text: wordText(word, usePunctuatedWord),
          startTime: word['start'] ?? 0,
          endTime: word['end'] ?? 0,
          confidence: word['confidence'] ?? 0.0,
        }),
      ),
    };
  }) as stt.SpeechData[];

  return {
    type: stt.SpeechEventType.FINAL_TRANSCRIPT,
    requestId: data['metadata']['request_id'],
    ...(alternatives.length
      ? { alternatives: alternatives as [stt.SpeechData, ...stt.SpeechData[]] }
      : {}),
  };
}
