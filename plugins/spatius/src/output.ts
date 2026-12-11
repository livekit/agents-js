// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { Future, voice } from '@livekit/agents';
import type { AudioFrame, RpcInvocationData } from '@livekit/rtc-node';
import { type PrismSession, SpectrumSession } from '@spatius/server-sdk';

export class SpatiusAudioOutput extends voice.AudioOutput {
  private openSegment = false;
  private closed = false;
  private interruptTimer?: ReturnType<typeof setTimeout>;
  private interruptTarget = 0;
  private sentThrough = 0;
  private stopped?: Future<void>;
  private listening = false;
  private overlap?: 'speaking' | 'ended';
  private boundary = Promise.resolve();
  private writes = Promise.resolve();
  private expressions = new WeakMap<voice.SpeechHandle, string>();

  constructor(
    sampleRate: number,
    private sdk: PrismSession | SpectrumSession,
    private identity: string,
    private onFailure: () => void,
    private session: voice.AgentSession,
  ) {
    super(sampleRate);
  }

  selectExpression(speech: voice.SpeechHandle, emotion: string): void {
    if (speech.interrupted || speech.done()) throw new Error('This reply has already ended');
    if (this.openSegment && this.session._activity?.currentSpeech === speech)
      throw new Error('Reply audio has already started');
    this.expressions.set(speech, emotion);
  }

  userStateChanged = ({ oldState, newState }: voice.UserStateChangedEvent): void => {
    if (newState === 'speaking' || oldState === 'speaking')
      this.speechChanged(newState === 'speaking');
  };

  speechChanged(speaking: boolean): void {
    // Spectrum's userSpeakStart interrupts the worker. Let LiveKit decide whether to do that.
    if (speaking && this.pendingPlayoutSegments) this.overlap = 'speaking';
    else if (!speaking && this.overlap) this.overlap = 'ended';
    else this.setListening(speaking);
  }

  private setListening(listening: boolean): void {
    const sdk = this.sdk;
    if (!(sdk instanceof SpectrumSession) || listening === this.listening) return;
    this.listening = listening;
    this.boundary = this.boundary
      .then(async () => {
        if (this.closed) return;
        if (listening) await sdk.userSpeakStart();
        else await sdk.userSpeakEnd();
      })
      .catch(this.fail);
  }

  private fail = (error: unknown): void => {
    if (this.closed) return;
    this.logger.warn({ error }, 'Spatius forwarding failed; closing AgentSession');
    this.close();
    this.onFailure();
  };

  override async captureFrame(frame: AudioFrame): Promise<void> {
    if (this.closed) throw new Error('Spatius audio output is closed');
    if (frame.channels !== 1 || frame.sampleRate !== this.sampleRate) {
      throw new Error(`Spatius expects mono audio at ${this.sampleRate} Hz`);
    }
    // The base method counts the segment synchronously, before a worker can acknowledge it.
    void super.captureFrame(frame);
    let expression: string | undefined;
    if (!this.openSegment && this.sdk instanceof SpectrumSession) {
      const speech = this.session._activity?.currentSpeech;
      if (speech) {
        if (!speech.interrupted) expression = this.expressions.get(speech);
        this.expressions.delete(speech);
      }
    }
    this.openSegment = true;
    const { buffer, byteOffset, byteLength } = frame.data;
    await this.sendAudio(new Uint8Array(buffer, byteOffset, byteLength), false, expression);
  }

  private sendAudio(data: Uint8Array, end: boolean, expression?: string): Promise<void> {
    const segment = this.capturedPlayoutSegments;
    const sdk = this.sdk;
    // flush() is synchronous. Keep its final write ahead of the next segment and
    // never interrupt between beginReply and its first frame.
    this.writes = this.writes
      .then(async () => {
        if (this.closed || segment <= this.interruptTarget) return;
        if (sdk instanceof SpectrumSession) {
          // A greeting can start while the user is still speaking.
          if (this.listening) {
            this.overlap = 'speaking';
            this.setListening(false);
          }
          await this.boundary;
          if (this.closed || segment <= this.interruptTarget) return;
        }
        this.sentThrough = segment;
        if (expression && sdk instanceof SpectrumSession)
          await sdk.beginReply({ expressions: [expression] });
        if (!this.closed) await sdk.sendAudio(data, end);
      })
      .catch(this.fail);
    return this.writes;
  }

  override flush(): void {
    super.flush();
    if (!this.openSegment) return;
    this.openSegment = false;
    void this.sendAudio(new Uint8Array(), true);
  }

  override clearBuffer(): void {
    super.flush();
    this.openSegment = false;
    if (
      this.closed ||
      !this.pendingPlayoutSegments ||
      this.interruptTarget === this.capturedPlayoutSegments
    )
      return;
    this.interruptTarget = this.capturedPlayoutSegments;
    if (this.stopped) return;
    if (this.finishedThrough >= this.sentThrough) {
      this.playbackStopped(true);
      return;
    }
    const stopped = new Future<void>();
    this.stopped = stopped;
    this.interruptTimer = setTimeout(() => {
      if (this.sdk instanceof SpectrumSession)
        this.fail(new Error('Spectrum did not confirm the interruption'));
      else this.playbackStopped(true);
    }, 2000);
    this.writes = this.writes
      .then(async () => {
        if (stopped.done) return;
        // The playback RPC, not the SDK write, confirms the worker stopped.
        void this.sdk.interrupt().catch((error) => {
          if (!stopped.done)
            this.logger.warn(
              { error },
              'Spatius interrupt failed; waiting for playback confirmation',
            );
        });
        await stopped.await;
      })
      .catch(this.fail);
  }

  private get finishedThrough(): number {
    return this.capturedPlayoutSegments - this.pendingPlayoutSegments;
  }

  private playbackStopped(cleared: boolean): void {
    if (cleared) {
      clearTimeout(this.interruptTimer);
      // Discarded frames that never reached the SDK have no corresponding RPC.
      this.finishThrough(this.interruptTarget);
      this.stopped?.resolve();
      this.stopped = undefined;
    }
    if (this.overlap === 'speaking' || (cleared && this.overlap === 'ended')) {
      this.setListening(true);
      if (this.overlap === 'ended') this.setListening(false);
    }
    this.overlap = undefined;
  }

  playbackStarted = async ({ callerIdentity }: RpcInvocationData): Promise<string> => {
    if (callerIdentity !== this.identity || this.closed) return 'reject';
    this.onPlaybackStarted(Date.now());
    return 'ok';
  };

  playbackFinished = async ({ callerIdentity, payload }: RpcInvocationData): Promise<string> => {
    if (callerIdentity !== this.identity || this.closed) return 'reject';
    try {
      const { playback_position: position, interrupted } = JSON.parse(payload);
      if (!Number.isFinite(position) || typeof interrupted !== 'boolean') return 'reject';
      if (this.finishedThrough >= this.sentThrough) return 'ok';
      this.onPlaybackFinished({ playbackPosition: Math.max(position, 0), interrupted });
    } catch {
      return 'reject';
    }
    if (this.stopped && this.finishedThrough >= this.sentThrough) this.playbackStopped(true);
    else if (!this.pendingPlayoutSegments) this.playbackStopped(false);
    return 'ok';
  };

  close(): void {
    this.closed = true;
    this.openSegment = false;
    clearTimeout(this.interruptTimer);
    this.stopped?.resolve();
    this.stopped = undefined;
    this.finishThrough(this.capturedPlayoutSegments);
  }

  private finishThrough(target: number): void {
    while (this.finishedThrough < target) {
      this.onPlaybackFinished({ playbackPosition: 0, interrupted: true });
    }
  }
}
