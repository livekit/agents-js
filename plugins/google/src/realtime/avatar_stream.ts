// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { AudioByteStream, log } from '@livekit/agents';
import { AudioFrame, VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { type ChildProcess, spawn } from 'node:child_process';
import type { PassThrough, Readable, Writable } from 'node:stream';

export const AVATAR_AUDIO_SAMPLE_RATE = 24000;
export const AVATAR_AUDIO_CHANNELS = 1;
export const AVATAR_VIDEO_FPS = 24;

const SPEECH_PEAK = 300;
const AVATAR_FRAME_KEY = 'lk.google.avatar_stream';
const AVATAR_TIME_KEY = 'lk.google.avatar_stream_time';

type DrainWaiter = {
  callback: (mediaEnd: number) => void;
  audioEnd: number;
  videoEnd: number;
  barrierReady: boolean;
  waitsForProbe: boolean;
};

type TrackInfo = { kind: 'audio' | 'video'; timescale: number };

/** Decodes one continuous fragmented MP4 stream from a Gemini Live connection. */
export class AvatarStreamDecoder {
  private process?: ChildProcess;
  private input?: Writable;
  private video?: Readable;
  private audio?: Readable;
  private dimensions?: { width: number; height: number };
  private probeBytes = Buffer.alloc(0);
  private pendingVideo = Buffer.alloc(0);
  private audioBytes = new AudioByteStream(
    AVATAR_AUDIO_SAMPLE_RATE,
    AVATAR_AUDIO_CHANNELS,
    Math.floor(AVATAR_AUDIO_SAMPLE_RATE / 50),
  );
  private writeBarrier = Promise.resolve();
  private mediaEnd = 0;
  private audioEnd = 0;
  private videoEnd = 0;
  private pushedAudioEnd = 0;
  private pushedVideoEnd = 0;
  private tracks = new Map<number, TrackInfo>();
  private videoFrames = 0;
  private audioSamples = 0;
  private closed = false;
  private failure?: Error;
  private waiters = new Set<DrainWaiter>();
  private written = 0;
  private probeResolved = false;

  constructor(
    private callbacks: {
      onVideo: (frame: VideoFrame) => void;
      onAudio: (frame: AudioFrame) => void;
      onError?: (error: Error) => void;
    },
  ) {}

  push(data: Uint8Array): void {
    if (this.closed || data.length === 0) return;
    if (!this.dimensions) {
      this.probeBytes = Buffer.concat([this.probeBytes, Buffer.from(data)]);
      this.dimensions = mp4VideoDimensions(this.probeBytes);
      this.readTrackInfo(this.probeBytes);
      if (this.dimensions && this.tracks.size) this.probeBytes = Buffer.alloc(0);
    }
    this.readFragmentEnds(Buffer.from(data));
    this.start();

    const bytes = Buffer.from(data);
    this.written += bytes.length;
    this.writeBarrier = this.writeBarrier
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            this.input!.write(bytes, (error) => (error ? reject(error) : resolve()));
          }),
      )
      .catch((error: unknown) => this.fail(asError(error)));
  }

  callWhenDrained(callback: () => void): void {
    this.addWaiter(() => callback());
  }

  callWithMediaEndWhenDrained(callback: (mediaEnd: number) => void): void {
    this.addWaiter(callback);
  }

  private addWaiter(callback: (mediaEnd: number) => void): void {
    if (this.closed) {
      callback(this.mediaEnd);
      return;
    }
    const waiter: DrainWaiter = {
      callback,
      audioEnd: this.pushedAudioEnd,
      videoEnd: this.pushedVideoEnd,
      barrierReady: false,
      waitsForProbe: this.written > 0 && !this.probeResolved,
    };
    this.waiters.add(waiter);
    void this.writeBarrier.finally(() => {
      waiter.barrierReady = true;
      this.runDueWaiters();
    });
  }

  private runDueWaiters(): void {
    const tolerance = 1 / AVATAR_AUDIO_SAMPLE_RATE;
    for (const waiter of this.waiters) {
      if (!waiter.barrierReady || (waiter.waitsForProbe && !this.probeResolved)) continue;
      if (this.audioEnd + tolerance < waiter.audioEnd) continue;
      if (this.videoEnd + tolerance < waiter.videoEnd) continue;
      this.waiters.delete(waiter);
      waiter.callback(this.mediaEnd);
    }
  }

  private start(): void {
    if (this.process) return;
    const child: ChildProcess = spawn(
      process.env.LIVEKIT_FFMPEG_PATH || 'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-fflags',
        'nobuffer',
        '-f',
        'mp4',
        '-i',
        'pipe:0',
        '-map',
        '0:v:0',
        '-pix_fmt',
        'yuv420p',
        '-f',
        'rawvideo',
        'pipe:1',
        '-map',
        '0:a:0',
        '-ac',
        String(AVATAR_AUDIO_CHANNELS),
        '-ar',
        String(AVATAR_AUDIO_SAMPLE_RATE),
        '-f',
        's16le',
        'pipe:3',
      ],
      { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
    );
    if (!child.stdin || !child.stdout || !child.stderr || !child.stdio[3]) {
      this.fail(new Error('failed to create Gemini avatar decoder pipes'));
      child.kill('SIGKILL');
      return;
    }
    this.process = child;
    this.input = child.stdin;
    this.video = child.stdout;
    this.audio = child.stdio[3] as PassThrough;
    child.stdout.on('data', (chunk: Buffer) => this.onVideoData(chunk));
    this.audio.on('data', (chunk: Buffer) => this.onAudioData(chunk));
    child.stderr.resume();
    child.stdin.on('error', (error: Error) => this.fail(error));
    child.stdout.on('error', (error: Error) => this.fail(error));
    this.audio.on('error', (error) => this.fail(error));
    child.once('error', (error: Error) => this.fail(error));
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (!this.closed && code !== 0) {
        this.fail(new Error(`Gemini avatar decoder exited with code ${code ?? signal}`));
      }
    });
  }

  private onVideoData(chunk: Buffer): void {
    const dimensions = this.dimensions;
    if (!dimensions) {
      this.fail(new Error('Gemini avatar MP4 did not declare video dimensions'));
      return;
    }
    this.pendingVideo = Buffer.concat([this.pendingVideo, chunk]);
    const frameSize = Math.ceil((dimensions.width * dimensions.height * 3) / 2);
    while (this.pendingVideo.length >= frameSize) {
      const bytes = this.pendingVideo.subarray(0, frameSize);
      this.pendingVideo = this.pendingVideo.subarray(frameSize);
      const start = this.videoFrames++ / AVATAR_VIDEO_FPS;
      this.videoEnd = start + 1 / AVATAR_VIDEO_FPS;
      this.mediaEnd = Math.max(this.mediaEnd, this.videoEnd);
      this.markProbed();
      this.callbacks.onVideo(
        new VideoFrame(
          new Uint8Array(bytes),
          dimensions.width,
          dimensions.height,
          VideoBufferType.I420,
        ),
      );
      this.runDueWaiters();
    }
  }

  private onAudioData(chunk: Buffer): void {
    for (const frame of this.audioBytes.write(chunk)) {
      const start = this.audioSamples / AVATAR_AUDIO_SAMPLE_RATE;
      this.audioSamples += frame.samplesPerChannel;
      frame.userdata[AVATAR_TIME_KEY] = start;
      this.audioEnd = start + frame.samplesPerChannel / frame.sampleRate;
      this.mediaEnd = Math.max(this.mediaEnd, this.audioEnd);
      this.markProbed();
      this.callbacks.onAudio(frame);
      this.runDueWaiters();
    }
  }

  private fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    log().error({ error }, 'failed to decode the Gemini avatar stream');
    this.callbacks.onError?.(error);
  }

  private markProbed(): void {
    if (this.probeResolved) return;
    this.probeResolved = true;
    this.runDueWaiters();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.markProbed();
    const child = this.process;
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
        this.input?.end();
        const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
        await closed.finally(() => clearTimeout(timer));
      }
    }
    for (const waiter of this.waiters) waiter.callback(this.mediaEnd);
    this.waiters.clear();
  }

  private readTrackInfo(data: Buffer): void {
    for (const moov of boxes(data).filter((box) => box.type === 'moov')) {
      for (const trak of boxes(data, moov.dataStart, moov.end).filter(
        (box) => box.type === 'trak',
      )) {
        const children = boxes(data, trak.dataStart, trak.end);
        const tkhd = children.find((box) => box.type === 'tkhd');
        const mdia = children.find((box) => box.type === 'mdia');
        if (!tkhd || !mdia) continue;
        const mdiaChildren = boxes(data, mdia.dataStart, mdia.end);
        const mdhd = mdiaChildren.find((box) => box.type === 'mdhd');
        const hdlr = mdiaChildren.find((box) => box.type === 'hdlr');
        if (!mdhd || !hdlr) continue;
        const trackVersion = data[tkhd.dataStart];
        const mediaVersion = data[mdhd.dataStart];
        const trackIdOffset = tkhd.dataStart + (trackVersion === 1 ? 20 : 12);
        const timescaleOffset = mdhd.dataStart + (mediaVersion === 1 ? 20 : 12);
        if (trackIdOffset + 4 > tkhd.end || timescaleOffset + 4 > mdhd.end) continue;
        const trackId = data.readUInt32BE(trackIdOffset);
        const timescale = data.readUInt32BE(timescaleOffset);
        const handler = data.toString('ascii', hdlr.dataStart + 8, hdlr.dataStart + 12);
        const kind = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : undefined;
        if (kind && timescale) this.tracks.set(trackId, { kind, timescale });
      }
    }
  }

  private readFragmentEnds(data: Buffer): void {
    for (const moof of boxes(data).filter((box) => box.type === 'moof')) {
      for (const traf of boxes(data, moof.dataStart, moof.end).filter(
        (box) => box.type === 'traf',
      )) {
        const children = boxes(data, traf.dataStart, traf.end);
        const tfhd = children.find((box) => box.type === 'tfhd');
        const tfdt = children.find((box) => box.type === 'tfdt');
        const truns = children.filter((box) => box.type === 'trun');
        if (!tfhd || !tfdt || !truns.length) continue;

        const tfhdFlags = data.readUIntBE(tfhd.dataStart + 1, 3);
        const trackId = data.readUInt32BE(tfhd.dataStart + 4);
        const track = this.tracks.get(trackId);
        if (!track) continue;
        let tfhdOffset = tfhd.dataStart + 8;
        if (tfhdFlags & 0x000001) tfhdOffset += 8;
        if (tfhdFlags & 0x000002) tfhdOffset += 4;
        const defaultDuration =
          tfhdFlags & 0x000008 && tfhdOffset + 4 <= tfhd.end ? data.readUInt32BE(tfhdOffset) : 0;

        const decodeVersion = data[tfdt.dataStart];
        let decodeTime =
          decodeVersion === 1
            ? Number(data.readBigUInt64BE(tfdt.dataStart + 4))
            : data.readUInt32BE(tfdt.dataStart + 4);
        for (const trun of truns) {
          const flags = data.readUIntBE(trun.dataStart + 1, 3);
          const sampleCount = data.readUInt32BE(trun.dataStart + 4);
          let offset = trun.dataStart + 8;
          if (flags & 0x000001) offset += 4;
          if (flags & 0x000004) offset += 4;
          for (let sample = 0; sample < sampleCount; sample++) {
            const duration = flags & 0x000100 ? data.readUInt32BE(offset) : defaultDuration;
            decodeTime += duration;
            if (flags & 0x000100) offset += 4;
            if (flags & 0x000200) offset += 4;
            if (flags & 0x000400) offset += 4;
            if (flags & 0x000800) offset += 4;
          }
        }
        const end = decodeTime / track.timescale;
        if (track.kind === 'audio') this.pushedAudioEnd = Math.max(this.pushedAudioEnd, end);
        else this.pushedVideoEnd = Math.max(this.pushedVideoEnd, end);
      }
    }
  }
}

export function avatarFrameTime(frame: AudioFrame): number | undefined {
  const value = frame.userdata[AVATAR_TIME_KEY];
  return typeof value === 'number' ? value : undefined;
}

export function isSpeech(frame: AudioFrame): boolean {
  let peak = 0;
  for (const sample of frame.data) peak = Math.max(peak, Math.abs(sample));
  return frame.data.length > 0 && peak > SPEECH_PEAK;
}

export function markAvatarFrame(frame: AudioFrame): void {
  frame.userdata[AVATAR_FRAME_KEY] = true;
}

export function isAvatarFrame(frame: AudioFrame): boolean {
  return frame.userdata[AVATAR_FRAME_KEY] === true;
}

export function silentLike(frame: AudioFrame): AudioFrame {
  return new AudioFrame(
    new Int16Array(frame.data.length),
    frame.sampleRate,
    frame.channels,
    frame.samplesPerChannel,
  );
}

function mp4VideoDimensions(data: Uint8Array): { width: number; height: number } | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let offset = 0; offset + 36 <= bytes.length; offset++) {
    if (bytes.toString('ascii', offset + 4, offset + 8) !== 'avc1') continue;
    const size = bytes.readUInt32BE(offset);
    if (size < 36 || offset + size > bytes.length) continue;
    const width = bytes.readUInt16BE(offset + 32);
    const height = bytes.readUInt16BE(offset + 34);
    if (width && height) return { width, height };
  }
  return undefined;
}

type Mp4Box = { type: string; dataStart: number; end: number };

function boxes(data: Buffer, start = 0, end = data.length): Mp4Box[] {
  const result: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      const extended = data.readBigUInt64BE(offset + 8);
      if (extended > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(extended);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;
    result.push({ type, dataStart: offset + headerSize, end: offset + size });
    offset += size;
  }
  return result;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}
