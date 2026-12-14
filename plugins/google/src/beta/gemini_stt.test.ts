// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as genai from '@google/genai';
import { VoiceActivityType } from '@google/genai';
import {
  APIConnectionError,
  APIStatusError,
  AgentSessionEventTypes,
  type ChatContext,
  type ChatMessage,
  DEFAULT_API_CONNECT_OPTIONS,
  stt,
  voice,
} from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STT, type STTOptions, _isSessionDurationClose, _smartTurnText } from './gemini_stt.js';

type ServerFrame = Pick<genai.LiveServerMessage, 'serverContent' | 'voiceActivity'>;
type Interaction = {
  status: string;
  output_text: string;
  steps: Array<{ content: Array<{ type: string; annotations?: Annotation[] }> }>;
};
type Annotation = {
  type: 'word_info';
  text: string;
  start_offset?: string;
  end_offset?: string;
  speaker?: string;
  language_code?: string;
};

const mocks = vi.hoisted(() => ({
  messages: [] as ServerFrame[],
  clientOptions: [] as genai.GoogleGenAIOptions[],
  connectArgs: [] as Array<{ model: string; config: genai.LiveConnectConfig }>,
  interactionsCreate: vi.fn(),
  sendRealtimeInput: vi.fn(),
  sessionClose: vi.fn(),
  clientClose: vi.fn(),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof genai>();
  return {
    ...actual,
    GoogleGenAI: class {
      interactions = { create: mocks.interactionsCreate };
      live = {
        connect: async ({
          model,
          config,
          callbacks,
        }: {
          model: string;
          config: genai.LiveConnectConfig;
          callbacks: {
            onopen: () => void;
            onmessage: (message: ServerFrame) => void;
            onclose: (event: CloseEvent) => void;
          };
        }) => {
          mocks.connectArgs.push({ model, config });
          callbacks.onopen();
          setTimeout(() => {
            for (const message of mocks.messages) callbacks.onmessage(message);
            callbacks.onclose({ code: 1000, reason: '' } as CloseEvent);
          });
          return {
            sendRealtimeInput: mocks.sendRealtimeInput,
            close: mocks.sessionClose,
          };
        },
      };
      close = mocks.clientClose;

      constructor(options: genai.GoogleGenAIOptions) {
        mocks.clientOptions.push(options);
      }
    },
  };
});

function message(
  serverContent?: ServerFrame['serverContent'],
  voiceActivity?: ServerFrame['voiceActivity'],
): ServerFrame {
  return { serverContent, voiceActivity };
}

function activity(voiceActivityType: VoiceActivityType, audioOffset?: string): ServerFrame {
  return message(undefined, { voiceActivityType, audioOffset });
}

function frame(samples = 160, sampleRate = 16000): AudioFrame {
  return new AudioFrame(new Int16Array(samples), sampleRate, 1, samples);
}

class TestAudioInput extends voice.AudioInput {
  readonly #controller: ReadableStreamDefaultController<AudioFrame>;

  constructor() {
    super();
    let controller!: ReadableStreamDefaultController<AudioFrame>;
    this.multiStream.addInputStream(
      new ReadableStream<AudioFrame>({
        start(streamController) {
          controller = streamController;
        },
      }),
    );
    this.#controller = controller;
  }

  push(audio: AudioFrame): void {
    this.#controller.enqueue(audio);
  }
}

async function drain(
  messages: ServerFrame[],
  options: Partial<STTOptions> = {},
  frames: AudioFrame[] = [frame()],
): Promise<stt.SpeechEvent[]> {
  mocks.messages = messages;
  const stream = new STT({ apiKey: 'test-key', ...options }).stream();
  for (const audio of frames) stream.pushFrame(audio);
  stream.endInput();
  const events: stt.SpeechEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function texts(events: stt.SpeechEvent[], eventType: stt.SpeechEventType): string[] {
  return events
    .filter((event) => event.type === eventType)
    .map((event) => event.alternatives![0].text);
}

function speechTypes(events: stt.SpeechEvent[]): stt.SpeechEventType[] {
  return events
    .filter((event) => event.type !== stt.SpeechEventType.RECOGNITION_USAGE)
    .map((event) => event.type);
}

function word(
  text: string,
  start?: string,
  end?: string,
  speaker?: string,
  languageCode = 'en',
): Annotation {
  return {
    type: 'word_info',
    text,
    start_offset: start,
    end_offset: end,
    speaker,
    language_code: languageCode,
  };
}

function interaction(
  text: string,
  annotations: Annotation[] = [],
  status = 'completed',
): Interaction {
  return {
    status,
    output_text: text,
    steps: [{ content: [{ type: 'audio' }] }, { content: [{ type: 'text', annotations }] }],
  };
}

async function recognize(
  result: Interaction,
  options: Partial<STTOptions> = {},
  audio: AudioFrame = frame(),
) {
  mocks.interactionsCreate.mockResolvedValueOnce(result);
  const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k', ...options });
  const event = await googleSTT.recognize(audio);
  return {
    event,
    request: mocks.interactionsCreate.mock.calls.at(-1)![0] as Record<string, unknown>,
    requestOptions: mocks.interactionsCreate.mock.calls.at(-1)![1] as Record<string, unknown>,
  };
}

describe('Gemini STT', () => {
  beforeEach(() => {
    mocks.messages = [];
    mocks.clientOptions.length = 0;
    mocks.connectArgs.length = 0;
    mocks.interactionsCreate.mockReset();
    mocks.sendRealtimeInput.mockReset();
    mocks.sessionClose.mockReset();
    mocks.clientClose.mockReset();
  });

  it('emits the finalized transcript on arrival', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'Greetings.' } }),
      message({ interimInputTranscription: { text: 'Greetings, welcome' } }),
      message({ inputTranscription: { text: 'Greetings, welcome to the age of AI.' } }),
      message({ generationComplete: true }),
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([
      'Greetings, welcome to the age of AI.',
    ]);
    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual([
      'Greetings.',
      'Greetings, welcome',
    ]);
  });

  it('finalizes each turn separately', async () => {
    const events = await drain([
      message({ inputTranscription: { text: 'First utterance.' } }),
      message({ generationComplete: true }),
      message({ inputTranscription: { text: 'Second utterance.' } }),
      message({ generationComplete: true }),
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([
      'First utterance.',
      'Second utterance.',
    ]);
  });

  it('keeps back-to-back finals separate without a completion signal', async () => {
    const events = await drain([
      message({ inputTranscription: { text: 'First utterance.' } }),
      message({ inputTranscription: { text: 'Second utterance.' } }),
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([
      'First utterance.',
      'Second utterance.',
    ]);
    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('emits voice activity speech boundaries without duplicating them for a late final', async () => {
    const events = await drain([
      activity(VoiceActivityType.ACTIVITY_START),
      message({ interimInputTranscription: { text: 'hello' } }),
      activity(VoiceActivityType.ACTIVITY_END),
      message({ inputTranscription: { text: 'Hello.' } }),
      message({ turnComplete: true }),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['Hello.']);
  });

  it('preserves voice activity audio offsets', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(10_000);
    mocks.messages = [
      activity(VoiceActivityType.ACTIVITY_START, '0.250s'),
      message({ inputTranscription: { text: 'Hello.' } }),
      activity(VoiceActivityType.ACTIVITY_END, '1.400s'),
      message({ turnComplete: true }),
    ];
    const stream = new STT({ apiKey: 'test-key' }).stream();
    stream.startTimeOffset = 7;
    stream.pushFrame(frame());
    stream.endInput();
    const events: stt.SpeechEvent[] = [];
    for await (const event of stream) events.push(event);

    const start = events.find((event) => event.type === stt.SpeechEventType.START_OF_SPEECH)!;
    const end = events.find((event) => event.type === stt.SpeechEventType.END_OF_SPEECH)!;
    expect(start.speechStartTime).toBe(10_250);
    expect(end.alternatives?.[0].endTime).toBeCloseTo(8.4);
  });

  it('infers speech boundaries from turn transcripts without voice activity', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'first' } }),
      message({ inputTranscription: { text: 'First.' } }),
      message({ generationComplete: true }),
      message({ inputTranscription: { text: 'Second.' } }),
      message({ turnComplete: true }),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('deduplicates duplicate and unmatched voice activity events', async () => {
    const events = await drain([
      activity(VoiceActivityType.ACTIVITY_END),
      activity(VoiceActivityType.ACTIVITY_START),
      activity(VoiceActivityType.ACTIVITY_START),
      message({ inputTranscription: { text: 'One.' } }),
      message({ turnComplete: true }),
      activity(VoiceActivityType.ACTIVITY_END),
      message({ inputTranscription: { text: 'Two.' } }),
      message({ turnComplete: true }),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('orders combined voice activity and server content and preserves the end offset', async () => {
    const events = await drain([
      message(
        { interimInputTranscription: { text: 'hi' } },
        { voiceActivityType: VoiceActivityType.ACTIVITY_START },
      ),
      message(
        { inputTranscription: { text: 'Hi.' }, turnComplete: true },
        { voiceActivityType: VoiceActivityType.ACTIVITY_END, audioOffset: '0.800s' },
      ),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    const end = events.find((event) => event.type === stt.SpeechEventType.END_OF_SPEECH)!;
    expect(end.alternatives?.[0].endTime).toBeCloseTo(0.8);
  });

  it('emits no speech boundaries for a bare completion', async () => {
    expect(speechTypes(await drain([message({ generationComplete: true })]))).toEqual([]);
  });

  it.each([
    [VoiceActivityType.TYPE_UNSPECIFIED, 2],
    [VoiceActivityType.ACTIVITY_START, 0],
    [VoiceActivityType.ACTIVITY_END, 0],
  ])('treats voice activity %s as provider progress as appropriate', async (type, retries) => {
    const stream = new STT({ apiKey: 'test-key' }).stream({
      connOptions: { ...DEFAULT_API_CONNECT_OPTIONS, maxRetry: 2 },
    });
    const internals = stream as unknown as { _numRetries: number };
    internals._numRetries = 2;
    mocks.messages = [activity(type)];
    stream.pushFrame(frame());
    stream.endInput();
    for await (const _event of stream) {
      // drain
    }
    expect(internals._numRetries).toBe(retries);
  });

  it('preserves the end offset when a final and activity end share a message', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'hi' } }),
      message(
        { inputTranscription: { text: 'Hi.' } },
        { voiceActivityType: VoiceActivityType.ACTIVITY_END, audioOffset: '1.250s' },
      ),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    const end = events.find((event) => event.type === stt.SpeechEventType.END_OF_SPEECH)!;
    expect(end.alternatives?.[0].endTime).toBeCloseTo(1.25);
  });

  it('clears pending-final state after an unchanged smart document', async () => {
    const events = await drain(
      [
        activity(VoiceActivityType.ACTIVITY_START),
        message({ interimInputTranscription: { text: 'hello' } }),
        message({ inputTranscription: { text: 'Hello.' } }),
        activity(VoiceActivityType.ACTIVITY_END),
        message({ turnComplete: true }),
        activity(VoiceActivityType.ACTIVITY_START),
        message({ interimInputTranscription: { text: 'undo that' } }),
        activity(VoiceActivityType.ACTIVITY_END),
        message({ inputTranscription: { text: 'Hello.' } }),
        message({ turnComplete: true }),
        message({ inputTranscription: { text: 'Hello. Add a reminder.' } }),
        message({ turnComplete: true }),
      ],
      { mode: 'smart' },
    );

    expect(
      speechTypes(events).filter((type) => type === stt.SpeechEventType.START_OF_SPEECH),
    ).toHaveLength(3);
    expect(
      speechTypes(events).filter((type) => type === stt.SpeechEventType.END_OF_SPEECH),
    ).toHaveLength(3);
  });

  it('waits for activity end after completion when speech activity was explicit', async () => {
    const events = await drain([
      activity(VoiceActivityType.ACTIVITY_START, '0.200s'),
      message({ inputTranscription: { text: 'Hello.' } }),
      message({ generationComplete: true }),
      activity(VoiceActivityType.ACTIVITY_END, '1.750s'),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    const end = events.find((event) => event.type === stt.SpeechEventType.END_OF_SPEECH)!;
    expect(end.alternatives?.[0].endTime).toBeCloseTo(1.75);
  });

  it('closes transcript-inferred speech on generation complete', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'hello' } }),
      message({ generationComplete: true }),
    ]);

    expect(speechTypes(events)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['hello']);
  });

  it.each([
    [
      'commits a turn from Gemini voice activity speech events',
      [
        activity(VoiceActivityType.ACTIVITY_START),
        message({ interimInputTranscription: { text: 'hello' } }),
        activity(VoiceActivityType.ACTIVITY_END),
        message({ inputTranscription: { text: 'Hello there.' } }),
        message({ turnComplete: true }),
      ],
    ],
    [
      'commits one turn when the final follows activity end and turn complete',
      [
        activity(VoiceActivityType.ACTIVITY_START),
        activity(VoiceActivityType.ACTIVITY_END),
        message({ turnComplete: true }),
        message({ inputTranscription: { text: 'Hello there.' } }),
        message({ turnComplete: true }),
      ],
    ],
  ])('%s with STT turn detection', async (_name, serverMessages) => {
    mocks.messages = serverMessages;
    const googleSTT = new STT({ apiKey: 'test-key' });
    const llm = new voice.testing.FakeLLM([
      { input: 'Hello there.', content: 'Hi!', ttft: 0, duration: 0 },
    ]);
    const committedTurns: string[] = [];
    const userStates: string[] = [];

    class TestAgent extends voice.Agent {
      override async onUserTurnCompleted(
        _turnCtx: ChatContext,
        newMessage: ChatMessage,
      ): Promise<void> {
        committedTurns.push(newMessage.textContent ?? '');
      }
    }

    const session = new voice.AgentSession({
      stt: googleSTT,
      llm,
      vad: null,
      turnHandling: {
        turnDetection: 'stt',
        endpointing: { minDelay: 0, maxDelay: 100 },
      },
    });
    const audioInput = new TestAudioInput();
    session.input.audio = audioInput;
    session.on(AgentSessionEventTypes.UserStateChanged, (event) => userStates.push(event.newState));
    await session.start({ agent: new TestAgent({ instructions: 'test' }) });
    try {
      audioInput.push(frame());
      await vi.waitFor(() => expect(committedTurns).toEqual(['Hello there.']));
    } finally {
      await session.close();
      await googleSTT.close();
    }

    expect(userStates.filter((state) => state === 'speaking')).toHaveLength(1);
    expect(userStates.at(-1)).toBe('listening');
  });

  it('does not concatenate cumulative interims', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'I am' } }),
      message({ interimInputTranscription: { text: 'I am a human' } }),
    ]);
    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual(['I am', 'I am a human']);
  });

  it('commits an interim-only turn', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'hello there' } }),
      message({ generationComplete: true }),
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['hello there']);
  });

  it('does not duplicate a final when completion follows it', async () => {
    const events = await drain([
      message({ interimInputTranscription: { text: 'hello' } }),
      message({ inputTranscription: { text: 'Hello.' } }),
      message({ generationComplete: true }),
    ]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['Hello.']);
  });

  it('emits nothing for a completion without a transcript', async () => {
    const events = await drain([message({ generationComplete: true })]);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([]);
  });

  it('reports detected and configured languages', async () => {
    const detected = await drain([
      message({ inputTranscription: { text: 'bonjour', languageCode: 'fr-FR' } }),
    ]);
    const configured = await drain([message({ inputTranscription: { text: 'hi' } })]);
    expect(detected.find((event) => event.alternatives)?.alternatives![0].language).toBe('fr-FR');
    expect(configured.find((event) => event.alternatives)?.alternatives![0].language).toBe('en-US');
  });

  const goAway =
    'received 1008 (policy violation) Connection aborted because the client failed to ' +
    'close the connection after receiving a GoAway signal once the session duration ' +
    'limit was reached';

  it.each([
    [new Error(goAway), true],
    [new Error('1008 None. ... after receiving a GoAway signal once the session durat'), true],
    [new Error('1007 The requested combination of response modalities is not supported'), false],
    [new Error('429 RESOURCE_EXHAUSTED'), false],
  ])('classifies session-duration close %#', (error, expected) => {
    expect(_isSessionDurationClose(error)).toBe(expected);
  });

  it('sends smart mode to the live session', async () => {
    await drain([message({ turnComplete: true })], {
      model: 'gemini-transcribe-live-1',
      mode: 'smart',
    });
    expect(mocks.connectArgs[0]!.model).toBe('gemini-transcribe-live-1');
    expect(mocks.connectArgs[0]!.config.inputAudioTranscription?.mode).toBe('SMART');
  });

  it('reports only each smart turn change and clears deletion instructions', async () => {
    const events = await drain(
      [
        message({ interimInputTranscription: { text: 'book a flight' } }),
        message({ inputTranscription: { text: 'Book a flight.' } }),
        message({ turnComplete: true }),
        message({ interimInputTranscription: { text: 'to paris' } }),
        message({ inputTranscription: { text: 'Book a flight to Paris.' } }),
        message({ turnComplete: true }),
        message({ interimInputTranscription: { text: 'delete that' } }),
        message({ inputTranscription: { text: 'Book a flight.' } }),
        message({ turnComplete: true }),
        message({ interimInputTranscription: { text: 'clear it' } }),
        message({ inputTranscription: {} }),
        message({ turnComplete: true }),
      ],
      { mode: 'smart' },
    );
    const finals = events.filter((event) => event.type === stt.SpeechEventType.FINAL_TRANSCRIPT);
    expect(finals.map((event) => event.alternatives![0].text)).toEqual([
      'Book a flight.',
      'to Paris.',
      '',
      '',
    ]);
    expect(finals.map((event) => event.alternatives![0].metadata)).toEqual([
      { document: 'Book a flight.' },
      { document: 'Book a flight to Paris.' },
      { document: 'Book a flight.' },
      { document: '' },
    ]);
    const transcriptEvents = events
      .filter((event) => event.alternatives)
      .map((event) => [event.type, event.alternatives![0].text]);
    for (const instruction of ['delete that', 'clear it']) {
      const index = transcriptEvents.findIndex(
        ([type, text]) => type === stt.SpeechEventType.INTERIM_TRANSCRIPT && text === instruction,
      );
      expect(transcriptEvents.slice(index + 1, index + 3)).toEqual([
        [stt.SpeechEventType.INTERIM_TRANSCRIPT, ''],
        [stt.SpeechEventType.FINAL_TRANSCRIPT, ''],
      ]);
    }
  });

  it('does not commit a smart spoken instruction without a document final', async () => {
    const events = await drain(
      [
        message({ interimInputTranscription: { text: 'delete that' } }),
        message({ turnComplete: true }),
      ],
      { mode: 'smart' },
    );
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([]);
    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual(['delete that', '']);
  });

  it('clears a smart instruction when the document is unchanged', async () => {
    const events = await drain(
      [
        message({ inputTranscription: { text: 'Book a flight.' } }),
        message({ turnComplete: true }),
        message({ interimInputTranscription: { text: 'undo that' } }),
        message({ inputTranscription: { text: 'Book a flight.' } }),
        message({ turnComplete: true }),
      ],
      { mode: 'smart' },
    );
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['Book a flight.']);
    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT).slice(-2)).toEqual([
      'undo that',
      '',
    ]);
  });

  it.each([
    ['', 'Book a flight.', 'Book a flight.'],
    ['', '.NET is supported.', '.NET is supported.'],
    ['Book a flight.', 'Book a flight to Paris.', 'to Paris.'],
    ['Book a flight.', 'Book a flight. To Paris.', 'To Paris.'],
    ['Book a flight to Paris.', 'Book a flight to Rome.', 'Rome.'],
    ['I like Paris.', 'I like Parisian.', 'Parisian.'],
    ['The meeting is Monday in room 42.', 'The meeting is Tuesday in room 42.', 'Tuesday'],
    ['Take notes. Send them.', 'Take notes.', ''],
    ['Hello world.', 'Hello', ''],
    ['Hello world.', '', ''],
    ['Use C++.', 'Use C#.', 'C#.'],
    ['The temperature is -5.', 'The temperature is 5.', '5.'],
    ['。', '。。', '。'],
    ['我想订机票。', '我想订机票。去巴黎。', '去巴黎。'],
    ['我想去巴黎。', '我想去罗马。', '罗马'],
    ['東京に行きたい。', '東京に行きたい。明日。', '明日。'],
    ['Order 寿司 please.', 'Order 寿司 and 天ぷら please.', 'and 天ぷら'],
    ['ข้าว', 'ข่าว', 'ข่าว'],
    ['ฉันกินข้าว', 'ฉันกินข้าว แล้ว', 'แล้ว'],
    ['在庫は１５個です。', '在庫は２５個です。', '２５'],
    ['１．０', '１．５', '１．５'],
    ['ฉันกินข้าวกับไก่', 'ฉันชอบข้าวกับไข่', 'ฉันชอบข้าวกับไข่'],
    ['编号是１，２，３。', '编号是１，３。', ''],
    ['编号是１，２。', '编号是１，２，３。', '３。'],
    ['価格は１，２００円。', '価格は１，３００円。', '１，３００'],
    ['価格は１，２００円。', '価格は２００円。', '２００'],
    ['Yes. No. Yes. Yes.', 'Yes. Yes. Yes.', ''],
    ['Take 5 mg.', 'Take .5 mg.', '.5'],
    ['Use NET.', 'Use .NET.', '.NET.'],
    ['Use a factor (5).', 'Use a factor (.5).', '(.5).'],
    ['and then', '...and then', ''],
    ['ខ្ញុំចង់', 'ខ្ញុំចង់ទៅ', 'ទៅ'],
    ['ကျွန်', 'ကျွန်သွား', 'သွား'],
    ['ខ្ញុំចង់ទៅ', 'ខ្ញុំចង់មក', 'ខ្ញុំចង់មក'],
    ['၁၀၀ ကျပ်', '၂၀၀ ကျပ်', '၂၀၀'],
    ['၁၀၀ ကျပ်', '၁၀ ကျပ်', '၁၀'],
    ['ราคา๑๒๐บาท', 'ราคา๑๓๐บาท', '๑๓๐'],
    ['១,២០០', '១,៣០០', '១,៣០០'],
  ])('diffs smart documents %#', (previous, document, expected) => {
    expect(_smartTurnText(previous, document)).toBe(expected);
  });

  it('reports live audio usage at finals and teardown', async () => {
    mocks.messages = [
      message({ inputTranscription: { text: 'hello' } }),
      message({ turnComplete: true }),
    ];
    const googleSTT = new STT({ apiKey: 'test-key' });
    const metrics: Array<{ audioDurationMs: number; streamed: boolean; metadata?: unknown }> = [];
    googleSTT.on('metrics_collected', (metric) => metrics.push(metric));
    const stream = googleSTT.stream();
    for (let index = 0; index < 3; index++) stream.pushFrame(frame());
    stream.endInput();
    const events: stt.SpeechEvent[] = [];
    for await (const event of stream) events.push(event);
    const usage = events.filter((event) => event.recognitionUsage);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['hello']);
    expect(usage.length).toBeGreaterThanOrEqual(1);
    expect(
      usage.reduce((sum, event) => sum + event.recognitionUsage!.audioDuration, 0),
    ).toBeCloseTo(0.03);
    expect(metrics.reduce((sum, metric) => sum + metric.audioDurationMs, 0)).toBe(30);
    expect(metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          streamed: true,
          metadata: { modelProvider: 'google', modelName: googleSTT.model },
        }),
      ]),
    );
  });

  it('reports usage every five seconds during long silence', async () => {
    const events = await drain(
      [message({ turnComplete: true })],
      {},
      Array.from({ length: 502 }, () => frame()),
    );
    const usage = events.filter((event) => event.recognitionUsage);
    expect(usage.length).toBeGreaterThanOrEqual(2);
    expect(usage[0]!.recognitionUsage!.audioDuration).toBeGreaterThanOrEqual(5);
    expect(
      usage.reduce((sum, event) => sum + event.recognitionUsage!.audioDuration, 0),
    ).toBeCloseTo(5.02);
  });

  it('builds one shared client for streams and closes it', async () => {
    const googleSTT = new STT({ apiKey: 'k' });
    for (let index = 0; index < 2; index++) {
      mocks.messages = [message({ turnComplete: true })];
      const stream = googleSTT.stream();
      stream.pushFrame(frame());
      stream.endInput();
      for await (const _event of stream) {
        // drain
      }
    }
    await googleSTT.close();
    expect(mocks.clientOptions).toHaveLength(1);
    expect(mocks.connectArgs).toHaveLength(2);
    expect(mocks.clientClose).toHaveBeenCalledOnce();
  });

  it('keeps v1beta defaults and lets chosen API versions win', async () => {
    const original = process.env.GOOGLE_GENAI_API_VERSION;
    try {
      delete process.env.GOOGLE_GENAI_API_VERSION;
      new STT({ apiKey: 'k' });
      new STT({ apiKey: 'k', httpOptions: { apiVersion: 'v1alpha' } });
      process.env.GOOGLE_GENAI_API_VERSION = 'v1alpha';
      new STT({ apiKey: 'k' });
      process.env.GOOGLE_GENAI_API_VERSION = '';
      new STT({ apiKey: 'k' });
      expect(mocks.clientOptions.map((options) => options.httpOptions?.apiVersion)).toEqual([
        'v1beta',
        'v1alpha',
        'v1alpha',
        'v1beta',
      ]);
    } finally {
      if (original === undefined) delete process.env.GOOGLE_GENAI_API_VERSION;
      else process.env.GOOGLE_GENAI_API_VERSION = original;
    }
  });

  it('keeps Vertex on its own API version', () => {
    new STT({ vertexai: true, project: 'p', location: 'eu' });
    expect(mocks.clientOptions).toHaveLength(1);
    expect(mocks.clientOptions[0]).toMatchObject({
      enterprise: true,
      location: 'eu',
      httpOptions: { apiVersion: 'v1beta1' },
    });
  });

  it('returns unary words with timestamps, speakers, bounds, and detected language', async () => {
    const { event, request, requestOptions } = await recognize(
      interaction('hi there', [
        word('hi', '0.100s', '0.300s', 'spk_1'),
        word('there', '0.350s', '0.700s', 'spk_2'),
      ]),
      { wordTimestamps: true, diarization: true },
    );
    expect(request).toMatchObject({
      model: 'gemini-transcribe-1',
      store: false,
      input: [{ type: 'audio', mime_type: 'audio/wav' }],
      generation_config: {
        transcription_config: {
          language_codes: ['en-US'],
          mode: {
            type: 'verbatim',
            timestamp_granularities: ['word'],
            diarization_mode: 'speaker',
          },
        },
      },
    });
    expect(requestOptions.timeout).toBeGreaterThan(0);
    const data = event.alternatives![0];
    expect(data.text).toBe('hi there');
    expect(
      data.words?.map(({ text, startTime, endTime, speakerId }) => [
        text,
        startTime,
        endTime,
        speakerId,
      ]),
    ).toEqual([
      ['hi', 0.1, 0.3, 'spk_1'],
      ['there', 0.35, 0.7, 'spk_2'],
    ]);
    expect([data.startTime, data.endTime, data.speakerId, data.language]).toEqual([
      0.1,
      0.7,
      null,
      'en',
    ]);
  });

  it('asks for word timestamps for diarization', async () => {
    const { request } = await recognize(interaction('hi'), { diarization: true });
    expect(request).toMatchObject({
      generation_config: {
        transcription_config: {
          mode: {
            type: 'verbatim',
            timestamp_granularities: ['word'],
            diarization_mode: 'speaker',
          },
        },
      },
    });
  });

  it('does not treat segment annotations as words and uses their detected language', async () => {
    const { event, request } = await recognize(
      interaction('hola amigos', [word('hola amigos', undefined, undefined, undefined, 'es')]),
      { language: null },
    );
    expect(request).toMatchObject({
      generation_config: { transcription_config: { mode: 'verbatim' } },
    });
    expect(event.alternatives![0].words).toBeUndefined();
    expect(event.alternatives![0].language).toBe('es');
  });

  it.each(['failed', 'incomplete'])('rejects a unary %s interaction', async (status) => {
    mocks.interactionsCreate.mockResolvedValueOnce(interaction('partial', [], status));
    const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k' });
    await expect(googleSTT.recognize(frame())).rejects.toThrow(status);
  });

  it('sends unary smart mode, vocabulary, and no language hint', async () => {
    const { event, request } = await recognize(interaction('Hello world.'), {
      mode: 'smart',
      language: null,
      customVocabulary: ['LiveKit'],
    });
    expect(request).toMatchObject({
      generation_config: {
        transcription_config: { custom_vocabulary: ['LiveKit'], mode: 'smart' },
      },
    });
    expect(event.alternatives![0].text).toBe('Hello world.');
  });

  it('uses languageCodes when unary annotations have no language', async () => {
    const { event } = await recognize(interaction('hola'), { languageCodes: ['es-ES'] });
    expect(event.alternatives![0].language).toBe('es-ES');
  });

  it.each(['gemini-transcribe-1', 'models/gemini-transcribe-1'])(
    'detects unary model %s and refuses streaming',
    (model) => {
      const googleSTT = new STT({ model, apiKey: 'k' });
      expect(googleSTT.capabilities.streaming).toBe(false);
      expect(googleSTT.capabilities.interimResults).toBe(false);
      expect(() => googleSTT.stream()).toThrow('does not stream');
    },
  );

  it.each(['gemini-transcribe-live-1', 'gemini-3.5-transcribe-live'])(
    'refuses unary recognition for live model %s',
    async (model) => {
      const googleSTT = new STT({ model, apiKey: 'k' });
      expect(googleSTT.capabilities.streaming).toBe(true);
      await expect(googleSTT.recognize(frame())).rejects.toThrow('only supports streaming');
    },
  );

  it.each([
    { model: 'gemini-transcribe-live-1', diarization: true },
    { model: 'gemini-transcribe-live-1', wordTimestamps: true },
    { model: 'gemini-transcribe-1', mode: 'smart', diarization: true },
    { model: 'gemini-transcribe-1', diarization: true, customVocabulary: ['x'] },
    { model: 'gemini-transcribe-1', wordTimestamps: true, customVocabulary: ['x'] },
  ] as Partial<STTOptions>[])('validates word options %#', (options) => {
    expect(() => new STT({ apiKey: 'k', ...options })).toThrow(TypeError);
  });

  it('reports model-specific timestamp and diarization capabilities', () => {
    expect(
      new STT({ model: 'gemini-transcribe-1', wordTimestamps: true, apiKey: 'k' }).capabilities,
    ).toMatchObject({ streaming: false, alignedTranscript: 'word', diarization: false });
    expect(
      new STT({ model: 'gemini-transcribe-1', diarization: true, apiKey: 'k' }).capabilities,
    ).toMatchObject({ streaming: false, alignedTranscript: 'word', diarization: true });
  });

  it('rejects unary diarization over 15 minutes', async () => {
    const oversized = {
      data: new Int16Array(),
      sampleRate: 16000,
      channels: 1,
      samplesPerChannel: 16000 * 901,
    } as AudioFrame;
    const googleSTT = new STT({
      model: 'gemini-transcribe-1',
      diarization: true,
      apiKey: 'k',
    });
    await expect(googleSTT.recognize(oversized)).rejects.toThrow('diarizes at most');
    expect(mocks.interactionsCreate).not.toHaveBeenCalled();
  });

  it('checks inline size before encoding', async () => {
    const oversized = {
      data: new Int16Array(),
      sampleRate: 16000,
      channels: 1,
      samplesPerChannel: 40_000_000,
    } as AudioFrame;
    const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k' });
    await expect(googleSTT.recognize(oversized)).rejects.toThrow('inline request limit');
    expect(mocks.interactionsCreate).not.toHaveBeenCalled();
  });

  it('applies the inline limit when word timestamps are enabled', async () => {
    const oversized = {
      data: new Int16Array(),
      sampleRate: 16000,
      channels: 1,
      samplesPerChannel: 40_000_000,
    } as AudioFrame;
    const googleSTT = new STT({
      model: 'gemini-transcribe-1',
      wordTimestamps: true,
      apiKey: 'k',
    });
    await expect(googleSTT.recognize(oversized)).rejects.toThrow('inline request limit');
    expect(mocks.interactionsCreate).not.toHaveBeenCalled();
  });

  it.each([
    [160, 16000],
    [4801, 48000],
    [0, 16000],
  ])(
    'computes encoded size from the resampled audio for %s samples at %s Hz',
    async (samples, rate) => {
      const { request } = await recognize(interaction('hi'), {}, frame(samples, rate));
      const encoded = (request.input as Array<{ data: string }>)[0]!.data;
      const wav = Buffer.from(encoded, 'base64');
      expect(encoded).toHaveLength(4 * Math.ceil(wav.byteLength / 3));
      expect(wav.byteLength).toBe(44 + wav.readUInt32LE(40));
    },
  );

  it.each([403, 429])('maps unary status %s without provider text', async (status) => {
    const providerError = Object.assign(new Error('denied provider transcript'), { status });
    mocks.interactionsCreate.mockRejectedValueOnce(providerError);
    const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k' });
    try {
      await googleSTT.recognize(frame());
      throw new Error('expected recognize to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(APIStatusError);
      expect((error as APIStatusError).statusCode).toBe(status);
      expect((error as APIStatusError).retryable).toBe(status === 429);
      expect(String(error)).not.toContain('denied provider transcript');
    }
  });

  it('maps unary transport failures to connection errors', async () => {
    mocks.interactionsCreate.mockRejectedValueOnce(new Error('private payload'));
    const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k' });
    await expect(googleSTT.recognize(frame())).rejects.toBeInstanceOf(APIConnectionError);
  });

  it('resamples unary audio to the configured rate', async () => {
    const { request } = await recognize(interaction('hi'), {}, frame(4800, 48000));
    const encoded = (request.input as Array<{ data: string }>)[0]!.data;
    const wav = Buffer.from(encoded, 'base64');
    expect(wav.readUInt32LE(24)).toBe(16000);
  });

  it.each([
    ['gemini-transcribe-1', undefined, 'us'],
    ['gemini-transcribe-1', 'eu', 'eu'],
    ['gemini-3.5-transcribe-live', undefined, 'global'],
  ])('uses model-specific Vertex location for %s / %s', (model, location, expected) => {
    new STT({ model, vertexai: true, project: 'p', location });
    expect(mocks.clientOptions.at(-1)!.location).toBe(expected);
  });

  it('uses the request timeout from httpOptions, else the default', async () => {
    const configured = await recognize(interaction('hi', []), { httpOptions: { timeout: 60000 } });
    expect(configured.requestOptions.timeout).toBe(60000);
    const fallback = await recognize(interaction('hi', []));
    expect(fallback.requestOptions.timeout).toBe(DEFAULT_API_CONNECT_OPTIONS.timeoutMs);
  });

  it('holds a bad credentials file until recognize() instead of rejecting unhandled', async () => {
    const googleSTT = new STT({
      model: 'gemini-transcribe-1',
      credentialsPath: 'does-not-exist/credentials.json',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(googleSTT.recognize(frame())).rejects.toThrow();
    await googleSTT.close();
  });

  it('sends every frame of a multi-frame clip once', async () => {
    mocks.interactionsCreate.mockResolvedValueOnce(interaction('hi', []));
    const googleSTT = new STT({ model: 'gemini-transcribe-1', apiKey: 'k' });
    await googleSTT.recognize(Array.from({ length: 50 }, () => frame(320)));
    const request = mocks.interactionsCreate.mock.calls.at(-1)![0] as {
      input: Array<{ data: string }>;
    };
    expect(Buffer.from(request.input[0]!.data, 'base64').byteLength).toBe(44 + 50 * 320 * 2);
  });
});
