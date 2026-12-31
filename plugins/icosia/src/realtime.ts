// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { type RawData, WebSocket } from 'ws';
import type { IcosiaAPIClient } from './api.js';
import { IcosiaCommandError, IcosiaError, redactSensitiveText } from './errors.js';
import { log } from './log.js';
import {
  type AspectRatio,
  type CommandReceipt,
  type IdleMode,
  type SessionProfile,
  type SessionReadyInfo,
  parseSessionReadyInfo,
} from './types.js';

/** Target command lifecycle stage to await. @public */
export type WaitLevel = 'accepted' | 'on_air' | 'done';

/** Options for {@link IcosiaRealtimeController}. @public */
export interface IcosiaRealtimeControllerOptions {
  /** Maximum automatic reconnect attempts after unexpected socket closure. Defaults to `3`. */
  maxReconnectAttempts?: number;
  /** Base reconnect backoff delay in milliseconds (doubled per attempt). Defaults to `500`. */
  reconnectBaseDelayMs?: number;
  /** Maximum time in milliseconds to wait for `session.ready` after reconnecting. Defaults to `10000`. */
  reconnectReadyTimeoutMs?: number;
  /** WebSocket ping heartbeat interval in milliseconds. Defaults to `20000`. */
  heartbeatIntervalMs?: number;
  /** Invoked when the control WebSocket drops unexpectedly and enters automatic reconnect. */
  onReconnecting?: () => void;
  /** Invoked when automatic reconnect completes and `session.ready` has been received. */
  onReconnected?: () => void;
  /** Invoked once when the control WebSocket closes permanently or exhausts reconnect attempts. */
  onDisconnect?: (error: IcosiaError) => void;
}

/** Options for {@link IcosiaRealtimeController.connect}. @public */
export interface ConnectOptions {
  /** Maximum time in milliseconds to wait for the WebSocket upgrade handshake. Defaults to `30000`. */
  timeoutMs?: number;
}

/** Options for {@link IcosiaRealtimeController.startAvatar}. @public */
export interface StartAvatarOptions {
  avatarId?: string;
  profile?: SessionProfile;
  idleMode?: IdleMode;
  aspectRatio?: AspectRatio;
  scenePrompt?: string;
  outputs?: Record<string, unknown>[];
  timeoutMs?: number;
}

/** Options for {@link IcosiaRealtimeController.sendCommand}. @public */
export interface SendCommandOptions {
  waitFor?: WaitLevel;
  timeoutMs?: number;
  retryOnBusy?: number;
}

/** Options for {@link IcosiaRealtimeController.openAudioClip}. @public */
export interface OpenAudioClipOptions {
  clipId?: string;
  when?: 'queue' | 'now';
  text?: string;
  waitForDone?: boolean;
  /** Optional callback invoked when `command.accepted` arrives for this clip. */
  onAccepted?: (event: Record<string, unknown>) => void;
  /** Optional callback invoked when `command.on_air` arrives for this clip. */
  onOnAir?: (event: Record<string, unknown>) => void;
}

/** Return value of {@link IcosiaRealtimeController.openAudioClip}. @public */
export interface OpenAudioClipResult {
  clipId: string;
  donePromise: Promise<CommandReceipt>;
  cancel: (reason?: string) => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
}

interface PendingCommand {
  waitFor: WaitLevel;
  deferred: Deferred<CommandReceipt>;
  accepted?: Record<string, unknown>;
  onAir?: Record<string, unknown>;
  onAccepted?: (event: Record<string, unknown>) => void;
  onOnAir?: (event: Record<string, unknown>) => void;
}

const ICOSIA_WS_PROTOCOL = 'icosia.v1';

/** Manages the ICOSIA `icosia.v1` control WebSocket for a live session. @public */
export class IcosiaRealtimeController {
  readonly sessionId: string;
  private readonly client: IcosiaAPIClient;
  private readonly maxReconnectAttempts: number;
  private reconnectBaseDelayMs: number;
  private readonly reconnectReadyTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly onReconnecting?: () => void;
  private readonly onReconnected?: () => void;
  private readonly onDisconnect?: (error: IcosiaError) => void;
  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private reconnectingWs: WebSocket | null = null;
  private cancelConnect: ((reason: string) => void) | null = null;
  private cancelReconnectWait: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readyDeferred: Deferred<SessionReadyInfo> | null = null;
  private pendingStartId: string | null = null;
  private readonly pending = new Map<string, PendingCommand>();
  private closed = false;
  private reconnecting = false;
  private disconnectNotified = false;
  private connectionGeneration = 0;
  private lastStartPayload: Record<string, unknown> | null = null;
  private readyInfoValue: SessionReadyInfo | null = null;

  constructor(
    client: IcosiaAPIClient,
    sessionId: string,
    options: IcosiaRealtimeControllerOptions = {},
  ) {
    this.client = client;
    this.sessionId = sessionId;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 3;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 500;
    this.reconnectReadyTimeoutMs = options.reconnectReadyTimeoutMs ?? 10_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.onReconnecting = options.onReconnecting;
    this.onReconnected = options.onReconnected;
    this.onDisconnect = options.onDisconnect;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get isReconnecting(): boolean {
    return this.reconnecting;
  }

  /**
   * Monotonic counter incremented whenever the live control WebSocket changes
   * (connect, close, reconnect, or close). Used by {@link IcosiaAudioOutput} to
   * detect when an active audio clip was invalidated by a disconnect/reconnect.
   * @internal
   */
  get _connectionGeneration(): number {
    return this.connectionGeneration;
  }

  get readyInfo(): SessionReadyInfo | null {
    return this.readyInfoValue;
  }

  async connect(options: ConnectOptions = {}): Promise<void> {
    if (this.isConnected) {
      return;
    }
    this.closed = false;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const ws = await this.openSocket(timeoutMs);

    this.ws = ws;
    this.connectionGeneration++;
    this.attachSocketHandlers(ws);
    this.startHeartbeat(ws);
  }

  private async openSocket(timeoutMs: number): Promise<WebSocket> {
    if (this.closed) {
      throw new IcosiaError('Control session closed');
    }
    const url = this.client.wsUrlForSession(this.sessionId);

    const ws = new WebSocket(url, [ICOSIA_WS_PROTOCOL], {
      headers: this.client._getAuthHeaders(),
    });
    this.connectingWs = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('unexpected-response', onUnexpectedResponse);
        if (this.connectingWs === ws) {
          this.connectingWs = null;
        }
        if (this.cancelConnect === abortHandshake) {
          this.cancelConnect = null;
        }
      };

      const terminateQuietly = () => {
        ws.on('error', () => undefined);
        try {
          ws.terminate();
        } catch {
          // Ignore termination errors.
        }
      };

      const abortHandshake = (reason: string, retryable = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        terminateQuietly();
        reject(new IcosiaError(reason, { retryable }));
      };

      this.cancelConnect = (reason: string) => abortHandshake(reason, false);

      const onOpen = () => {
        if (settled) return;
        if (this.closed || this.connectingWs !== ws) {
          settled = true;
          cleanup();
          terminateQuietly();
          reject(new IcosiaError('Control session closed during WebSocket handshake'));
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const onUnexpectedResponse = (
        _req: unknown,
        res: { statusCode?: number; resume(): void },
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        const status = res.statusCode ?? 0;
        res.resume();
        terminateQuietly();
        reject(new IcosiaError(`ICOSIA control WebSocket handshake failed (HTTP ${status})`));
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new IcosiaError(
            `ICOSIA control WebSocket connection failed: ${redactSensitiveText(err.message)}`,
            { retryable: true },
          ),
        );
      };

      timer = setTimeout(
        () => {
          abortHandshake(`ICOSIA control WebSocket handshake timed out after ${timeoutMs}ms`, true);
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();

      ws.once('open', onOpen);
      ws.once('unexpected-response', onUnexpectedResponse);
      ws.once('error', onError);
    });

    if (this.closed) {
      this.disposeSocketQuietly(ws);
      throw new IcosiaError('Control session closed during WebSocket handshake');
    }

    return ws;
  }

  async startAvatar(options: StartAvatarOptions = {}): Promise<SessionReadyInfo> {
    const totalTimeoutMs = options.timeoutMs ?? 45_000;
    const deadline = Date.now() + totalTimeoutMs;

    await this.connect({ timeoutMs: totalTimeoutMs });
    if (this.closed) {
      throw new IcosiaError('Control session closed while starting avatar');
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new IcosiaError(`Control WebSocket is not connected for session ${this.sessionId}`);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new IcosiaError('Timed out waiting for ICOSIA session.ready', { retryable: true });
    }

    const startId = `start-${shortHex()}`;
    const payload: Record<string, unknown> = {
      event: 'session.start',
      id: startId,
      profile: options.profile ?? 'interactive_stream',
      idle_mode: options.idleMode ?? 'silent_listen',
    };
    if (options.avatarId) {
      payload.references = [{ role: 'identity', asset: options.avatarId }];
    }
    if (options.aspectRatio) {
      payload.aspect_ratio = options.aspectRatio;
    }
    if (options.scenePrompt) {
      payload.scene_prompt = options.scenePrompt;
    }
    if (options.outputs && options.outputs.length > 0) {
      payload.outputs = options.outputs;
    }

    this.lastStartPayload = payload;
    const readyDeferred = createDeferred<SessionReadyInfo>();
    readyDeferred.promise.catch(() => undefined);
    this.readyDeferred = readyDeferred;
    this.pendingStartId = startId;
    try {
      await sendJson(ws, payload);
      return await withTimeout(
        readyDeferred.promise,
        Math.max(1, deadline - Date.now()),
        'Timed out waiting for ICOSIA session.ready',
      );
    } finally {
      if (this.readyDeferred === readyDeferred) {
        this.readyDeferred = null;
      }
      if (this.pendingStartId === startId) {
        this.pendingStartId = null;
      }
    }
  }

  async sendCommand(
    event: Record<string, unknown>,
    options: SendCommandOptions = {},
  ): Promise<CommandReceipt> {
    if (!this.isConnected || this.ws === null) {
      throw new IcosiaError(`Control WebSocket is not connected for session ${this.sessionId}`);
    }

    const waitFor: WaitLevel = options.waitFor ?? 'accepted';
    const timeoutMs = options.timeoutMs ?? 30_000;
    const retryOnBusy = options.retryOnBusy ?? 2;
    const cmdId =
      typeof event.id === 'string' && event.id.length > 0 ? event.id : `cmd-${shortHex()}`;
    const wire = { ...event, id: cmdId };

    for (let attempt = 0; attempt <= retryOnBusy; attempt++) {
      if (!this.isConnected || this.ws === null) {
        throw new IcosiaError(`Control WebSocket is not connected for session ${this.sessionId}`);
      }
      const deferred = createDeferred<CommandReceipt>();
      this.pending.set(cmdId, { waitFor, deferred });
      try {
        await sendJson(this.ws, wire);
        return await withTimeout(
          deferred.promise,
          timeoutMs,
          `Timed out waiting for ICOSIA command ${cmdId}`,
        );
      } catch (err) {
        if (err instanceof IcosiaCommandError && err.code === 'busy' && attempt < retryOnBusy) {
          await delay(500 * Math.pow(2, attempt));
          continue;
        }
        throw err;
      } finally {
        this.pending.delete(cmdId);
      }
    }

    throw new IcosiaError(`Command ${cmdId} exhausted busy retries`);
  }

  async openAudioClip(options: OpenAudioClipOptions = {}): Promise<OpenAudioClipResult> {
    if (!this.isConnected || this.ws === null) {
      throw new IcosiaError(`Control WebSocket is not connected for session ${this.sessionId}`);
    }

    const clipId = options.clipId ?? `audio-${shortHex()}`;
    const deferred = createDeferred<CommandReceipt>();
    // Attach a no-op rejection handler so callers that cancel or ignore donePromise
    // never trigger unhandledRejection events.
    deferred.promise.catch(() => undefined);

    this.pending.set(clipId, {
      waitFor: options.waitForDone ?? true ? 'done' : 'accepted',
      deferred,
      onAccepted: options.onAccepted,
      onOnAir: options.onOnAir,
    });

    const payload: Record<string, unknown> = {
      event: 'drive.speech.audio.start',
      id: clipId,
      when: options.when ?? 'now',
    };
    if (options.text) {
      payload.text = options.text;
    }

    try {
      await sendJson(this.ws, payload);
    } catch (err) {
      this.pending.delete(clipId);
      throw err;
    }

    const cancel = (reason = 'Audio clip cancelled') => {
      const pending = this.pending.get(clipId);
      if (pending && pending.deferred === deferred) {
        this.pending.delete(clipId);
      }
      deferred.reject(new IcosiaError(reason));
    };

    return {
      clipId,
      donePromise: deferred.promise,
      cancel,
    };
  }

  async sendAudioBytes(pcm24kMonoLe: Uint8Array): Promise<void> {
    if (pcm24kMonoLe.byteLength === 0) {
      return;
    }
    if (pcm24kMonoLe.byteLength % 2 !== 0) {
      throw new RangeError('PCM16 audio chunk must have an even number of bytes');
    }
    if (!this.isConnected || this.ws === null) {
      throw new IcosiaError(`Control WebSocket is not connected for session ${this.sessionId}`);
    }
    await sendBinary(this.ws, pcm24kMonoLe);
  }

  async closeAudioClip(clipId: string): Promise<void> {
    if (!this.isConnected || this.ws === null) {
      return;
    }
    await sendJson(this.ws, { event: 'drive.speech.audio.end', id: clipId });
  }

  async aclose(): Promise<void> {
    this.closed = true;
    this.stopHeartbeat();
    if (this.cancelReconnectWait !== null) {
      this.cancelReconnectWait();
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.cancelConnect !== null) {
      this.cancelConnect('Control session closed');
    }
    if (this.connectingWs !== null) {
      const pendingWs = this.connectingWs;
      this.connectingWs = null;
      this.disposeSocketQuietly(pendingWs);
    }
    if (this.reconnectingWs !== null) {
      const pendingReconnectWs = this.reconnectingWs;
      this.reconnectingWs = null;
      this.disposeSocketQuietly(pendingReconnectWs);
    }

    const ws = this.ws;
    this.ws = null;
    this.connectionGeneration++;
    if (ws !== null && ws.readyState === WebSocket.OPEN) {
      try {
        await sendJson(ws, { event: 'session.end', id: `end-${shortHex()}` });
      } catch {
        // Ignore errors while shutting down.
      }
      try {
        ws.close(1000, 'client closed');
      } catch {
        // Ignore close errors.
      }
    } else if (ws !== null && ws.readyState === WebSocket.CONNECTING) {
      this.disposeSocketQuietly(ws);
    }

    this.failPending('Control session closed');
  }

  private disposeSocketQuietly(ws: WebSocket): void {
    ws.removeAllListeners();
    ws.on('error', () => undefined);
    try {
      ws.terminate();
    } catch {
      // Ignore termination errors.
    }
  }

  private attachSocketHandlers(ws: WebSocket): void {
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws || isBinary) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        return;
      }
      if (isRecord(parsed)) {
        this.handleEvent(parsed);
      }
    });

    ws.on('error', (err: Error) => {
      log().warn(
        { error: redactSensitiveText(err.message), sessionId: this.sessionId },
        'ICOSIA control WebSocket error',
      );
    });

    ws.on('close', (code: number) => {
      if (this.ws !== ws) {
        return;
      }
      this.ws = null;
      this.connectionGeneration++;
      this.stopHeartbeat();
      this.failPending(`Control WebSocket closed (code=${code})`);
      if (!this.closed) {
        if (code !== 1008 && this.maxReconnectAttempts > 0) {
          if (!this.reconnecting) {
            void this.attemptReconnect(code);
          }
        } else {
          this.notifyDisconnected(
            new IcosiaError(`ICOSIA control WebSocket closed (code=${code})`),
          );
        }
      }
    });
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // Ignore ping failures; close handler will trigger reconnect.
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async attemptReconnect(closeCode: number): Promise<void> {
    this.reconnecting = true;
    if (this.onReconnecting !== undefined) {
      try {
        this.onReconnecting();
      } catch (err) {
        log().error({ err }, 'Error in ICOSIA WebSocket reconnecting callback');
      }
    }
    let lastError: string | undefined;
    try {
      for (let attempt = 0; attempt < this.maxReconnectAttempts; attempt++) {
        if (this.closed) {
          return;
        }
        await new Promise<void>((resolve) => {
          const finish = () => {
            if (this.reconnectTimer !== null) {
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = null;
            }
            if (this.cancelReconnectWait === finish) {
              this.cancelReconnectWait = null;
            }
            resolve();
          };
          this.cancelReconnectWait = finish;
          this.reconnectTimer = setTimeout(
            finish,
            this.reconnectBaseDelayMs * Math.pow(2, attempt),
          );
          this.reconnectTimer.unref?.();
        });
        if (this.closed) {
          return;
        }

        let candidateWs: WebSocket | null = null;
        let readyDeferred: Deferred<SessionReadyInfo> | null = null;
        let startId: string | null = null;
        try {
          const ws = await this.openSocket(30_000);
          candidateWs = ws;
          this.reconnectingWs = ws;

          const onMessage = (data: RawData, isBinary: boolean) => {
            if (this.reconnectingWs !== ws || isBinary) {
              return;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawDataToString(data));
            } catch {
              return;
            }
            if (isRecord(parsed)) {
              this.handleEvent(parsed);
            }
          };
          const onError = (err: Error) => {
            log().warn(
              { error: redactSensitiveText(err.message), sessionId: this.sessionId },
              'ICOSIA control WebSocket error during reconnect',
            );
          };
          const onClose = (code: number) => {
            if (readyDeferred !== null && !readyDeferred.settled) {
              readyDeferred.reject(
                new IcosiaError(`Control WebSocket closed during reconnect (code=${code})`),
              );
            }
          };

          ws.on('message', onMessage);
          ws.on('error', onError);
          ws.on('close', onClose);

          if (this.lastStartPayload !== null) {
            startId = `start-${shortHex()}`;
            const payload = { ...this.lastStartPayload, id: startId };
            readyDeferred = createDeferred<SessionReadyInfo>();
            readyDeferred.promise.catch(() => undefined);
            this.readyDeferred = readyDeferred;
            this.pendingStartId = startId;

            await sendJson(ws, payload);
            await withTimeout(
              readyDeferred.promise,
              Math.max(1, this.reconnectReadyTimeoutMs),
              `Timed out waiting for ICOSIA session.ready after reconnect (${this.reconnectReadyTimeoutMs}ms)`,
            );
          }

          if (this.closed) {
            this.disposeSocketQuietly(ws);
            if (this.reconnectingWs === ws) {
              this.reconnectingWs = null;
            }
            candidateWs = null;
            return;
          }
          if (ws.readyState !== WebSocket.OPEN) {
            throw new IcosiaError('Control WebSocket closed immediately after reconnect');
          }

          ws.off('message', onMessage);
          ws.off('error', onError);
          ws.off('close', onClose);
          this.reconnectingWs = null;
          candidateWs = null;
          this.ws = ws;
          this.connectionGeneration++;
          this.attachSocketHandlers(ws);
          this.startHeartbeat(ws);

          this.reconnecting = false;
          log().info({ sessionId: this.sessionId }, 'Reconnected ICOSIA control WebSocket');
          if (this.onReconnected !== undefined) {
            try {
              this.onReconnected();
            } catch (err) {
              log().error({ err }, 'Error in ICOSIA WebSocket reconnected callback');
            }
          }
          return;
        } catch (err) {
          if (candidateWs !== null) {
            if (this.reconnectingWs === candidateWs) {
              this.reconnectingWs = null;
            }
            this.disposeSocketQuietly(candidateWs);
            candidateWs = null;
          }
          if (this.closed) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          lastError = redactSensitiveText(message);
          log().warn(
            { attempt: attempt + 1, error: lastError },
            'ICOSIA WebSocket reconnect attempt failed',
          );
        } finally {
          if (readyDeferred !== null && this.readyDeferred === readyDeferred) {
            this.readyDeferred = null;
          }
          if (startId !== null && this.pendingStartId === startId) {
            this.pendingStartId = null;
          }
        }
      }

      if (!this.closed) {
        const detail = lastError ? `: ${lastError}` : '';
        this.notifyDisconnected(
          new IcosiaError(
            `ICOSIA control WebSocket closed (code=${closeCode}) and failed to reconnect after ${this.maxReconnectAttempts} attempts${detail}`,
          ),
        );
      }
    } finally {
      this.reconnecting = false;
    }
  }

  private notifyDisconnected(error: IcosiaError): void {
    if (this.closed || this.disconnectNotified) {
      return;
    }
    this.disconnectNotified = true;
    if (this.onDisconnect !== undefined) {
      try {
        this.onDisconnect(error);
      } catch (err) {
        log().error({ err }, 'Error in ICOSIA WebSocket disconnect callback');
      }
    }
  }

  private failPending(message: string): void {
    const err = new IcosiaError(message);
    this.pendingStartId = null;
    if (this.readyDeferred !== null && !this.readyDeferred.settled) {
      this.readyDeferred.reject(err);
    }
    for (const pending of this.pending.values()) {
      if (!pending.deferred.settled) {
        pending.deferred.reject(err);
      }
    }
    this.pending.clear();
  }

  private handleEvent(ev: Record<string, unknown>): void {
    const kind = typeof ev.event === 'string' ? ev.event : '';
    const cmdId = typeof ev.id === 'string' ? ev.id : '';

    if (kind === 'session.ready') {
      const info = parseSessionReadyInfo(ev);
      this.readyInfoValue = info;
      if (this.readyDeferred !== null && !this.readyDeferred.settled) {
        this.pendingStartId = null;
        this.readyDeferred.resolve(info);
      }
      return;
    }

    if (kind === 'error') {
      const err = new IcosiaCommandError({
        commandId: cmdId,
        code: typeof ev.code === 'string' ? ev.code : 'server_error',
        message: typeof ev.message === 'string' ? ev.message : 'Server error',
      });
      if (this.readyDeferred !== null && !this.readyDeferred.settled) {
        this.pendingStartId = null;
        this.readyDeferred.reject(err);
      } else if (cmdId && this.pending.has(cmdId)) {
        const pending = this.pending.get(cmdId)!;
        this.pending.delete(cmdId);
        if (!pending.deferred.settled) {
          pending.deferred.reject(err);
        }
      }
      return;
    }

    if (
      kind === 'command.rejected' &&
      this.readyDeferred !== null &&
      !this.readyDeferred.settled &&
      this.pendingStartId !== null &&
      cmdId === this.pendingStartId
    ) {
      this.pendingStartId = null;
      this.readyDeferred.reject(
        new IcosiaCommandError({
          commandId: cmdId,
          code: typeof ev.code === 'string' ? ev.code : 'rejected',
          message: typeof ev.message === 'string' ? ev.message : 'Session start rejected',
        }),
      );
      return;
    }

    const pendingCmd = this.pending.get(cmdId);
    if (!pendingCmd) {
      return;
    }

    if (kind === 'command.accepted') {
      pendingCmd.accepted = ev;
      if (pendingCmd.onAccepted !== undefined) {
        try {
          pendingCmd.onAccepted(ev);
        } catch (err) {
          log().error({ err, cmdId }, 'Error in ICOSIA command.accepted callback');
        }
      }
      if (pendingCmd.waitFor === 'accepted' && !pendingCmd.deferred.settled) {
        this.pending.delete(cmdId);
        pendingCmd.deferred.resolve({ id: cmdId, accepted: ev });
      }
    } else if (kind === 'command.rejected') {
      this.pending.delete(cmdId);
      if (!pendingCmd.deferred.settled) {
        pendingCmd.deferred.reject(
          new IcosiaCommandError({
            commandId: cmdId,
            code: typeof ev.code === 'string' ? ev.code : 'rejected',
            message: typeof ev.message === 'string' ? ev.message : 'Command rejected',
          }),
        );
      }
    } else if (kind === 'command.on_air') {
      pendingCmd.onAir = ev;
      if (pendingCmd.onOnAir !== undefined) {
        try {
          pendingCmd.onOnAir(ev);
        } catch (err) {
          log().error({ err, cmdId }, 'Error in ICOSIA command.on_air callback');
        }
      }
      if (pendingCmd.waitFor === 'on_air' && !pendingCmd.deferred.settled) {
        this.pending.delete(cmdId);
        pendingCmd.deferred.resolve({
          id: cmdId,
          accepted: pendingCmd.accepted ?? { event: 'command.accepted', id: cmdId },
          onAir: ev,
        });
      }
    } else if (kind === 'command.done') {
      this.pending.delete(cmdId);
      if (!pendingCmd.deferred.settled) {
        pendingCmd.deferred.resolve({
          id: cmdId,
          accepted: pendingCmd.accepted ?? { event: 'command.accepted', id: cmdId },
          onAir: pendingCmd.onAir,
          done: ev,
        });
      }
    }
  }
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const deferred: Deferred<T> = {
    promise: undefined as unknown as Promise<T>,
    resolve: (value: T) => {
      if (deferred.settled) return;
      deferred.settled = true;
      resolve(value);
    },
    reject: (reason: unknown) => {
      if (deferred.settled) return;
      deferred.settled = true;
      reject(reason);
    },
    settled: false,
  };
  deferred.promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return deferred;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.send(JSON.stringify(payload), (err) => {
      if (err) reject(new IcosiaError(redactSensitiveText(err.message)));
      else resolve();
    });
  });
}

function sendBinary(ws: WebSocket, data: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.send(data, { binary: true }, (err) => {
      if (err) reject(new IcosiaError(redactSensitiveText(err.message)));
      else resolve();
    });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new IcosiaError(message, { retryable: true })), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortHex(): string {
  return randomBytes(4).toString('hex');
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
