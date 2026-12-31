// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  stt,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  type LangSegment,
  type SonioxMessage,
  type SonioxToken,
  TokenAccumulator,
  mergeLangSegments,
  newProcessMessageState,
  processMessage,
  splitUtf8,
} from './_internal.js';
import { STT } from './stt.js';

// The failure-path tests below drive SpeechStream.mainTask, which re-throws
// after emitting the 'error' event (the rethrow only drives `.finally()`
// cleanup; the error is observed via the event). That produces a by-design
// floating rejection that can land after the originating test returns, so the
// handler is file-scoped. Swallow the expected API errors; let anything else
// fail the run.
const swallowExpectedRejection = (reason: unknown) => {
  if (reason instanceof APIError) return;
  throw reason;
};
beforeAll(() => process.on('unhandledRejection', swallowExpectedRejection));
afterAll(() => void process.off('unhandledRejection', swallowExpectedRejection));

describe('STT options', () => {
  it.each([0, 1, 2, 3])(
    'accepts supported endpoint latency adjustment level %i',
    (endpointLatencyAdjustmentLevel) => {
      expect(() => new STT({ apiKey: 'test-key', endpointLatencyAdjustmentLevel })).not.toThrow();
    },
  );

  it.each([-1, 0, 0.5, 1])('accepts endpoint sensitivity %d', (endpointSensitivity) => {
    expect(() => new STT({ apiKey: 'test-key', endpointSensitivity })).not.toThrow();
  });

  it.each([-1.5, 1.5])('rejects endpoint sensitivity %d', (endpointSensitivity) => {
    expect(() => new STT({ apiKey: 'test-key', endpointSensitivity })).toThrow(
      'endpointSensitivity must be between -1.0 and 1.0',
    );
  });

  it.each([-1, 4])(
    'rejects unsupported endpoint latency adjustment level %i',
    (endpointLatencyAdjustmentLevel) => {
      expect(() => new STT({ apiKey: 'test-key', endpointLatencyAdjustmentLevel })).toThrow(
        'endpointLatencyAdjustmentLevel must be between 0 and 3',
      );
    },
  );
});

// ---------------------------------------------------------------------------
// TokenAccumulator: language-segment coalescing
// ---------------------------------------------------------------------------

describe('TokenAccumulator', () => {
  it('coalesces consecutive same-language token runs into segments', () => {
    const accumulator = new TokenAccumulator();
    for (const [lang, text] of [
      ['en', 'Hello'],
      ['en', ' world'],
      ['es', ' hola'],
      ['es', ' mundo'],
      ['en', ' again'],
    ] as const) {
      accumulator.update({ text, language: lang, is_final: true });
    }

    expect(accumulator.langSegments).toEqual([
      ['en', 'Hello world'],
      ['es', ' hola mundo'],
      ['en', ' again'],
    ]);
    expect(accumulator.text).toBe('Hello world hola mundo again');
    expect(accumulator.langSegments.map(([, t]: [string, string]) => t).join('')).toBe(
      accumulator.text,
    );
  });

  it('starts with no lang segments', () => {
    const accumulator = new TokenAccumulator();
    expect(accumulator.langSegments).toEqual([]);
  });

  it('covers all timed tokens when timing arrives late', () => {
    const accumulator = new TokenAccumulator();
    accumulator.update({ text: " He's", language: 'en', is_final: true });
    accumulator.update({ text: ' trying', language: 'en', is_final: true });
    accumulator.update({
      text: '.',
      language: 'en',
      is_final: true,
      start_ms: 43663,
      end_ms: 43843,
    });

    expect(accumulator.text).toBe(" He's trying.");
    expect(accumulator.startTime).toBe(43663);
    expect(accumulator.endTime).toBe(43843);
  });

  it('never regresses end time', () => {
    const accumulator = new TokenAccumulator();
    accumulator.update({
      text: " He's",
      language: 'en',
      is_final: true,
      start_ms: 41000,
      end_ms: 41400,
    });
    accumulator.update({
      text: ' trying',
      language: 'en',
      is_final: true,
      start_ms: 41400,
      end_ms: 43843,
    });
    accumulator.update({
      text: '.',
      language: 'en',
      is_final: true,
      start_ms: 43663,
      end_ms: 43700,
    });

    expect(accumulator.startTime).toBe(41000);
    expect(accumulator.endTime).toBe(43843);
  });

  it('takes the earliest start time', () => {
    const accumulator = new TokenAccumulator();
    accumulator.update({
      text: " He's",
      language: 'en',
      is_final: true,
      start_ms: 41000,
      end_ms: 41400,
    });
    accumulator.update({
      text: ' trying',
      language: 'en',
      is_final: true,
      start_ms: 40000,
      end_ms: 43843,
    });

    expect(accumulator.startTime).toBe(40000);
    expect(accumulator.endTime).toBe(43843);
  });

  it('resets all state via reset()', () => {
    const accumulator = new TokenAccumulator();
    accumulator.update({ text: 'hi', language: 'en', is_final: true, start_ms: 100, end_ms: 200 });
    accumulator.reset();
    expect(accumulator.text).toBe('');
    expect(accumulator.startTime).toBe(0);
    expect(accumulator.endTime).toBe(0);
    expect(accumulator.langSegments).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// mergeLangSegments helper
// ---------------------------------------------------------------------------

describe('mergeLangSegments', () => {
  it('appends adjacent same-language segments instead of duplicating them', () => {
    const merged = mergeLangSegments(
      [['en' as stt.SpeechData['language'], 'Hello']],
      [['en' as stt.SpeechData['language'], ' world']],
    );
    expect(merged).toEqual([['en', 'Hello world']]);
  });

  it('keeps distinct-language boundaries as separate runs', () => {
    const merged = mergeLangSegments(
      [['en' as stt.SpeechData['language'], 'Hello']],
      [['es' as stt.SpeechData['language'], ' hola']],
    );
    expect(merged).toEqual([
      ['en', 'Hello'],
      ['es', ' hola'],
    ]);
  });

  it('does not mutate the input segments when extending a trailing run', () => {
    const a: LangSegment[] = [['en' as stt.SpeechData['language'], 'Hello']];
    const b: LangSegment[] = [['en' as stt.SpeechData['language'], ' world']];
    mergeLangSegments(a, b);
    expect(a).toEqual([['en', 'Hello']]);
    expect(b).toEqual([['en', ' world']]);
  });
});

describe('splitUtf8', () => {
  it('never splits inside a character', () => {
    const pieces = splitUtf8('a' + '😀'.repeat(3), 6); // 1 + 3 x 4 bytes
    expect(pieces).toEqual(['a😀', '😀', '😀']);
  });

  it('returns short text as one piece', () => {
    expect(splitUtf8('hello', 1000)).toEqual(['hello']);
    expect(splitUtf8('', 1000)).toEqual(['']);
  });
});

// ---------------------------------------------------------------------------
// processMessage end-to-end via direct invocation
// ---------------------------------------------------------------------------

function finalToken(text: string, language: string, translationStatus?: string): SonioxToken {
  const token: SonioxToken = { text, language, is_final: true };
  if (translationStatus !== undefined) token.translation_status = translationStatus;
  return token;
}

function nonfinalToken(text: string, language: string, translationStatus?: string): SonioxToken {
  const token: SonioxToken = { text, language, is_final: false };
  if (translationStatus !== undefined) token.translation_status = translationStatus;
  return token;
}

const END_TOKEN_FINAL: SonioxToken = { text: '<end>', is_final: true } as SonioxToken;

function runProcess(
  messages: SonioxMessage[],
  options: { isTranslationMode: boolean; startTimeOffset?: number } = { isTranslationMode: false },
): stt.SpeechEvent[] {
  const state = newProcessMessageState();
  const events: stt.SpeechEvent[] = [];
  for (const msg of messages) {
    events.push(
      ...processMessage(state, msg, {
        isTranslationMode: options.isTranslationMode,
        startTimeOffset: options.startTimeOffset ?? 0,
      }),
    );
  }
  return events;
}

describe('processMessage', () => {
  it('ends a final transcript where the speaker changes', () => {
    const events = runProcess([
      {
        tokens: [
          { text: 'Me', is_final: true, speaker: '1' },
          { text: ' duele.', is_final: true, speaker: '1' },
          { text: ' ¿Desde', is_final: true, speaker: '2' },
          { text: ' cuándo?', is_final: true, speaker: '2' },
          END_TOKEN_FINAL,
        ],
      },
    ]);

    const finals = events
      .filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)
      .map((e) => ({ text: e.alternatives![0]!.text, speakerId: e.alternatives![0]!.speakerId }));

    expect(finals).toEqual([
      { text: 'Me duele.', speakerId: '1' },
      { text: ' ¿Desde cuándo?', speakerId: '2' },
    ]);
  });

  it('keeps one final transcript per endpoint in translation mode', () => {
    const events = runProcess(
      [
        {
          tokens: [
            { ...finalToken('Me duele. ', 'es', 'original'), speaker: '1' },
            { ...finalToken('It hurts. ', 'en', 'translation'), speaker: '1' },
            { ...finalToken('¿Desde cuándo?', 'es', 'original'), speaker: '2' },
            { ...finalToken('Since when?', 'en', 'translation'), speaker: '2' },
            END_TOKEN_FINAL,
          ],
        },
      ],
      { isTranslationMode: true },
    );

    const finals = events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT);

    expect(finals).toHaveLength(1);
    expect(finals[0]!.alternatives![0]!.sourceTexts).toEqual(['Me duele. ¿Desde cuándo?']);
    expect(finals[0]!.alternatives![0]!.targetTexts).toEqual(['It hurts. Since when?']);
  });

  it('two-way translation, code-switched input produces per-run source and target lists', () => {
    const events = runProcess(
      [
        {
          tokens: [
            finalToken('No hablo español, ', 'es', 'original'),
            finalToken('but I speak English.', 'en', 'original'),
            finalToken("I don't speak Spanish, ", 'en', 'translation'),
            finalToken('pero hablo inglés.', 'es', 'translation'),
            END_TOKEN_FINAL,
          ],
          total_audio_proc_ms: 1000,
        },
      ],
      { isTranslationMode: true },
    );

    const types = events.map((e) => e.type);
    expect(types).toContain(stt.SpeechEventType.FINAL_TRANSCRIPT);
    expect(types).toContain(stt.SpeechEventType.END_OF_SPEECH);

    const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const sd = final.alternatives![0]!;

    expect(sd.text).toBe("I don't speak Spanish, pero hablo inglés.");
    expect(sd.language).toBe('en');
    expect(sd.sourceLanguages).toEqual(['es', 'en']);
    expect(sd.sourceTexts).toEqual(['No hablo español, ', 'but I speak English.']);
    expect(sd.targetLanguages).toEqual(['en', 'es']);
    expect(sd.targetTexts).toEqual(["I don't speak Spanish, ", 'pero hablo inglés.']);
    expect(sd.targetTexts!.join('')).toBe(sd.text);
  });

  it('one-way translation produces a single-entry target language list', () => {
    const events = runProcess(
      [
        {
          tokens: [
            finalToken('Hello world.', 'en', 'original'),
            finalToken('Hola mundo.', 'es', 'translation'),
            END_TOKEN_FINAL,
          ],
          total_audio_proc_ms: 500,
        },
      ],
      { isTranslationMode: true },
    );

    const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const sd = final.alternatives![0]!;

    expect(sd.text).toBe('Hola mundo.');
    expect(sd.language).toBe('es');
    expect(sd.sourceLanguages).toEqual(['en']);
    expect(sd.sourceTexts).toEqual(['Hello world.']);
    expect(sd.targetLanguages).toEqual(['es']);
    expect(sd.targetTexts).toEqual(['Hola mundo.']);
  });

  it('untranslated "none" chunk yields asymmetric source and target lists', () => {
    const events = runProcess(
      [
        {
          tokens: [
            finalToken('Good morning. ', 'en', 'original'),
            finalToken('Bonjour à tous. ', 'fr', 'none'),
            finalToken('How are you?', 'en', 'original'),
            finalToken('Guten Morgen. ', 'de', 'translation'),
            finalToken("Wie geht's?", 'de', 'translation'),
            END_TOKEN_FINAL,
          ],
          total_audio_proc_ms: 1200,
        },
      ],
      { isTranslationMode: true },
    );

    const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const sd = final.alternatives![0]!;

    // fr chunk sits between two en chunks → three source runs.
    expect(sd.sourceLanguages).toEqual(['en', 'fr', 'en']);
    expect(sd.sourceTexts).toEqual(['Good morning. ', 'Bonjour à tous. ', 'How are you?']);
    // Both translation tokens are de → single coalesced target run.
    expect(sd.targetLanguages).toEqual(['de']);
    expect(sd.targetTexts).toEqual(["Guten Morgen. Wie geht's?"]);
    // Independent per-run lists may legitimately have different lengths.
    expect(sd.sourceLanguages!.length).not.toBe(sd.targetLanguages!.length);
  });

  it('interim transcript merges final-so-far with non-final tokens per run', () => {
    const events = runProcess(
      [
        {
          tokens: [
            finalToken('Hola, ', 'es', 'original'),
            finalToken('Hello, ', 'en', 'translation'),
            nonfinalToken('¿cómo estás?', 'es', 'original'),
            nonfinalToken('how are you?', 'en', 'translation'),
          ],
          total_audio_proc_ms: 800,
        },
      ],
      { isTranslationMode: true },
    );

    const interim = events.find(
      (e) =>
        e.type === stt.SpeechEventType.INTERIM_TRANSCRIPT ||
        e.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT,
    )!;
    const sd = interim.alternatives![0]!;

    expect(sd.sourceLanguages).toEqual(['es']);
    expect(sd.sourceTexts).toEqual(['Hola, ¿cómo estás?']);
    expect(sd.targetLanguages).toEqual(['en']);
    expect(sd.targetTexts).toEqual(['Hello, how are you?']);
  });

  it('interim transcript surfaces per-run source breakdown in non-translation mode', () => {
    const events = runProcess([
      {
        tokens: [finalToken('こんにちは、', 'ja'), nonfinalToken('My name is Sam.', 'en')],
        total_audio_proc_ms: 600,
      },
    ]);

    const interim = events.find(
      (e) =>
        e.type === stt.SpeechEventType.INTERIM_TRANSCRIPT ||
        e.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT,
    )!;
    const sd = interim.alternatives![0]!;

    expect(sd.sourceLanguages).toEqual(['ja', 'en']);
    expect(sd.sourceTexts).toEqual(['こんにちは、', 'My name is Sam.']);
    expect(sd.targetLanguages).toBeUndefined();
    expect(sd.targetTexts).toBeUndefined();
  });

  it('non-translation mode populates source from the per-run breakdown (single language)', () => {
    const events = runProcess([
      {
        tokens: [finalToken('Hello world.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 500,
      },
    ]);

    const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const sd = final.alternatives![0]!;

    expect(sd.text).toBe('Hello world.');
    expect(sd.language).toBe('en');
    expect(sd.sourceLanguages).toEqual(['en']);
    expect(sd.sourceTexts).toEqual(['Hello world.']);
    expect(sd.targetLanguages).toBeUndefined();
    expect(sd.targetTexts).toBeUndefined();
  });

  it('non-translation, code-switched input carries the per-run source breakdown', () => {
    const events = runProcess([
      {
        tokens: [
          finalToken('こんにちは、君の名前は何だ。', 'ja'),
          finalToken(' My name is Sam.', 'en'),
          END_TOKEN_FINAL,
        ],
        total_audio_proc_ms: 1500,
      },
    ]);

    const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const sd = final.alternatives![0]!;

    expect(sd.text).toBe('こんにちは、君の名前は何だ。 My name is Sam.');
    // sd.language is the plugin's opinionated lossy summary (most-chars-wins);
    // the per-run sourceLanguages / sourceTexts are what this test exercises.
    expect(sd.sourceLanguages).toEqual(['ja', 'en']);
    expect(sd.sourceTexts).toEqual(['こんにちは、君の名前は何だ。', ' My name is Sam.']);
    expect(sd.targetLanguages).toBeUndefined();
    expect(sd.targetTexts).toBeUndefined();
    expect(sd.sourceTexts!.join('')).toBe(sd.text);
  });

  it('reports recognition usage for silent frames', () => {
    const events = runProcess([{ tokens: [], total_audio_proc_ms: 3000 }]);

    expect(events.map((event) => event.type)).toEqual([stt.SpeechEventType.RECOGNITION_USAGE]);
    expect(events[0]?.recognitionUsage?.audioDuration).toBeCloseTo(3);
  });

  it('ends speech at an endpoint after every token was retracted', () => {
    const events = runProcess([
      { tokens: [nonfinalToken('uh', 'en')] },
      { tokens: [END_TOKEN_FINAL] },
      { tokens: [finalToken('Hello.', 'en'), END_TOKEN_FINAL] },
    ]);
    const types = events
      .map((event) => event.type)
      .filter((type) => type !== stt.SpeechEventType.RECOGNITION_USAGE);

    expect(types).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('reports recognition usage without an endpoint token after transcript events', () => {
    const events = runProcess([
      { tokens: [nonfinalToken('hola', 'es')], total_audio_proc_ms: 2500 },
    ]);

    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.RECOGNITION_USAGE,
    ]);
    expect(events.at(-1)?.recognitionUsage?.audioDuration).toBeCloseTo(2.5);
  });

  it('reports recognition usage deltas and skips unchanged totals', () => {
    const events = runProcess([
      { tokens: [], total_audio_proc_ms: 3000 },
      { tokens: [], total_audio_proc_ms: 3000 },
      { tokens: [], total_audio_proc_ms: 5000 },
    ]);

    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.RECOGNITION_USAGE,
      stt.SpeechEventType.RECOGNITION_USAGE,
    ]);
    const durations = events.map((event) => event.recognitionUsage?.audioDuration);
    expect(durations).toEqual([3, 2]);
    expect(durations.reduce<number>((sum, duration) => sum + (duration ?? 0), 0)).toBeCloseTo(5);
  });

  it('still reports recognition usage on endpoint frames after transcript events', () => {
    const events = runProcess([
      {
        tokens: [finalToken('Hello world.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 1500,
      },
    ]);

    expect(events.map((event) => event.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.RECOGNITION_USAGE,
    ]);
    expect(events.at(-1)?.recognitionUsage?.audioDuration).toBeCloseTo(1.5);
  });

  it('reports final transcription tokens as output tokens and excludes control tokens', () => {
    const events = runProcess([
      {
        tokens: [finalToken('Hello', 'en'), finalToken(' world.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 500,
      },
    ]);
    const usage = events.find((event) => event.type === stt.SpeechEventType.RECOGNITION_USAGE)!;

    expect(usage.recognitionUsage?.audioDuration).toBeCloseTo(0.5);
    expect(usage.recognitionUsage?.outputTokens).toBe(2);
  });

  it('excludes non-final tokens from output token usage', () => {
    const events = runProcess([
      {
        tokens: [nonfinalToken('Hel', 'en'), nonfinalToken('lo', 'en')],
        total_audio_proc_ms: 300,
      },
      {
        tokens: [finalToken('Hello', 'en'), finalToken(' world.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 800,
      },
    ]);
    const usages = events.filter((event) => event.type === stt.SpeechEventType.RECOGNITION_USAGE);

    expect(usages[0]?.recognitionUsage?.outputTokens).toBe(0);
    expect(usages[1]?.recognitionUsage?.outputTokens).toBe(2);
  });

  it('reports output token usage incrementally across endpoints', () => {
    const events = runProcess([
      {
        tokens: [finalToken('First.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 1000,
      },
      {
        tokens: [finalToken('Second', 'en'), finalToken(' utterance.', 'en'), END_TOKEN_FINAL],
        total_audio_proc_ms: 2500,
      },
    ]);
    const usages = events.filter((event) => event.type === stt.SpeechEventType.RECOGNITION_USAGE);

    expect(usages).toHaveLength(2);
    expect(usages[0]?.recognitionUsage).toMatchObject({ audioDuration: 1, outputTokens: 1 });
    expect(usages[1]?.recognitionUsage).toMatchObject({ audioDuration: 1.5, outputTokens: 2 });
  });

  it('counts original and translated final tokens as output token usage', () => {
    const events = runProcess(
      [
        {
          tokens: [
            finalToken('Hello world.', 'en', 'original'),
            finalToken('Hola mundo.', 'es', 'translation'),
            END_TOKEN_FINAL,
          ],
          total_audio_proc_ms: 500,
        },
      ],
      { isTranslationMode: true },
    );
    const usage = events.find((event) => event.type === stt.SpeechEventType.RECOGNITION_USAGE)!;

    expect(usage.recognitionUsage?.outputTokens).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Server error frames surface as APIStatusError (covers SpeechStream.run /
// #runWS, which the processMessage-only tests above do not exercise).
// Mirrors the Python `test_recv_messages_raises_on_server_error_frame`.
// ---------------------------------------------------------------------------

async function startWebSocketServer(): Promise<{ wss: WebSocketServer; baseUrl: string }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const address = wss.address() as AddressInfo;
  return { wss, baseUrl: `ws://127.0.0.1:${address.port}` };
}

async function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
}

describe('SpeechStream config', () => {
  it('authenticates the WebSocket with a bearer header', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    const requestPromise = new Promise<{
      authorization: string | undefined;
      config: Record<string, unknown>;
    }>((resolve) => {
      wss.on('connection', (ws, request) => {
        ws.once('message', (data) => {
          resolve({
            authorization: request.headers.authorization,
            config: JSON.parse(data.toString()) as Record<string, unknown>,
          });
          ws.send(JSON.stringify({ finished: true }));
        });
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);

      const { authorization, config } = await requestPromise;
      expect(authorization).toBe('Bearer test-key');
      expect(config).not.toHaveProperty('api_key');
      expect(config.model).toBe('stt-rt-v6');

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it.each([undefined, 0, 2])(
    'serializes endpoint latency adjustment level %s',
    async (endpointLatencyAdjustmentLevel) => {
      const { wss, baseUrl } = await startWebSocketServer();
      const configPromise = new Promise<Record<string, unknown>>((resolve) => {
        wss.on('connection', (ws) => {
          ws.once('message', (data) => {
            resolve(JSON.parse(data.toString()) as Record<string, unknown>);
            ws.send(JSON.stringify({ finished: true }));
          });
        });
      });

      try {
        const soniox = new STT({
          apiKey: 'test-key',
          baseUrl,
          endpointLatencyAdjustmentLevel,
        });
        const stream = soniox.stream({
          connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
        });
        const drain = (async () => {
          for await (const _ of stream) {
            /* discard events */
          }
        })();

        const config = await configPromise;
        if (endpointLatencyAdjustmentLevel === undefined) {
          expect(config).not.toHaveProperty('endpoint_latency_adjustment_level');
        } else {
          expect(config.endpoint_latency_adjustment_level).toBe(endpointLatencyAdjustmentLevel);
        }

        stream.close();
        await drain.catch(() => {});
      } finally {
        await closeWebSocketServer(wss);
      }
    },
  );
});

async function consumeSpeechStream(stream: AsyncIterable<stt.SpeechEvent>): Promise<void> {
  for await (const _ of stream) {
    // Consume all events.
  }
}

describe('SpeechStream server errors', () => {
  it('surfaces a Soniox error frame as a non-retryable APIStatusError', async () => {
    const { wss, baseUrl } = await startWebSocketServer();

    // Reply to the initial config message after a short delay so the receive
    // loop's message listener is attached before the error frame arrives.
    wss.on('connection', (ws) => {
      ws.once('message', () => {
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              error_code: 401,
              error_message: 'Incorrect API key provided',
              total_audio_proc_ms: 0,
            }),
          );
        }, 20);
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl });
      const errorEvent = once(soniox, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;

      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      // Drain the stream so it runs to completion; fatal errors surface via the
      // STT 'error' event rather than through the event iterator.
      const drain = (async () => {
        for await (const _ of stream) {
          /* discard events */
        }
      })();

      const [{ error, recoverable }] = await errorEvent;
      expect(error).toBeInstanceOf(APIStatusError);
      const statusError = error as APIStatusError;
      expect(statusError.statusCode).toBe(401);
      expect(statusError.retryable).toBe(false);
      expect(statusError.body).not.toBeNull();
      expect(recoverable).toBe(false);

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('wraps a refused connection as APIConnectionError, not APITimeoutError', async () => {
    // Bind a port, then release it, so connecting to it is refused immediately
    // (rather than timing out). This must surface as a connection error.
    const { wss, baseUrl } = await startWebSocketServer();
    await closeWebSocketServer(wss);

    const soniox = new STT({ apiKey: 'test-key', baseUrl });
    const errorEvent = once(soniox, 'error') as Promise<Parameters<stt.STTCallbacks['error']>>;

    const stream = soniox.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
    });
    const drain = (async () => {
      for await (const _ of stream) {
        /* discard events */
      }
    })();

    const [{ error }] = await errorEvent;
    expect(error).toBeInstanceOf(APIConnectionError);
    // APITimeoutError extends APIConnectionError, so this is the discriminating check.
    expect(error).not.toBeInstanceOf(APITimeoutError);

    stream.close();
    await drain.catch(() => {});
  });
});

// ---------------------------------------------------------------------------
// Graceful end-of-audio: when the audio input ends, the stream sends an empty
// frame so the server flushes its final transcript before the socket closes,
// instead of tearing down the moment the input runs dry.
// ---------------------------------------------------------------------------

function makeFrame(samplesPerChannel = 800, sampleRate = 16000): AudioFrame {
  return new AudioFrame(new Int16Array(samplesPerChannel), sampleRate, 1, samplesPerChannel);
}

describe('SpeechStream graceful close', () => {
  it('signals end-of-audio on input end and delivers the flushed final transcript', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let sawEndOfAudioFrame = false;

    // The server withholds the final transcript until it receives the empty
    // end-of-audio text frame — so a passing assertion proves the stream waited for
    // that response rather than closing as soon as the input drained. Soniox ignores
    // an empty binary frame, so the mock does too.
    wss.on('connection', (ws) => {
      let configured = false;
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (!configured) {
          configured = true; // first message is the JSON config
          return;
        }
        if (!isBinary && data.length === 0) {
          sawEndOfAudioFrame = true;
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hello world.', language: 'en', is_final: true },
                { text: '<end>', is_final: true },
              ],
              total_audio_proc_ms: 500,
            }),
          );
          ws.send(JSON.stringify({ finished: true }));
          ws.close();
        }
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });

      stream.pushFrame(makeFrame());
      stream.endInput();

      const events: stt.SpeechEvent[] = [];
      for await (const event of stream) {
        events.push(event);
      }
      stream.close();

      expect(sawEndOfAudioFrame).toBe(true);
      const final = events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT);
      expect(final?.alternatives?.[0]?.text).toBe('Hello world.');
      expect(events.some((e) => e.type === stt.SpeechEventType.END_OF_SPEECH)).toBe(true);
    } finally {
      await closeWebSocketServer(wss);
    }
  });
});

describe('SpeechStream agent text input', () => {
  it('sends the agent text input options in the start request', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    const configPromise = new Promise<Record<string, unknown>>((resolve) => {
      wss.on('connection', (ws) => {
        ws.once('message', (data) => {
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
          ws.send(JSON.stringify({ finished: true }));
        });
      });
    });

    try {
      const soniox = new STT({
        apiKey: 'test-key',
        baseUrl,
        model: 'stt-rt-v6',
        enableAgentTextInput: true,
        endpointSensitivity: 0.3,
      });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);

      const config = await configPromise;
      expect(config.enable_agent_text_input).toBe(true);
      expect(config.endpoint_sensitivity).toBe(0.3);

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('leaves both options out of the start request by default', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    const configPromise = new Promise<Record<string, unknown>>((resolve) => {
      wss.on('connection', (ws) => {
        ws.once('message', (data) => {
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
          ws.send(JSON.stringify({ finished: true }));
        });
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);

      const config = await configPromise;
      expect(config).not.toHaveProperty('enable_agent_text_input');
      expect(config).not.toHaveProperty('endpoint_sensitivity');

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('sends the agent text as it is pushed, then the end of the segment', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    const received: Record<string, unknown>[] = [];
    const connected = new Promise<void>((resolve) => {
      wss.on('connection', (ws) => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const message = JSON.parse(data.toString()) as Record<string, unknown>;
          if (message.type === 'agent_text') {
            received.push(message);
          } else if (message.model) {
            resolve();
          }
        });
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl, enableAgentTextInput: true });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);
      await connected;

      stream.pushAgentText('Is it ');
      stream.pushAgentText('four?');
      stream.pushAgentText('', { endOfSegment: true });

      await expect.poll(() => received.length).toBe(3);
      expect(received).toEqual([
        { type: 'agent_text', text: 'Is it ' },
        { type: 'agent_text', text: 'four?' },
        { type: 'agent_text', text: '', end_of_segment: true },
      ]);

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('splits agent text over 1000 bytes, ending the segment only on the last piece', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    const received: Record<string, unknown>[] = [];
    const connected = new Promise<void>((resolve) => {
      wss.on('connection', (ws) => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const message = JSON.parse(data.toString()) as Record<string, unknown>;
          if (message.type === 'agent_text') {
            received.push(message);
          } else if (message.model) {
            resolve();
          }
        });
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl, enableAgentTextInput: true });
      const stream = soniox.stream({
        connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);
      await connected;

      const text = 'é'.repeat(800); // 1600 UTF-8 bytes
      stream.pushAgentText(text, { endOfSegment: true });

      try {
        await expect.poll(() => received.length).toBe(2);
        expect(received.map((m) => Buffer.byteLength(m.text as string))).toEqual([1000, 600]);
        expect(received.map((m) => m.text).join('')).toBe(text);
        expect(received.map((m) => m.end_of_segment)).toEqual([undefined, true]);
      } finally {
        stream.close();
        await drain.catch(() => {});
      }
    } finally {
      await closeWebSocketServer(wss);
    }
  });

  it('drops agent text pushed before the connection is open', () => {
    const soniox = new STT({
      apiKey: 'test-key',
      baseUrl: 'ws://127.0.0.1:9',
      enableAgentTextInput: true,
    });
    const stream = soniox.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
    });
    expect(() => stream.pushAgentText('hello')).not.toThrow();
    stream.close();
  });

  it('refuses agent text when the input is not enabled', () => {
    const soniox = new STT({ apiKey: 'test-key', baseUrl: 'ws://127.0.0.1:9' });
    const stream = soniox.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 1, timeoutMs: 1000 },
    });
    expect(() => stream.pushAgentText('hello')).toThrow(
      'pushAgentText requires enableAgentTextInput',
    );
    stream.close();
  });
});

describe('SpeechStream reconnect', () => {
  it('sends every frame to the new socket after a reconnect', async () => {
    const { wss, baseUrl } = await startWebSocketServer();
    let connections = 0;
    const received: number[] = [];
    let reconnected: () => void = () => {};
    const reconnectedPromise = new Promise<void>((resolve) => {
      reconnected = resolve;
    });
    wss.on('connection', (ws) => {
      connections += 1;
      const connection = connections;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          if (connection === 2) reconnected();
          return;
        }
        if (connection === 1) {
          // A transient server reset after the first frame.
          ws.close(1011, 'server reset');
          return;
        }
        const bytes = data as Buffer;
        received.push(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2)[0]!);
      });
    });

    try {
      const soniox = new STT({ apiKey: 'test-key', baseUrl });
      const stream = soniox.stream({
        connOptions: { maxRetry: 3, retryIntervalMs: 1, timeoutMs: 1000 },
      });
      const drain = consumeSpeechStream(stream);
      const frame = (id: number) => {
        const data = new Int16Array(160);
        data[0] = id;
        return new AudioFrame(data, 16000, 1, 160);
      };

      stream.pushFrame(frame(1));
      await reconnectedPromise;
      for (let id = 2; id <= 21; id += 1) {
        stream.pushFrame(frame(id));
      }
      await expect.poll(() => received.length).toBe(20);
      expect(received).toEqual(Array.from({ length: 20 }, (_, i) => i + 2));

      stream.close();
      await drain.catch(() => {});
    } finally {
      await closeWebSocketServer(wss);
    }
  });
});

describe('SpeechStream memory', () => {
  it('releases audio frames once they are sent, while the stream stays open', async () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;
    const { wss, baseUrl } = await startWebSocketServer();
    let received = 0;
    wss.on('connection', (ws) => {
      ws.on('message', (_data, isBinary) => {
        if (isBinary) received += 1;
      });
    });

    const soniox = new STT({ apiKey: 'test-key', baseUrl });
    const stream = soniox.stream({ connOptions: { maxRetry: 0 } });
    const drain = consumeSpeechStream(stream);
    try {
      const frames: WeakRef<AudioFrame>[] = [];
      for (let index = 0; index < 200; index += 1) {
        const frame = new AudioFrame(new Int16Array(160), 16000, 1, 160);
        frames.push(new WeakRef(frame));
        stream.pushFrame(frame);
      }
      await expect.poll(() => received).toBe(200);

      await expect
        .poll(() => {
          collectGarbage();
          return frames.filter((frame) => frame.deref() !== undefined).length;
        })
        .toBeLessThan(5);
    } finally {
      stream.close();
      await drain.catch(() => {});
      await closeWebSocketServer(wss);
    }
  });
});
