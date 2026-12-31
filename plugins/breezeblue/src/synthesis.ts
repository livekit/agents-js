// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  APIStatusError,
  APITimeoutError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  intervalForRetry,
  log,
  shortuuid,
  type tts,
} from '@livekit/agents';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BreezePool, type Connection, withTimeout } from './connection.js';

interface Request {
  pool: BreezePool;
  instructions?: string;
  options: APIConnectOptions;
  signal: AbortSignal;
  input: (signal: AbortSignal) => AsyncIterable<string | null>;
  output: (audio: tts.SynthesizedAudio) => void;
  onTurn?: (id: string) => void;
}

// Keep only a possible partial word near the cap. Ordinary deltas go straight through.
const WORD_LOOKAHEAD = 64;
const wordChar = /[\p{L}\p{M}\p{N}'’]/u;

export async function synthesize(request: Request): Promise<void> {
  const { pool, instructions, options, output } = request;
  const signal = AbortSignal.any([request.signal, pool.shutdown.signal]);
  const { timeoutMs } = options;
  const requestId = shortuuid();
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  let conn: Connection | undefined;
  let reader: Promise<void> | undefined;
  let turnId = '';
  let segmentId = '';
  let characters = 0;
  let inWord = false;
  let buffered = '';
  let retries = 0;
  let ending = false;
  let pending: tts.SynthesizedAudio | undefined;
  let timer: NodeJS.Timeout | undefined;

  // Keep the last frame until we know if the segment continues in another turn.
  function emit(frames: ReturnType<AudioByteStream['write']>) {
    for (const frame of frames) {
      if (pending) output(pending);
      pending = { requestId, segmentId, providerRequestId: turnId, frame, final: false };
    }
  }

  async function receive(socket: Connection) {
    let started = false;
    let bytes = 0;
    const audio = new AudioByteStream(24000, 1, 480);
    while (true) {
      const event = await socket.receive(active, turnId);
      if (Buffer.isBuffer(event)) {
        // Binary audio is untagged. Ignore late PCM from a cancelled turn.
        if (started && event.length) {
          if (ending) timer?.refresh();
          bytes += event.length;
          emit(audio.write(event));
        }
      } else if (event.turn_id === turnId) {
        if (event.type === 'audio.started') started = true;
        if (event.type === 'turn.cancelled') {
          throw new APIConnectionError({ message: 'Breeze cancelled the active turn' });
        }
        if (event.type === 'turn.done') {
          if (!ending || !bytes || bytes % 2) {
            throw new APIConnectionError({
              message: 'Breeze returned incomplete or missing audio',
            });
          }
          emit(audio.flush());
          return;
        }
      }
    }
  }

  async function admit(deadline: AbortSignal): Promise<Connection> {
    while (true) {
      deadline.throwIfAborted();
      conn = await pool.get(timeoutMs, deadline);
      if (conn.reusable(instructions)) break;
      pool.remove(conn);
      conn = undefined;
    }
    deadline.throwIfAborted();
    turnId = shortuuid();
    await conn.start(turnId, deadline, instructions);
    return conn;
  }

  async function start(): Promise<Connection> {
    // Reserve half of the speech read window for audio startup or a fallback provider.
    const budget = Math.max(
      1,
      Math.floor(Math.min(timeoutMs, DEFAULT_API_CONNECT_OPTIONS.timeoutMs) / 2),
    );
    const expires = performance.now() + budget;
    const deadline = withTimeout(budget, active);
    while (true) {
      try {
        conn = await admit(deadline);
        break;
      } catch (error) {
        deadline.throwIfAborted();
        if (retries >= options.maxRetry || !(error instanceof APIError && error.retryable)) {
          throw error;
        }
        const hint = error instanceof APIStatusError ? error.retryAfterMs ?? 0 : 0;
        const delay = Math.max(intervalForRetry(options, retries), hint);
        if (performance.now() + delay >= expires) throw error;
        if (conn && error instanceof APIStatusError) pool.defer(error);
        const retryAt = performance.now() + delay;
        if (conn) pool.remove(conn);
        conn = undefined;
        retries++;
        // Timers can fire slightly early. Never retry before the provider's deadline.
        while (performance.now() < retryAt) {
          await sleep(Math.ceil(retryAt - performance.now()), undefined, { signal: active });
        }
      }
    }
    segmentId ||= turnId;
    characters = 0;
    inWord = false;
    ending = false;
    request.onTurn?.(turnId);
    // Wake a blocked input reader immediately on provider failure.
    reader = receive(conn).catch((error: unknown) => controller.abort(error));
    timer = setInterval(() => {
      try {
        conn?.send('ping');
      } catch (error) {
        controller.abort(error);
      }
    }, conn.idleMs / 2);
    return conn;
  }

  async function finishTurn() {
    if (!conn) return;
    ending = true;
    clearInterval(timer);
    timer = setTimeout(() => controller.abort(new APITimeoutError({})), timeoutMs);
    conn.send('turn.end', { turn_id: turnId });
    await reader;
    clearTimeout(timer);
    active.throwIfAborted();
    reader = undefined;
    pool.put(conn);
    conn = undefined;
  }

  async function finishSegment() {
    await finishTurn();
    if (pending) output({ ...pending, final: true });
    pending = undefined;
    segmentId = '';
  }

  function append(socket: Connection, chars: string[]) {
    let chunk = '';
    let bytes = 0;
    // Appends in the same turn share context, so only the UTF-8 byte cap matters here.
    for (const char of chars) {
      const width = Buffer.byteLength(char);
      if (width > socket.maxBytes) {
        throw new APIError('Breeze append limit smaller than a character', { retryable: false });
      }
      if (bytes + width > socket.maxBytes) {
        socket.send('text.append', { turn_id: turnId, text: chunk });
        chunk = '';
        bytes = 0;
      }
      chunk += char;
      bytes += width;
    }
    socket.send('text.append', { turn_id: turnId, text: chunk });
    characters += chars.length;
    inWord = wordChar.test(chars[chars.length - 1]!);
  }

  async function feed(delta: string, final: boolean) {
    const text = buffered + delta;
    buffered = '';
    const chars = Array.from(text);
    let offset = 0;
    while (offset < chars.length) {
      active.throwIfAborted();
      if (!conn && !chars[offset]!.trim() && !chars.slice(offset).join('').trim()) {
        if (!final) buffered = chars.slice(offset).join('');
        return;
      }
      const socket = conn ?? (await start());
      const room = socket.maxCharacters - characters;
      let end = Math.min(offset + room, chars.length);
      if (!characters && !chars.slice(offset, end).join('').trim()) {
        offset = end;
        continue;
      }
      const next = chars[end];
      const hold = !final && next === undefined && offset + room - end < WORD_LOOKAHEAD;
      if (hold || (next && wordChar.test(next))) {
        // Move the entire trailing word across turns, including when it spans LLM deltas.
        let boundary = end;
        while (boundary > offset && wordChar.test(chars[boundary - 1]!)) boundary--;
        const canMove =
          boundary > offset
            ? characters > 0 || !!chars.slice(offset, boundary).join('').trim()
            : characters > 0 && !inWord;
        if (canMove) end = boundary;
      }
      if (end > offset) append(socket, chars.slice(offset, end));
      offset = end;
      if (hold && offset < chars.length) {
        buffered = chars.slice(offset).join('');
        return;
      }
      if (offset < chars.length || characters === socket.maxCharacters) await finishTurn();
    }
  }

  try {
    for await (const delta of request.input(active)) {
      await feed(delta ?? '', delta === null);
      if (delta === null) await finishSegment();
    }
    await feed('', true);
    await finishSegment();
  } catch (error) {
    if (signal.aborted) {
      if (conn && reader) {
        await reader;
        try {
          conn.send('turn.cancel', { turn_id: turnId });
          pool.put(conn);
          conn = undefined;
        } catch {
          log().debug('Breeze socket closed before turn cancellation');
        }
      }
      return;
    }
    // Admission owns retries. LiveKit must not replay the entire reply.
    const cause = controller.signal.reason ?? error;
    if (cause instanceof APIStatusError && cause.statusCode === 499) return;
    if (cause instanceof APIError && !cause.retryable) throw cause;
    const noRetry = { retryable: false };
    if (cause instanceof APIStatusError) {
      if (conn) pool.defer(cause);
      throw new APIStatusError({
        message: cause.message,
        options: { ...noRetry, statusCode: cause.statusCode, retryAfterMs: cause.retryAfterMs },
      });
    }
    if (cause instanceof APITimeoutError || cause?.name === 'TimeoutError') {
      throw new APITimeoutError({ options: noRetry });
    }
    throw new APIConnectionError({ message: 'Breeze synthesis failed', options: noRetry });
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (conn) pool.remove(conn);
  }
}
