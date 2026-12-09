// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioTrackFeature } from '@livekit/protocol';
import {
  AudioFrame,
  AudioStream,
  type FrameProcessor,
  type RemoteTrack,
  type RemoteTrackPublication,
  type Room,
  RoomEvent,
  TrackSource,
} from '@livekit/rtc-node';
import { EventEmitter } from 'node:events';
import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentInput } from '../io.js';
import { ParticipantAudioInputStream } from './_input.js';

const audioStreams = vi.hoisted(() => [] as ReadableStream<AudioFrame>[]);
const audioStreamLifecycle = vi.hoisted(() => [] as string[]);

vi.mock('@livekit/rtc-node', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    AudioStream: vi.fn(function MockAudioStream() {
      audioStreamLifecycle.push('create');
      const stream = audioStreams.shift();
      if (!stream) {
        throw new Error('No mock audio stream configured');
      }
      return stream;
    }),
  };
});

const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

function createAudioStream(onCancel?: () => void | Promise<void>) {
  let controller!: ReadableStreamDefaultController<AudioFrame>;
  const stream = new ReadableStream<AudioFrame>({
    start(streamController) {
      controller = streamController;
    },
    cancel: onCancel,
  });
  return { stream, controller: () => controller };
}

function createFrame(value: number): AudioFrame {
  return new AudioFrame(new Int16Array([value]), 24000, 1, 1);
}

function createParticipantInput(
  frameProcessor?: FrameProcessor<AudioFrame>,
  onCancel?: () => void | Promise<void>,
) {
  const source = createAudioStream(onCancel);
  audioStreams.push(source.stream);

  const track = {} as RemoteTrack;
  const publication = {
    sid: 'microphone-track',
    source: TrackSource.SOURCE_MICROPHONE,
    track: track as RemoteTrack | null,
  } as RemoteTrackPublication;
  const participant = {
    identity: 'caller',
    trackPublications: new Map([[publication.sid, publication]]),
  };
  const emitter = new EventEmitter();
  const room = {
    remoteParticipants: new Map([[participant.identity, participant]]),
    on: vi.fn((event, listener) => emitter.on(event, listener)),
    off: vi.fn((event, listener) => emitter.off(event, listener)),
    emit: (event: RoomEvent, ...args: unknown[]) => emitter.emit(event, ...args),
    listenerCount: (event: RoomEvent) => emitter.listenerCount(event),
  };
  const input = new ParticipantAudioInputStream({
    room: room as unknown as Room,
    sampleRate: 24000,
    numChannels: 1,
    noiseCancellation: frameProcessor,
  });

  return { input, participant, publication, room, source, track };
}

describe('ParticipantAudioInputStream', () => {
  afterEach(() => {
    audioStreams.length = 0;
    audioStreamLifecycle.length = 0;
    vi.clearAllMocks();
  });

  it('unregisters track listeners when closed', async () => {
    const { input, room } = createParticipantInput();

    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(1);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(1);
    expect(room.listenerCount(RoomEvent.TrackUnpublished)).toBe(1);

    await input.close();

    expect(room.listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackUnsubscribed)).toBe(0);
    expect(room.listenerCount(RoomEvent.TrackUnpublished)).toBe(0);
  });

  it('replaces the concrete track for the same publication', async () => {
    const { input, participant, publication, room, source, track } = createParticipantInput();
    input.setParticipant(participant.identity);
    const reader = input.stream.getReader();
    const replacement = createAudioStream();
    const replacementTrack = {} as RemoteTrack;
    audioStreams.push(replacement.stream);

    publication.track = null;
    room.emit(RoomEvent.TrackUnsubscribed, track, publication, participant);
    publication.track = replacementTrack;
    room.emit(RoomEvent.TrackSubscribed, replacementTrack, publication, participant);

    source.controller().enqueue(createFrame(1));
    const replacementFrame = createFrame(2);
    replacement.controller().enqueue(replacementFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: replacementFrame });

    reader.releaseLock();
    await input.close();
  });

  it('ignores duplicate subscribe events for the active track', async () => {
    const { input, participant, publication, room, track } = createParticipantInput();
    input.setParticipant(participant.identity);

    room.emit(RoomEvent.TrackSubscribed, track, publication, participant);

    expect(audioStreams).toHaveLength(0);
    await input.close();
  });

  it('ignores a stale unsubscribe after a same-publication replacement', async () => {
    const { input, participant, publication, room, track } = createParticipantInput();
    input.setParticipant(participant.identity);
    const reader = input.stream.getReader();
    const replacement = createAudioStream();
    const replacementTrack = {} as RemoteTrack;
    audioStreams.push(replacement.stream);

    publication.track = replacementTrack;
    room.emit(RoomEvent.TrackSubscribed, replacementTrack, publication, participant);
    room.emit(RoomEvent.TrackUnsubscribed, track, publication, participant);

    const frame = createFrame(3);
    replacement.controller().enqueue(frame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: frame });

    reader.releaseLock();
    await input.close();
  });

  it('cancels the superseded stream before starting replacement', async () => {
    const onCancel = vi.fn(() => audioStreamLifecycle.push('cancel'));
    const { input, participant, publication, room, source } = createParticipantInput(
      undefined,
      onCancel,
    );
    input.setParticipant(participant.identity);
    const replacement = createAudioStream();
    const replacementTrack = {} as RemoteTrack;
    audioStreams.push(replacement.stream);

    publication.track = replacementTrack;
    room.emit(RoomEvent.TrackSubscribed, replacementTrack, publication, participant);

    await vi.waitFor(() => expect(audioStreams).toHaveLength(0));
    expect(onCancel).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(source.stream.locked).toBe(false));
    expect(audioStreamLifecycle).toEqual(['create', 'cancel', 'create']);

    await input.close();
  });

  it('starts a replacement after the superseded stream errors', async () => {
    const { input, participant, publication, room, source } = createParticipantInput();
    input.setParticipant(participant.identity);
    const reader = input.stream.getReader();
    const currentInput = Reflect.get(input, 'currentInput') as { pipe: Promise<void> };
    const replacement = createAudioStream();
    const replacementTrack = {} as RemoteTrack;
    audioStreams.push(replacement.stream);

    source.controller().error(new Error('source failed'));
    await expect(currentInput.pipe).rejects.toThrow('source failed');

    publication.track = replacementTrack;
    room.emit(RoomEvent.TrackSubscribed, replacementTrack, publication, participant);

    await vi.waitFor(() => expect(audioStreams).toHaveLength(0));
    expect(audioStreamLifecycle).toEqual(['create', 'create']);
    const replacementFrame = createFrame(4);
    replacement.controller().enqueue(replacementFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: replacementFrame });

    reader.releaseLock();
    await input.close();
  });

  it('closes the active track on unsubscribe', async () => {
    const { input, participant, publication, room, source, track } = createParticipantInput();
    input.setParticipant(participant.identity);
    const reader = input.stream.getReader();

    publication.track = null;
    room.emit(RoomEvent.TrackUnsubscribed, track, publication, participant);
    source.controller().enqueue(createFrame(1));
    await nextTick();

    expect(Reflect.get(input, 'publication')).toBeNull();
    expect(Reflect.get(input, 'track')).toBeNull();
    expect(Reflect.get(input, 'multiStream').inputCount).toBe(0);

    reader.releaseLock();
    await input.close();
  });

  it('keeps an owned frame processor across track replacement and closes it once', async () => {
    const frameProcessor = {
      symbol: Symbol.for('lk.frame-processor'),
      close: vi.fn(),
    } as unknown as FrameProcessor<AudioFrame>;
    const { input, participant, publication, room } = createParticipantInput(frameProcessor);
    input.setParticipant(participant.identity);
    const replacement = createAudioStream();
    const replacementTrack = {} as RemoteTrack;
    audioStreams.push(replacement.stream);

    publication.track = replacementTrack;
    room.emit(RoomEvent.TrackSubscribed, replacementTrack, publication, participant);

    expect(frameProcessor.close).not.toHaveBeenCalled();
    await input.close();
    expect(frameProcessor.close).toHaveBeenCalledOnce();
  });

  it.each([
    { clientNc: true, agentNc: true, warns: true },
    { clientNc: true, agentNc: false, warns: false },
    { clientNc: false, agentNc: true, warns: false },
  ])(
    'warns on double noise cancellation (client $clientNc, agent $agentNc)',
    async ({ clientNc, agentNc, warns }) => {
      const frameProcessor = agentNc
        ? ({
            symbol: Symbol.for('lk.frame-processor'),
            close: vi.fn(),
          } as unknown as FrameProcessor<AudioFrame>)
        : undefined;
      const { input, participant, publication } = createParticipantInput(frameProcessor);
      publication.info = {
        audioFeatures: clientNc ? [AudioTrackFeature.TF_ENHANCED_NOISE_CANCELLATION] : [],
      } as unknown as RemoteTrackPublication['info'];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const warn = vi.spyOn((input as any).logger, 'warn');

      input.setParticipant(participant.identity);

      expect(
        warn.mock.calls.some((args) =>
          String(args[1]).includes('noise cancellation is already enabled'),
        ),
      ).toBe(warns);
      await input.close();
    },
  );

  it('drops frames while detached and resumes forwarding when attached', async () => {
    const { input, participant, source } = createParticipantInput();
    input.setParticipant(participant.identity);
    const agentInput = new AgentInput(() => {});
    agentInput.audio = input;

    const reader = input.stream.getReader();
    const initialFrame = createFrame(1);
    source.controller().enqueue(initialFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: initialFrame });

    agentInput.setAudioEnabled(false);
    source.controller().enqueue(createFrame(2));
    await nextTick();

    agentInput.setAudioEnabled(true);
    const resumedFrame = createFrame(3);
    source.controller().enqueue(resumedFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: resumedFrame });

    source.controller().close();
    reader.releaseLock();
    await input.close();
  });

  it('gates a track subscribed after input is disabled', async () => {
    const { input, participant, source } = createParticipantInput();
    const onDetached = vi.spyOn(input, 'onDetached');
    const agentInput = new AgentInput(() => {});
    agentInput.setAudioEnabled(false);
    agentInput.audio = input;

    expect(onDetached).toHaveBeenCalledOnce();

    input.setParticipant(participant.identity);
    const reader = input.stream.getReader();
    source.controller().enqueue(createFrame(1));
    await nextTick();

    agentInput.setAudioEnabled(true);
    const attachedFrame = createFrame(2);
    source.controller().enqueue(attachedFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: attachedFrame });

    source.controller().close();
    reader.releaseLock();
    await input.close();
  });

  it('keeps mute when onDetached override omits attach-state updates', async () => {
    const { input, participant, source } = createParticipantInput();
    input.setParticipant(participant.identity);
    // Simulate a subclass/wrapper that overrides the hook without updating gate state.
    input.onDetached = () => {};

    const agentInput = new AgentInput(() => {});
    agentInput.audio = input;

    const reader = input.stream.getReader();
    const initialFrame = createFrame(1);
    source.controller().enqueue(initialFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: initialFrame });

    agentInput.setAudioEnabled(false);
    source.controller().enqueue(createFrame(2));
    await nextTick();

    agentInput.setAudioEnabled(true);
    const resumedFrame = createFrame(3);
    source.controller().enqueue(resumedFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: false, value: resumedFrame });

    source.controller().close();
    reader.releaseLock();
    await input.close();
  });

  it('pins an exact screenshare publication and applies the configured frame size', async () => {
    const micSource = createAudioStream();
    const screenSource = createAudioStream();
    // Only the pinned stream is opened; keep one source available for it.
    audioStreams.push(screenSource.stream);
    const micTrack = { sid: 'mic-media' } as RemoteTrack;
    const screenTrack = { sid: 'screen-media' } as RemoteTrack;
    const mic = {
      sid: 'microphone-track',
      source: TrackSource.SOURCE_MICROPHONE,
      track: micTrack,
    } as RemoteTrackPublication;
    const screen = {
      sid: 'screenshare-track',
      source: TrackSource.SOURCE_SCREENSHARE_AUDIO,
      track: screenTrack,
    } as RemoteTrackPublication;
    const participant = {
      identity: 'caller',
      trackPublications: new Map([
        [mic.sid, mic],
        [screen.sid, screen],
      ]),
    };
    const emitter = new EventEmitter();
    const room = {
      remoteParticipants: new Map([[participant.identity, participant]]),
      on: vi.fn((event, listener) => emitter.on(event, listener)),
      off: vi.fn((event, listener) => emitter.off(event, listener)),
    };
    const input = new ParticipantAudioInputStream({
      room: room as unknown as Room,
      sampleRate: 24000,
      numChannels: 1,
      frameSizeMs: 30,
      trackSource: [TrackSource.SOURCE_MICROPHONE, TrackSource.SOURCE_SCREENSHARE_AUDIO],
    });

    input.setTrackSid('screenshare-track');
    input.setParticipant('caller');

    expect(Reflect.get(input, 'publication')).toBe(screen);
    await vi.waitFor(() =>
      expect(AudioStream).toHaveBeenCalledWith(
        screenTrack,
        expect.objectContaining({ frameSizeMs: 30 }),
      ),
    );
    expect(AudioStream).not.toHaveBeenCalledWith(micTrack, expect.anything());

    screenSource.controller().close();
    micSource.controller().close();
    await input.close();
  });

  it('accepts an exactly selected track whose source is not in the allowlist', async () => {
    const source = createAudioStream();
    audioStreams.push(source.stream);
    const track = {} as RemoteTrack;
    const program = {
      sid: 'program-audio',
      source: TrackSource.SOURCE_UNKNOWN,
      track,
    } as RemoteTrackPublication;
    const participant = {
      identity: 'caller',
      trackPublications: new Map([[program.sid, program]]),
    };
    const emitter = new EventEmitter();
    const room = {
      remoteParticipants: new Map([[participant.identity, participant]]),
      on: vi.fn((event, listener) => emitter.on(event, listener)),
      off: vi.fn((event, listener) => emitter.off(event, listener)),
    };
    const input = new ParticipantAudioInputStream({
      room: room as unknown as Room,
      sampleRate: 24000,
      numChannels: 1,
      trackSource: [TrackSource.SOURCE_MICROPHONE],
    });

    input.setTrackSid('program-audio');
    input.setParticipant('caller');

    expect(Reflect.get(input, 'publication')).toBe(program);
    source.controller().close();
    await input.close();
  });
});
