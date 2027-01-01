// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import type { ReadableStream, WritableStreamDefaultWriter } from 'node:stream/web';
import { log } from '../../log.js';
import { IdentityTransform } from '../../stream/identity_transform.js';
import type { WordStream, WordTokenizer } from '../../tokenize/index.js';
import { basic } from '../../tokenize/index.js';
import { TranscriptMarkupStripper } from '../../tts/provider_format.js';
import { Future, Task, delay } from '../../utils.js';
import {
  AudioOutput,
  type PlaybackFinishedEvent,
  TextOutput,
  type TimedString,
  createTimedString,
  isTimedString,
} from '../io.js';

const STANDARD_SPEECH_RATE = 3.83; // hyphens (syllables) per second

interface TextSyncOptions {
  speed: number;
  hyphenateWord: (word: string) => string[];
  splitWords: (words: string) => [string, number, number][];
  wordTokenizer: WordTokenizer;
  enabled: boolean;
  /**
   * Whether expressive markup may be present in the forwarded text, so pacing should
   * discount it. Evaluated per word, because the session latches expressive on the first
   * turn that injects the markup guide — after this synchronizer is constructed.
   */
  expressiveEnabled: () => boolean;
}

interface TextData {
  wordStream: WordStream;
  pushedText: string;
  done: boolean;
  forwardedHyphens: number;
  forwardedText: string;
}

/**
 * Tracks speaking rate data from TTS timing annotations.
 * @internal Exported for testing purposes.
 */
export class SpeakingRateData {
  /** Timestamps of the speaking rate. */
  timestamps: number[] = [];
  /** Speed at the timestamp. */
  speakingRate: number[] = [];
  /** Accumulated speaking units up to the timestamp. */
  speakIntegrals: number[] = [];
  /** Buffer for text without timing annotations yet. */
  private textBuffer: string[] = [];

  /**
   * Add by speaking rate estimation.
   */
  addByRate(timestamp: number, speakingRate: number): void {
    const integral =
      this.speakIntegrals.length > 0 ? this.speakIntegrals[this.speakIntegrals.length - 1]! : 0;
    const dt = timestamp - this.pushedDuration;
    const newIntegral = integral + speakingRate * dt;

    this.timestamps.push(timestamp);
    this.speakingRate.push(speakingRate);
    this.speakIntegrals.push(newIntegral);
  }

  /**
   * Add annotation from TimedString with start_time/end_time.
   */
  addByAnnotation(text: string, startTime: number | undefined, endTime: number | undefined): void {
    if (startTime !== undefined) {
      // Calculate the integral of the speaking rate up to the start time
      const integral =
        this.speakIntegrals.length > 0 ? this.speakIntegrals[this.speakIntegrals.length - 1]! : 0;

      const dt = startTime - this.pushedDuration;
      // Use the length of the text directly instead of hyphens
      const textLen = this.textBuffer.reduce((sum, t) => sum + t.length, 0);
      const newIntegral = integral + textLen;
      const rate = dt > 0 ? textLen / dt : 0;

      this.timestamps.push(startTime);
      this.speakingRate.push(rate);
      this.speakIntegrals.push(newIntegral);
      this.textBuffer = [];
    }

    this.textBuffer.push(text);

    if (endTime !== undefined) {
      this.addByAnnotation('', endTime, undefined);
    }
  }

  /**
   * Get accumulated speaking units up to the given timestamp.
   */
  accumulateTo(timestamp: number): number {
    if (this.timestamps.length === 0) {
      return 0;
    }

    // Binary search for the right position (equivalent to np.searchsorted with side="right")
    let idx = 0;
    for (let i = 0; i < this.timestamps.length; i++) {
      if (this.timestamps[i]! <= timestamp) {
        idx = i + 1;
      } else {
        break;
      }
    }

    if (idx === 0) {
      return 0;
    }

    let integralT = this.speakIntegrals[idx - 1]!;

    // Fill the tail assuming the speaking rate is constant
    const dt = timestamp - this.timestamps[idx - 1]!;
    const rate =
      idx < this.speakingRate.length ? this.speakingRate[idx]! : this.speakingRate[idx - 1]!;
    integralT += rate * dt;

    // If there is a next timestamp, make sure the integral does not exceed the next
    if (idx < this.timestamps.length) {
      integralT = Math.min(integralT, this.speakIntegrals[idx]!);
    }

    return integralT;
  }

  /** Get the last pushed timestamp. */
  get pushedDuration(): number {
    return this.timestamps.length > 0 ? this.timestamps[this.timestamps.length - 1]! : 0;
  }
}

interface AudioData {
  pushedDuration: number;
  done: boolean;
  annotatedRate: SpeakingRateData | null;
}

class SegmentSynchronizerImpl {
  private enabled: boolean;
  private textData: TextData;
  private audioData: AudioData;
  private speed: number;
  // Emit TimedString objects so downstream outputs (e.g. RoomIO's json_format) can
  // attach `end_time` reflecting synchronized playback timing.
  private outputStream: IdentityTransform<string | TimedString>;
  private outputStreamWriter: WritableStreamDefaultWriter<string | TimedString>;
  private captureTask: Promise<void>;
  private captionedText = '';
  private startWallTime?: number;

  private startFuture: Future = new Future();
  private closedFuture: Future = new Future();
  private playbackCompleted: boolean = false;
  private interrupted: boolean = false;
  // The audio source failed before covering the segment's text, e.g. a TTS error.
  audioTruncated: boolean = false;

  /**
   * Paces against the visible text only; stateful because a markup tag with spaces in its
   * attributes (e.g. `<expr type="expression" label="warm surprise"/>`) is shredded across
   * word tokens and a per-token strip can't recognize the fragments — each would otherwise
   * be paced as if it were spoken.
   */
  private pacingStripper = new TranscriptMarkupStripper();

  private pausedWallTime?: number;
  /** Accumulated paused time in milliseconds; subtracted from wall-clock elapsed. */
  private pausedDuration: number = 0;
  /** Gate held closed while paused; the main task awaits it between words. */
  private outputEnabledFuture: Future<void> = new Future();
  /** A clear sets this flag. Then resume() keeps the gate closed for this segment. */
  private audioCleared: boolean = false;
  /** Set while the next word waits for audio past the last buffered frame. */
  private waitingForAudio?: Future<void>;

  private logger = log();

  constructor(
    private readonly options: TextSyncOptions,
    private readonly nextInChain: TextOutput,
    /**
     * When true, fall back to seeding `startWallTime` / resolving `startFuture`
     * from the first audio frame in `pushAudio` if `onPlaybackStarted` hasn't
     * fired yet. Used for impls created by mid-flow segment rotation, where the
     * wrapped `AudioOutput.firstFrameEmitted` stays true and won't propagate
     * another `playbackStarted` event. The first impl (constructed in the
     * `TranscriptionSynchronizer` constructor) leaves this `false` so it always
     * trusts the chain — required for `waitPlaybackStart=true` on
     * `DataStreamAudioOutput`.
     */
    private readonly seedFromPushAudio: boolean = false,
  ) {
    this.enabled = options.enabled;
    this.speed = options.speed * STANDARD_SPEECH_RATE; // hyphens per second
    this.textData = {
      wordStream: options.wordTokenizer.stream(),
      pushedText: '',
      done: false,
      forwardedHyphens: 0,
      forwardedText: '',
    };
    this.audioData = {
      pushedDuration: 0,
      done: false,
      annotatedRate: null,
    };
    this.outputStream = new IdentityTransform();
    this.outputStreamWriter = this.outputStream.writable.getWriter();
    this.outputEnabledFuture.resolve();

    if (this.enabled) {
      this.mainTask()
        .then(() => {
          this.outputStreamWriter.close();
        })
        .catch((error) => {
          this.logger.error({ error }, 'mainTask SegmentSynchronizerImpl');
        });
    }
    this.captureTask = this.captureTaskImpl();
  }

  get closed() {
    return this.closedFuture.done;
  }

  get audioInputEnded() {
    return this.audioData.done;
  }

  get textInputEnded() {
    return this.textData.done;
  }

  get hasPendingText(): boolean {
    return this.textData.pushedText.length > this.textData.forwardedText.length;
  }

  get readable(): ReadableStream<string | TimedString> {
    return this.outputStream.readable;
  }

  onPlaybackStarted(startTime: number): void {
    if (this.closed) {
      this.logger.warn('ignored playback start after transcription sync closed');
      return;
    }

    if (this.startFuture.done) {
      this.logger.warn('ignored duplicate playback start during transcription sync');
      return;
    }

    this.startWallTime = startTime;
    this.startFuture.resolve();
  }

  pushAudio(frame: AudioFrame) {
    if (this.closed) {
      this.logger.warn('ignored audio after transcription sync closed');
      return;
    }
    // TODO(AJS-102): use frame.durationMs once available in rtc-node
    const frameDuration = frame.samplesPerChannel / frame.sampleRate;

    // For impls created by mid-flow rotation, nextInChainAudio.firstFrameEmitted
    // stays true (only reset on flush()), so onPlaybackStarted never propagates
    // here. Seed startWallTime + startFuture from the first audio frame.
    // Do NOT do this on the first impl — it would defeat waitPlaybackStart=true
    // by resolving startFuture before the lk.playback_started RPC arrives.
    if (this.seedFromPushAudio && !this.startFuture.done && frameDuration > 0) {
      this.startWallTime = Date.now();
      this.startFuture.resolve();
    }

    // Playback stalls while no audio is buffered. Count the stall as paused time, so the
    // caption clock picks up where the audio does.
    if (this.startWallTime !== undefined && this.pausedWallTime === undefined) {
      const underrunMs = Date.now() - this.startWallTime - this.audioData.pushedDuration * 1000;
      this.pausedDuration = Math.max(this.pausedDuration, underrunMs);
    }

    this.audioData.pushedDuration += frameDuration;
    this.waitingForAudio?.resolve();
  }

  endAudioInput() {
    if (this.closed) {
      this.logger.warn('ignored audio input end after transcription sync closed');
      return;
    }

    this.audioData.done = true;
  }

  pushText(text: string | TimedString) {
    if (this.closed) {
      this.logger.warn('ignored text after transcription sync closed');
      return;
    }

    const textStr = isTimedString(text) ? text.text : text;
    let startTime: number | undefined;
    let endTime: number | undefined;

    if (isTimedString(text)) {
      startTime = text.startTime;
      endTime = text.endTime;

      if (!this.audioData.annotatedRate) {
        this.audioData.annotatedRate = new SpeakingRateData();
      }

      const annotated = this.audioData.annotatedRate;
      annotated.addByAnnotation(textStr, startTime, endTime);
      if (startTime !== undefined && startTime > 0 && endTime === undefined && textStr.trim()) {
        // Until this span's end arrives, pace it by the slower of the voice's rate so far and the
        // estimate for its own text: a slow voice stays slow, and a brisk opener doesn't rush the
        // span after it. Captions that lag are safer than ones that show unspoken words.
        const hyphens = this.calcHyphens(textStr).length;
        if (hyphens > 0) {
          const estimated = (textStr.length * this.speed) / hyphens;
          const measured = annotated.accumulateTo(startTime) / startTime;
          annotated.addByRate(startTime, measured > 0 ? Math.min(measured, estimated) : estimated);
        }
      }
    }

    this.textData.wordStream.pushText(textStr);
    this.textData.pushedText += textStr;
    if (endTime !== undefined) {
      // A closed span releases its trailing word while the turn is still open.
      this.textData.wordStream.flush();
    }
  }

  endTextInput() {
    if (this.closed) {
      this.logger.warn('ignored text input end after transcription sync closed');
      return;
    }

    this.textData.done = true;
    if (!this.enabled) {
      this.outputStreamWriter.close();
    } else {
      this.textData.wordStream.endInput();
    }
  }

  pause(): void {
    if (this.closed) {
      this.logger.warn('ignored pause after transcription sync closed');
      return;
    }
    if (this.pausedWallTime === undefined) {
      this.pausedWallTime = Date.now();
    }
    if (this.outputEnabledFuture.done) {
      this.outputEnabledFuture = new Future();
    }
  }

  resume(discardedMs: number): void {
    if (this.closed) {
      this.logger.warn('ignored resume after transcription sync closed');
      return;
    }
    if (this.pausedWallTime !== undefined) {
      if (this.startWallTime !== undefined) {
        // max() guards the case where pause() ran before startWallTime was set
        // (e.g. a new impl is created while the synchronizer is already paused).
        this.pausedDuration += Date.now() - Math.max(this.startWallTime, this.pausedWallTime);
        // Queued audio can keep playing if no frame reaches the paused output.
        this.audioData.pushedDuration = Math.max(
          0,
          this.audioData.pushedDuration - discardedMs / 1000,
        );
      }
      this.pausedWallTime = undefined;
    }
    if (!this.outputEnabledFuture.done && !this.audioCleared) {
      this.outputEnabledFuture.resolve();
    }
  }

  /** Stops the words of this segment after a clear. close() still opens the gate. */
  clearAudio(): void {
    // resume() can subtract all the pushed audio, so a started segment also counts
    const hasAudio = this.audioData.pushedDuration > 0 || this.startWallTime !== undefined;
    if (this.closed || !hasAudio) {
      return;
    }
    this.audioCleared = true;
    if (this.outputEnabledFuture.done) {
      this.outputEnabledFuture = new Future();
    }
  }

  markPlaybackFinished(_playbackPosition: number, interrupted: boolean) {
    if (this.closed) {
      this.logger.warn('ignored playback finish after transcription sync closed');
      return;
    }

    // A truncated input keeps the transcript to what played, as an interruption does.
    interrupted ||= this.audioTruncated;
    this.interrupted = interrupted;
    if (!this.textData.done || !this.audioData.done) {
      this.logger.warn(
        { textDone: this.textData.done, audioDone: this.audioData.done },
        'playback finished before all audio and text arrived',
      );
      // This allows mainTask to flush remaining text even if audio wasn't formally ended
      if (!interrupted) {
        this.playbackCompleted = true;
      }
      return;
    }

    if (!interrupted) {
      this.playbackCompleted = true;
    }
  }

  get synchronizedTranscript(): string {
    if (this.playbackCompleted) {
      return this.textData.pushedText;
    }
    // A caption can reach the sink before its pacing delay ends. A blocked sink can lag behind.
    const pacedText = this.textData.forwardedText;
    return this.captionedText.length > pacedText.length ? this.captionedText : pacedText;
  }

  private async captureTaskImpl() {
    // Don't use a for-await loop here, because exiting the loop will close the writer in the
    // outputStream, which will cause an error in the mainTask.then method.
    const reader = this.outputStream.readable.getReader();
    while (true) {
      const { done, value: text } = await reader.read();
      if (done) {
        break;
      }
      // The text output can trigger an interruption before the pacing delay ends.
      this.captionedText += isTimedString(text) ? text.text : text;
      await this.nextInChain.captureText(text);
    }
    reader.releaseLock();
    this.nextInChain.flush();
  }

  private async mainTask(): Promise<void> {
    await this.startFuture.await;

    if (this.closed && !this.playbackCompleted) {
      return;
    }

    if (!this.startWallTime) {
      throw new Error('startWallTime is not set when starting SegmentSynchronizerImpl.mainTask');
    }

    let pushedTextCursor = 0;

    for await (const wordToken of this.textData.wordStream) {
      const word = wordToken.token;

      if (!(await this.waitForOutputEnabled())) {
        return;
      }

      // Find the word in pushedText, then extend to include trailing attached punctuation
      const wordIdx = this.textData.pushedText.indexOf(word, pushedTextCursor);
      if (wordIdx === -1) {
        continue;
      }
      let wordEnd = wordIdx + word.length;
      while (
        wordEnd < this.textData.pushedText.length &&
        !/\s/.test(this.textData.pushedText[wordEnd]!)
      ) {
        wordEnd++;
      }
      const forwardedWord = this.textData.pushedText.slice(pushedTextCursor, wordEnd);
      pushedTextCursor = wordEnd;

      if (this.playbackCompleted) {
        this.outputStreamWriter.write(
          createTimedString({
            text: forwardedWord,
            endTime: this.synchronizedElapsedSeconds(),
          }),
        );
        const cleanWords = this.options.splitWords(word);
        const cleanWord = cleanWords.length > 0 ? cleanWords[0]![0] : word;
        this.textData.forwardedHyphens += this.options.hyphenateWord(cleanWord).length;
        this.textData.forwardedText += forwardedWord;
        continue;
      }

      // forward the raw token (the room output strips markup and surfaces the expression
      // downstream), but pace against the visible text only so markup adds no delay. The
      // stripper holds back an unclosed tag across tokens and releases the clean text once
      // it completes.
      //
      // `forwardedWord`, not `word`: the word tokenizer emits whitespace-free runs, so a
      // tag with spaces in its attributes (`<expr type="expression" label="warm surprise"/>`)
      // would be reassembled without them and no longer match. The forwarded slices are
      // contiguous over `pushedText`, so feeding those replays the original text exactly.
      //
      // Without expressive there is no markup to discount, and the stripper would hold a
      // tag-shaped "<" in ordinary prose — so it is bypassed entirely.
      const cleanWord = this.options.expressiveEnabled()
        ? this.pacingStripper.push(forwardedWord)
        : forwardedWord;
      const wordHyphens = cleanWord.trim() ? this.calcHyphens(cleanWord).length : 0;
      const elapsedSeconds = this.synchronizedElapsedSeconds()!;

      let dHyphens = 0;
      const annotated = this.audioData.annotatedRate;

      if (annotated && annotated.pushedDuration > 0) {
        // Use actual TTS timing annotations for accurate sync
        const targetLen = Math.floor(annotated.accumulateTo(elapsedSeconds));
        const forwardedLen = this.textData.forwardedText.length;

        if (targetLen >= forwardedLen) {
          const dText = this.textData.pushedText.slice(forwardedLen, targetLen);
          dHyphens = this.calcHyphens(dText).length;
        } else {
          const dText = this.textData.pushedText.slice(targetLen, forwardedLen);
          dHyphens = -this.calcHyphens(dText).length;
        }
      } else {
        // Fall back to estimated hyphens-per-second calculation
        const targetHyphens = elapsedSeconds * this.speed;
        dHyphens = Math.max(0, targetHyphens - this.textData.forwardedHyphens);
      }

      let delayTime = Math.max(0, wordHyphens - dHyphens) / this.speed;

      if (this.playbackCompleted) {
        delayTime = 0;
      }

      await this.sleepIfNotClosed(delayTime / 2);
      // a pause or a clear can close the gate during the sleep, so hold the word
      if (!(await this.waitForOutputEnabled())) {
        return;
      }
      // While more audio is still coming, a word due past the last buffered frame waits for
      // it, or for the playback verdict: the audio may have stopped for good.
      if (
        !this.closed &&
        !this.audioData.done &&
        this.synchronizedElapsedSeconds()! >= this.audioData.pushedDuration
      ) {
        this.waitingForAudio = new Future();
        await this.waitingForAudio.await;
        this.waitingForAudio = undefined;
        // the gate can also close during this wait, and a late frame ends the wait
        if (!(await this.waitForOutputEnabled())) {
          return;
        }
      }
      this.outputStreamWriter.write(
        createTimedString({
          text: forwardedWord,
          endTime: this.synchronizedElapsedSeconds(),
        }),
      );
      await this.sleepIfNotClosed(delayTime / 2);

      this.textData.forwardedHyphens += wordHyphens;
      this.textData.forwardedText += forwardedWord;
    }

    if (pushedTextCursor < this.textData.pushedText.length) {
      const remaining = this.textData.pushedText.slice(pushedTextCursor);
      this.outputStreamWriter.write(
        createTimedString({
          text: remaining,
          endTime: this.synchronizedElapsedSeconds(),
        }),
      );
      this.textData.forwardedText += remaining;
    }
  }

  /** Waits while the gate is closed. Returns false when mainTask must stop. */
  private async waitForOutputEnabled(): Promise<boolean> {
    // loop: a clear can close the gate again before this task wakes up
    while (!this.outputEnabledFuture.done) {
      await this.outputEnabledFuture.await;
      if (this.interrupted) {
        return false;
      }
    }
    return !(this.closed && !this.playbackCompleted);
  }

  /** Elapsed audio-playback time in seconds — wall-clock minus paused time. */
  private synchronizedElapsedSeconds(): number | undefined {
    if (this.startWallTime === undefined) {
      return undefined;
    }
    return (Date.now() - this.startWallTime - this.pausedDuration) / 1000;
  }

  private calcHyphens(text: string): string[] {
    const words = this.options.splitWords(text);
    const hyphens: string[] = [];
    for (const [word] of words) {
      hyphens.push(...this.options.hyphenateWord(word));
    }
    return hyphens;
  }

  private async sleepIfNotClosed(sleepTimeSeconds: number) {
    if (this.closed) {
      return;
    }
    await delay(sleepTimeSeconds * 1000);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closedFuture.resolve();
    this.waitingForAudio?.resolve();
    if (this.startWallTime === undefined) {
      // avoid error in mainTask if playback completed before any audio frame arrived
      this.startWallTime = Date.now();
    }

    this.startFuture.resolve(); // avoid deadlock of mainTaskImpl in case it never started
    // Release the pause gate so mainTask can observe `closed` and exit if close() ran while paused.
    if (!this.outputEnabledFuture.done) {
      this.outputEnabledFuture.resolve();
    }
    // Close the writer if endTextInput hasn't already done so (e.g. on interruption)
    if (!this.enabled && !this.textData.done) {
      this.outputStreamWriter.close();
    }
    this.textData.wordStream.close();
    await this.captureTask;
  }
}

export interface TranscriptionSynchronizerOptions {
  speed: number;
  hyphenateWord: (word: string) => string[];
  splitWords: (words: string) => [string, number, number][];
  wordTokenizer: WordTokenizer;
  enabled: boolean;
  /** See {@link TextSyncOptions.expressiveEnabled}. Defaults to "never". */
  expressiveEnabled?: () => boolean;
}

export const defaultTextSyncOptions: TranscriptionSynchronizerOptions = {
  speed: 1,
  hyphenateWord: basic.hyphenateWord,
  splitWords: basic.splitWords,
  wordTokenizer: new basic.WordTokenizer(false),
  enabled: true,
};

export class TranscriptionSynchronizer {
  readonly audioOutput: SyncedAudioOutput;
  readonly textOutput: SyncedTextOutput;

  private options: TextSyncOptions;
  private rotateSegmentTask: Task<void>;
  private _outputsAttached: boolean = true;
  private closed: boolean = false;

  /** @internal */
  _impl: SegmentSynchronizerImpl;

  /** @internal */
  _audioAttached: boolean = true;
  /** @internal */
  _textAttached: boolean = true;
  // warn once per detach cycle when only one of audio/text is detached; reset when
  // both outputs are reattached
  /** @internal */
  _warnedAsymmetricDetach: boolean = false;

  /** Pause state tracked at the synchronizer level so it can be reapplied across segment rotations.
   * @internal */
  _paused: boolean = false;

  /**
   * Segments that were rotated out by an incoming `capture_text` *before* their own
   * `on_playback_finished` arrived (the "should not happen" path in `_SyncedTextOutput`).
   * Each still owes one `on_playback_finished`; when it arrives it must settle that
   * already-closed segment instead of the freshly-rotated current `_impl` (which now holds
   * the *next* reply's text). Without this, the stale interrupted verdict tears down the new
   * reply's leading segment and drops its transcript.
   *
   * `acceptedDownstream` records whether the next-in-chain audio output counted the segment:
   * accepted segments owe a *real* finish from downstream, dropped segments owe a *synthetic*
   * drift finish from `waitForPlayout()` — pairing by kind keeps a synthetic finish from
   * consuming an entry whose real finish is still in flight.
   * @internal
   */
  _pendingRotatedSegments: { impl: SegmentSynchronizerImpl; acceptedDownstream: boolean }[] = [];

  private logger = log();

  constructor(
    nextInChainAudio: AudioOutput,
    nextInChainText: TextOutput,
    options: TranscriptionSynchronizerOptions = defaultTextSyncOptions,
  ) {
    this.audioOutput = new SyncedAudioOutput(this, nextInChainAudio);
    this.textOutput = new SyncedTextOutput(this, nextInChainText);
    this.options = {
      speed: options.speed,
      hyphenateWord: options.hyphenateWord,
      splitWords: options.splitWords,
      wordTokenizer: options.wordTokenizer,
      enabled: options.enabled,
      expressiveEnabled: options.expressiveEnabled ?? (() => false),
    };

    // initial segment/first segment, recreated for each new segment
    this._impl = new SegmentSynchronizerImpl(this.options, nextInChainText);
    this.rotateSegmentTask = Task.from((controller) =>
      this.rotateSegmentTaskImpl(controller.signal),
    );
  }

  get outputsAttached(): boolean {
    return this._outputsAttached;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  set enabled(value: boolean) {
    if (this.options.enabled === value) {
      return;
    }
    this.options.enabled = value;
    this.rotateSegment();
  }

  /** @internal */
  _onAttachmentChanged(args: { audioAttached?: boolean; textAttached?: boolean }): void {
    if (args.audioAttached !== undefined) {
      this._audioAttached = args.audioAttached;
    }
    if (args.textAttached !== undefined) {
      this._textAttached = args.textAttached;
    }
    const outputsAttached = this._audioAttached && this._textAttached;
    if (this._outputsAttached === outputsAttached) {
      return;
    }
    this._outputsAttached = outputsAttached;
    if (outputsAttached) {
      this._warnedAsymmetricDetach = false;
    }
    this.rotateSegment();
  }

  rotateSegment() {
    if (this.closed) {
      return;
    }

    if (!this.rotateSegmentTask.done) {
      this.logger.warn('rotateSegment called while previous segment is still being rotated');
    }
    this.rotateSegmentTask = Task.from((controller) =>
      this.rotateSegmentTaskImpl(controller.signal, this.rotateSegmentTask),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.rotateSegmentTask.cancelAndWait();
    await this._impl.close();
  }

  async barrier(): Promise<void> {
    if (this.rotateSegmentTask.done) {
      return;
    }
    await this.rotateSegmentTask.result;
  }

  private async rotateSegmentTaskImpl(abort: AbortSignal, oldTask?: Task<void>) {
    if (oldTask) {
      await oldTask.result;
    }

    if (abort.aborted) {
      return;
    }

    await this._impl.close();
    this._impl = new SegmentSynchronizerImpl(this.options, this.textOutput.nextInChain, true);

    if (this._paused) {
      this._impl.pause();
    }
  }
}

class SyncedAudioOutput extends AudioOutput {
  private pushedDuration: number = 0.0;
  /** Whether the downstream output counted the segment currently being captured. */
  private segmentAccepted = false;
  private segmentOpen = false;
  /** Acceptance verdict of the most recently flushed segment. */
  private lastSegmentAccepted = false;

  constructor(
    public synchronizer: TranscriptionSynchronizer,
    private nextInChainAudio: AudioOutput,
  ) {
    super(nextInChainAudio.sampleRate, nextInChainAudio, { pause: true });
  }

  /**
   * Whether the segment a rotation is about to queue was accepted downstream — the open
   * segment's live verdict if frames are still flowing, else the last flushed segment's.
   * @internal
   */
  get _rotationCandidateAccepted(): boolean {
    return this.segmentOpen ? this.segmentAccepted : this.lastSegmentAccepted;
  }

  pause(): void {
    super.pause();
    this.synchronizer._paused = true;
    if (!this.synchronizer._impl.closed) {
      this.synchronizer._impl.pause();
    }
  }

  resume(): void {
    super.resume();
    this.synchronizer._paused = false;
    if (!this.synchronizer._impl.closed) {
      this.synchronizer._impl.resume(this._pauseDiscardedMs);
    }
  }

  async captureFrame(frame: AudioFrame): Promise<void> {
    // using barrier() on capture should be sufficient, flush() must not be called if
    // capture_frame isn't completed
    await this.synchronizer.barrier();

    if (!this.segmentOpen) {
      this.segmentOpen = true;
      this.segmentAccepted = false;
    }
    const downstreamCapturedBefore = this.nextInChainAudio.capturedPlayoutSegments;
    await super.captureFrame(frame);
    await this.nextInChainAudio.captureFrame(frame); // passthrough audio
    if (this.nextInChainAudio.capturedPlayoutSegments > downstreamCapturedBefore) {
      this.segmentAccepted = true;
    }

    // TODO(AJS-102): use frame.durationMs once available in rtc-node
    this.pushedDuration += frame.samplesPerChannel / frame.sampleRate;

    if (!this.synchronizer.outputsAttached) {
      if (
        this.synchronizer._audioAttached &&
        !this.synchronizer._textAttached &&
        !this.synchronizer._warnedAsymmetricDetach
      ) {
        this.synchronizer._warnedAsymmetricDetach = true;
        this.logger.warn(
          { hint: 'set session.output.transcription before AgentSession.start()' },
          'transcription output detached while audio was active; transcript synchronization is disabled',
        );
      }
      return;
    }

    if (!this.synchronizer.enabled) {
      return;
    }

    if (this.synchronizer._impl.audioInputEnded) {
      this.logger.warn('audio input ended; starting a new transcription segment');
      this.synchronizer.rotateSegment();
      await this.synchronizer.barrier();
    }
    this.synchronizer._impl.pushAudio(frame);
  }

  flush() {
    super.flush();
    this.nextInChainAudio.flush();
    if (this.segmentOpen) {
      this.segmentOpen = false;
      this.lastSegmentAccepted = this.segmentAccepted;
    }

    if (!this.synchronizer.outputsAttached || !this.synchronizer.enabled) {
      return;
    }

    // If a previous (interrupted) speech was rotated out early by an incoming capture_text,
    // this flush belongs to that already-closed segment. Applying endAudioInput to the current
    // `_impl` would mark the NEXT reply's audio as ended and trigger a spurious rotation that
    // drops its transcript. Skip it; the pending stale playback_finished finalizes the old one.
    if (this.synchronizer._pendingRotatedSegments.length > 0) {
      return;
    }

    if (!this.pushedDuration) {
      // For timed texts, audio goes directly to room without going through synchronizer.
      // If text was pushed but no audio, still end audio input so text can be processed.
      // Only rotate if there's also no text (truly empty segment).
      if (this.synchronizer._impl.hasPendingText) {
        // Text is pending - end audio input to allow text processing
        this.synchronizer._impl.endAudioInput();
        return;
      }
      // No text and no audio - rotate the segment
      this.synchronizer.rotateSegment();
      return;
    }

    this.synchronizer._impl.endAudioInput();
  }

  clearBuffer() {
    // the user never hears cleared audio, so the segment stops its words here
    this.synchronizer._impl.clearAudio();
    this.nextInChainAudio.clearBuffer();
  }

  override _markInputTruncated(): void {
    this.synchronizer._impl.audioTruncated = true;
    super._markInputTruncated();
  }

  async waitForPlayout(): Promise<PlaybackFinishedEvent> {
    const drift = this.pendingPlayoutSegments - this.nextInChainAudio.pendingPlayoutSegments;
    for (let i = 0; i < drift; i++) {
      this.settleDriftFinish();
    }
    return super.waitForPlayout();
  }

  /**
   * Synthetic finish for a segment the downstream output dropped. Routed through the
   * synchronizer like a real finish (mark finished, attach transcript, rotate), but paired
   * only with queue entries that were *not* accepted downstream — an accepted entry's real
   * finish is still in flight and must settle it instead.
   */
  private settleDriftFinish(): void {
    const ev: PlaybackFinishedEvent = { playbackPosition: 0, interrupted: true };
    if (!this.synchronizer.outputsAttached || !this.synchronizer.enabled) {
      super.onPlaybackFinished(ev);
      return;
    }

    const queue = this.synchronizer._pendingRotatedSegments;
    const idx = queue.findIndex((entry) => !entry.acceptedDownstream);
    if (idx >= 0) {
      const [entry] = queue.splice(idx, 1);
      super.onPlaybackFinished({
        ...ev,
        synchronizedTranscript: entry!.impl.synchronizedTranscript,
      });
      this.pushedDuration = 0.0;
      return;
    }

    // the dropped segment is the current one
    this.synchronizer._impl.markPlaybackFinished(ev.playbackPosition, ev.interrupted);
    super.onPlaybackFinished({
      ...ev,
      synchronizedTranscript: this.synchronizer._impl.synchronizedTranscript,
    });
    this.synchronizer.rotateSegment();
    this.pushedDuration = 0.0;
  }

  // this is going to be automatically called by the next_in_chain
  onPlaybackStarted(createdAt: number): void {
    super.onPlaybackStarted(createdAt);
    if (this.synchronizer.outputsAttached && this.synchronizer.enabled) {
      this.synchronizer._impl.onPlaybackStarted(createdAt);
    }
  }

  // this is going to be automatically called by the next_in_chain
  onPlaybackFinished(ev: PlaybackFinishedEvent) {
    if (!this.synchronizer.outputsAttached || !this.synchronizer.enabled) {
      super.onPlaybackFinished(ev);
      return;
    }

    // If a segment was rotated out by an incoming capture_text before its own
    // playback_finished arrived, this event belongs to that already-closed segment — not the
    // freshly-rotated current `_impl` (which holds the next reply). Settle the old one and
    // leave the current segment untouched, so the new reply's leading text isn't dropped.
    // Real finishes can only be for segments the downstream accepted; dropped entries are
    // settled by `settleDriftFinish` instead.
    const queue = this.synchronizer._pendingRotatedSegments;
    const idx = queue.findIndex((entry) => entry.acceptedDownstream);
    if (idx >= 0) {
      const [entry] = queue.splice(idx, 1);
      super.onPlaybackFinished({
        playbackPosition: ev.playbackPosition,
        interrupted: ev.interrupted,
        synchronizedTranscript: entry!.impl.synchronizedTranscript,
      });
      this.pushedDuration = 0.0;
      return;
    }

    this.synchronizer._impl.markPlaybackFinished(ev.playbackPosition, ev.interrupted);
    super.onPlaybackFinished({
      playbackPosition: ev.playbackPosition,
      interrupted: ev.interrupted,
      synchronizedTranscript: this.synchronizer._impl.synchronizedTranscript,
    });

    this.synchronizer.rotateSegment();
    this.pushedDuration = 0.0;
  }

  onAttached(): void {
    super.onAttached();
    this.synchronizer._onAttachmentChanged({ audioAttached: true });
  }

  onDetached(): void {
    super.onDetached();
    this.synchronizer._onAttachmentChanged({ audioAttached: false });
  }
}

class SyncedTextOutput extends TextOutput {
  private capturing: boolean = false;
  private logger = log();

  constructor(
    private readonly synchronizer: TranscriptionSynchronizer,
    public readonly nextInChain: TextOutput,
  ) {
    super(nextInChain);
  }

  async captureText(text: string | TimedString): Promise<void> {
    await this.synchronizer.barrier();

    const textStr = isTimedString(text) ? text.text : text;

    if (!this.synchronizer.enabled) {
      await this.nextInChain.captureText(textStr);
      return;
    }

    if (!this.synchronizer.outputsAttached) {
      if (
        this.synchronizer._textAttached &&
        !this.synchronizer._audioAttached &&
        !this.synchronizer._warnedAsymmetricDetach
      ) {
        this.synchronizer._warnedAsymmetricDetach = true;
        this.logger.warn(
          { hint: 'set session.output.audio before AgentSession.start()' },
          'audio output detached while transcription was active; transcript synchronization is disabled',
        );
      }
      // pass through to the next in chain (extract string from TimedString if needed)
      await this.nextInChain.captureText(textStr);
      return;
    }

    this.capturing = true;
    if (this.synchronizer._impl.textInputEnded) {
      this.logger.warn('text input ended; starting a new transcription segment');
      // This segment's text input already ended but its on_playback_finished hasn't arrived
      // yet (interrupt + fast next reply). Remember it so the still-pending playback_finished
      // settles *this* segment, not the new one we're about to rotate in.
      this.synchronizer._pendingRotatedSegments.push({
        impl: this.synchronizer._impl,
        acceptedDownstream: this.synchronizer.audioOutput._rotationCandidateAccepted,
      });
      this.synchronizer.rotateSegment();
      await this.synchronizer.barrier();
    }
    // Pass the TimedString to pushText for timing extraction
    this.synchronizer._impl.pushText(text);
  }

  async flush() {
    // Wait for any pending rotation to complete before accessing _impl
    await this.synchronizer.barrier();

    if (!this.synchronizer.enabled || !this.synchronizer.outputsAttached) {
      this.capturing = false;
      this.nextInChain.flush();
      return;
    }

    if (!this.capturing) {
      return;
    }

    this.capturing = false;
    this.synchronizer._impl.endTextInput();
  }

  onAttached(): void {
    super.onAttached();
    this.synchronizer._onAttachmentChanged({ textAttached: true });
  }

  onDetached(): void {
    super.onDetached();
    this.synchronizer._onAttachmentChanged({ textAttached: false });
  }
}
