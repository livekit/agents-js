// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type { AudioFrame } from '@livekit/rtc-node';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ReadableStream } from 'node:stream/web';
import {
  STT as InferenceSTT,
  TTS as InferenceTTS,
  type LLMModels,
  type RealtimeModels,
  type STTModelString,
  type TTSModelString,
  llmFromModelString,
} from '../inference/index.js';
import { type Instructions, ReadonlyChatContext } from '../llm/chat_context.js';
import { DuplexModel, type DuplexSession } from '../llm/duplex.js';
import { DuplexRealtimeAdapter, DuplexRealtimeSession } from '../llm/duplex_adapter.js';
import type { ChatMessage, FunctionCall } from '../llm/index.js';
import {
  type ChatChunk,
  ChatContext,
  LLM,
  RealtimeModel,
  type ToolChoice,
  ToolContext,
  type ToolContextLike,
  ToolError,
  toToolContext,
} from '../llm/index.js';
import { log } from '../log.js';
import type { STT, SpeechEvent } from '../stt/index.js';
import { StreamAdapter as STTStreamAdapter } from '../stt/index.js';
import { SentenceTokenizer as BlingfireSentenceTokenizer } from '../tokenize/blingfire.js';
import type { TTS } from '../tts/index.js';
import { SynthesizeStream, StreamAdapter as TTSStreamAdapter } from '../tts/index.js';
import { type FlushSentinel, USERDATA_TIMED_TRANSCRIPT } from '../types.js';
import { Event, Future, Task, toStream } from '../utils.js';
import type { VAD } from '../vad.js';
import { type AgentActivity, agentActivityStorage } from './agent_activity.js';
import type { AgentSession, ExpressiveOptions, TurnDetectionMode } from './agent_session.js';
import {
  type AgentCreateOptions,
  type AgentTaskCreateOptions,
  createAgentTaskV2,
  createAgentV2,
} from './agent_v2.js';
import type { UserTurnExceededEvent } from './events.js';
import { type TimedString, sttStreamRegistration } from './io.js';
import type { SpeechHandle } from './speech_handle.js';
import type { ToolHandlingOptions } from './tool_executor.js';
import type { TurnHandlingOptions } from './turn_config/turn_handling.js';
import { migrateTurnHandling } from './turn_config/utils.js';

export type {
  AgentContext,
  AgentCreateOptions,
  AgentHookNodeResult,
  AgentHooks,
  AgentTaskContext,
  AgentTaskCreateOptions,
} from './agent_v2.js';

// speechHandle identifies which SpeechHandle owns the current tool call, enabling
// SpeechHandle.waitForPlayout() to distinguish self-wait (deadlock) from waiting
// on a different handle scheduled inside the tool.
export const functionCallStorage = new AsyncLocalStorage<{
  functionCall?: FunctionCall;
  speechHandle?: SpeechHandle;
}>();
export const speechHandleStorage = new AsyncLocalStorage<SpeechHandle>();
const activityTaskInfoStorage = new WeakMap<Task<any>, _ActivityTaskInfo>();

type _ActivityTaskInfo = {
  functionCall: FunctionCall | null;
  speechHandle: SpeechHandle | null;
  inlineTask: boolean;
};

/** @internal */
export function _setActivityTaskInfo<T>(
  task: Task<T>,
  options: {
    functionCall?: FunctionCall | null;
    speechHandle?: SpeechHandle | null;
    inlineTask?: boolean;
  },
): void {
  const info = activityTaskInfoStorage.get(task) ?? {
    functionCall: null,
    speechHandle: null,
    inlineTask: false,
  };

  if (Object.hasOwn(options, 'functionCall')) {
    info.functionCall = options.functionCall ?? null;
  }
  if (Object.hasOwn(options, 'speechHandle')) {
    info.speechHandle = options.speechHandle ?? null;
  }
  if (Object.hasOwn(options, 'inlineTask')) {
    info.inlineTask = options.inlineTask ?? false;
  }

  activityTaskInfoStorage.set(task, info);
}

/** @internal */
export function _getActivityTaskInfo<T>(task: Task<T>): _ActivityTaskInfo | undefined {
  return activityTaskInfoStorage.get(task);
}
export { STOP_RESPONSE_SYMBOL, StopResponse, isStopResponse } from './stop_response.js';

export interface ModelSettings {
  /** The tool choice to use when calling the LLM. */
  toolChoice?: ToolChoice;
}

/**
 * Fields to change on an {@link Agent}, passed to {@link Agent.updateOptions}.
 *
 * Only the fields you pass are changed. Omitting a field and passing it as `undefined` mean
 * the same thing — leave the agent's current value alone — matching `is_given()` /
 * `NOT_GIVEN` in the Python framework. Pass `null` to disable a model on this agent, which
 * also overrides any session-level model.
 */
export interface AgentUpdateOptions {
  /** New STT model. Pass `null` to disable the agent STT and override any session STT. */
  stt?: STT | STTModelString | null;
  /** New VAD model. Pass `null` to disable the agent VAD and override any session VAD. */
  vad?: VAD | null;
  /**
   * New LLM model. Pass `null` to disable the agent LLM and override any session LLM.
   *
   * A {@link RealtimeModel} or {@link DuplexModel} can only be set while the agent is stopped.
   * Swapping to or from one while running throws because it replaces the whole pipeline.
   * Use `AgentSession.updateAgent()` for that.
   */
  llm?: LLM | RealtimeModel | DuplexModel | LLMModels | RealtimeModels | null;
  /** New TTS model. Pass `null` to disable the agent TTS and override any session TTS. */
  tts?: TTS | TTSModelString | null;
  /** Expressive TTS delivery. Pass `false` to override and disable the session setting. */
  expressive?: boolean | ExpressiveOptions;
}

export interface AgentOptions<UserData> {
  id?: string;
  instructions: string | Instructions;
  chatCtx?: ChatContext;
  tools?: ToolContextLike<UserData>;
  stt?: STT | STTModelString | null;
  vad?: VAD | null;
  llm?: LLM | RealtimeModel | DuplexModel | LLMModels | RealtimeModels | null;
  tts?: TTS | TTSModelString | null;
  /** Expressive TTS delivery. When set, overrides the session value for this agent. */
  expressive?: boolean | ExpressiveOptions;
  turnHandling?: TurnHandlingOptions;
  toolHandling?: ToolHandlingOptions;
  minConsecutiveSpeechDelay?: number;
  useTtsAlignedTranscript?: boolean;
  /** @deprecated use turnHandling.turnDetection instead */
  turnDetection?: TurnDetectionMode;
  /** @deprecated use turnHandling.interruption.enabled instead */
  allowInterruptions?: boolean;
}

export class Agent<UserData = any> {
  private _id: string;
  /** @internal */
  _stt?: STT | null;
  /** @internal */
  _vad?: VAD | null;
  /** @internal */
  _llm?: LLM | RealtimeModel | null;
  /** @internal */
  _tts?: TTS | null;
  /** @internal */
  _expressive?: boolean | ExpressiveOptions;
  private _turnHandling?: Partial<TurnHandlingOptions>;

  private _minConsecutiveSpeechDelay?: number;
  private _useTtsAlignedTranscript?: boolean;

  /** @internal */
  _agentActivity?: AgentActivity;

  /** @internal */
  _chatCtx: ChatContext;

  /** @internal */
  _instructions: string | Instructions;

  /** @internal */
  _toolCtx: ToolContext<UserData>;

  /** @internal */
  _asyncToolOptions?: ToolHandlingOptions['asyncOptions'];

  static create<UserData = unknown>(options: AgentCreateOptions<UserData>): Agent<UserData> {
    return createAgentV2(Agent, options);
  }

  constructor({
    id,
    instructions,
    chatCtx,
    tools,
    turnDetection,
    stt,
    vad,
    llm,
    tts,
    expressive,
    allowInterruptions,
    turnHandling,
    toolHandling,
    minConsecutiveSpeechDelay,
    useTtsAlignedTranscript,
  }: AgentOptions<UserData>) {
    if (id) {
      this._id = id;
    } else {
      const className = this.constructor.name;
      if (className === 'Agent') {
        this._id = 'default_agent';
      } else {
        this._id = className
          .replace(/([A-Z])/g, '_$1')
          .toLowerCase()
          .replace(/^_/, '');
      }
    }

    this._instructions = instructions;
    this._toolCtx = toToolContext(tools) ?? ToolContext.empty<UserData>();
    this._chatCtx = chatCtx
      ? chatCtx.copy({
          toolCtx: this._toolCtx,
        })
      : ChatContext.empty();

    const resolvedTurnHandling = migrateTurnHandling({
      turnDetection,
      allowInterruptions,
      turnHandling,
    });
    this._turnHandling =
      Object.keys(resolvedTurnHandling).length > 0 ? resolvedTurnHandling : undefined;
    this._asyncToolOptions = toolHandling?.asyncOptions;

    this._vad = vad;

    if (typeof stt === 'string') {
      this._stt = InferenceSTT.fromModelString(stt);
    } else {
      this._stt = stt;
    }

    const resolvedLLM = typeof llm === 'string' ? llmFromModelString(llm) : llm;
    if (resolvedLLM instanceof DuplexModel) {
      this._llm = new DuplexRealtimeAdapter(resolvedLLM);
    } else {
      this._llm = resolvedLLM;
    }

    if (typeof tts === 'string') {
      this._tts = InferenceTTS.fromModelString(tts);
    } else {
      this._tts = tts;
    }

    this._minConsecutiveSpeechDelay = minConsecutiveSpeechDelay;
    this._useTtsAlignedTranscript = useTtsAlignedTranscript;
    this._expressive = expressive;

    this._agentActivity = undefined;
  }

  get vad(): VAD | undefined {
    return this._vad ?? undefined;
  }

  get stt(): STT | undefined {
    return this._stt ?? undefined;
  }

  get llm(): LLM | RealtimeModel | undefined {
    return this._llm ?? undefined;
  }

  /** The running duplex provider session, for provider-specific APIs. */
  get duplexSession(): DuplexSession {
    const session = this.getActivityOrThrow().realtimeLLMSession;
    if (!(session instanceof DuplexRealtimeSession)) {
      throw new Error('no duplex session, this agent is not running a DuplexModel');
    }
    return session.duplexSession;
  }

  get tts(): TTS | undefined {
    return this._tts ?? undefined;
  }

  /** Expressive TTS delivery for this agent, or `undefined` to use the session value. */
  get expressive(): boolean | ExpressiveOptions | undefined {
    return this._expressive;
  }

  get useTtsAlignedTranscript(): boolean | undefined {
    return this._useTtsAlignedTranscript;
  }

  get chatCtx(): ReadonlyChatContext {
    return new ReadonlyChatContext(this._chatCtx.items);
  }

  get id(): string {
    return this._id;
  }

  get instructions(): string | Instructions {
    return this._instructions;
  }

  get toolCtx(): ToolContext<UserData> {
    return this._toolCtx.copy();
  }

  get session(): AgentSession<UserData> {
    return this.getActivityOrThrow().agentSession as AgentSession<UserData>;
  }

  get turnHandling(): Partial<TurnHandlingOptions> | undefined {
    return this._turnHandling;
  }

  /** @internal The agent's own interruption setting; `undefined` uses the session's. */
  get _interruptionEnabled(): boolean | undefined {
    return this._turnHandling?.interruption?.enabled;
  }

  /** @internal Set or clear (`undefined`) the agent's own interruption setting. */
  _setInterruptionEnabled(enabled: boolean | undefined): void {
    const { enabled: _previous, ...interruption } = this._turnHandling?.interruption ?? {};
    const { interruption: _interruption, ...turnHandling } = this._turnHandling ?? {};
    if (enabled !== undefined) {
      Object.assign(interruption, { enabled });
    }
    const next: Partial<TurnHandlingOptions> =
      Object.keys(interruption).length > 0 ? { ...turnHandling, interruption } : turnHandling;
    this._turnHandling = Object.keys(next).length > 0 ? next : undefined;
  }

  get minConsecutiveSpeechDelay(): number | undefined {
    return this._minConsecutiveSpeechDelay;
  }

  async onEnter(): Promise<void> {}

  async onExit(): Promise<void> {}

  async transcriptionNode(
    text: ReadableStream<string | TimedString> | AsyncIterable<string | TimedString>,
    modelSettings: ModelSettings,
  ): Promise<ReadableStream<string | TimedString> | null> {
    return Agent.default.transcriptionNode(this, text, modelSettings);
  }

  /**
   * Called when the user's turn ends. Preemptive inference may already have started.
   *
   * In a pipeline session, throw {@link StopResponse} to discard the turn and cancel its
   * pending reply. The session skips the automatic reply and omits the user message from
   * conversation history. It can still emit `AgentSessionEventTypes.UserInputTranscribed`.
   */
  async onUserTurnCompleted(_chatCtx: ChatContext, _newMessage: ChatMessage): Promise<void> {}

  async onUserTurnExceeded(ev: UserTurnExceededEvent): Promise<void> {
    await this.session.generateReply({
      userInput: ev.transcript,
      instructions:
        'The user has been speaking too long without giving a chance to reply. ' +
        'Politely cut in with a short reply or notice. Keep it short since the user cannot interrupt it.',
      allowInterruptions: false,
      toolChoice: 'none',
      inputModality: 'audio',
    });
  }

  /**
   * Transcribes audio frames into speech events. Override it for custom pre-processing or STT
   * strategies.
   *
   * For an STT with `capabilities.manualFlush`, the framework flushes the stream created by
   * `Agent.default.sttNode` at turn boundaries, in order with the audio. If your override wraps
   * the audio before passing it to `Agent.default.sttNode`, the wrapper can read ahead, so that
   * flush can reach the STT before audio the wrapper still holds. If your override creates its
   * own STT stream, the framework can't flush it. In either case, set
   * `stt.capabilities.manualFlush = false` and call `flush()` on the stream yourself.
   */
  async sttNode(
    audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>,
    modelSettings: ModelSettings,
  ): Promise<ReadableStream<SpeechEvent | string> | null> {
    return Agent.default.sttNode(this, audio, modelSettings);
  }

  /**
   * Whether this agent runs the default `sttNode`. The STT pipeline (and its provider
   * connection) is handed over across an agent transition only between agents that do, since a
   * custom node may keep referencing the old activity after it is torn down.
   *
   * @internal
   */
  _usesDefaultSttNode(): boolean {
    return Object.getPrototypeOf(this).sttNode === Agent.prototype.sttNode;
  }

  async llmNode(
    chatCtx: ChatContext,
    toolCtx: ToolContext,
    modelSettings: ModelSettings,
  ): Promise<ReadableStream<ChatChunk | string | FlushSentinel> | null> {
    return Agent.default.llmNode(this, chatCtx, toolCtx, modelSettings);
  }

  async ttsNode(
    text: ReadableStream<string> | AsyncIterable<string>,
    modelSettings: ModelSettings,
  ): Promise<ReadableStream<AudioFrame> | null> {
    return Agent.default.ttsNode(this, text, modelSettings);
  }

  async realtimeAudioOutputNode(
    audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>,
    modelSettings: ModelSettings,
  ): Promise<ReadableStream<AudioFrame> | null> {
    return Agent.default.realtimeAudioOutputNode(this, audio, modelSettings);
  }

  // realtime_audio_output_node

  getActivityOrThrow(): AgentActivity {
    if (!this._agentActivity) {
      throw new Error('Agent activity not found');
    }
    return this._agentActivity;
  }

  async updateChatCtx(chatCtx: ChatContext): Promise<void> {
    if (!this._agentActivity) {
      this._chatCtx = chatCtx.copy({ toolCtx: this.toolCtx });
      return;
    }

    await this._agentActivity.updateChatCtx(chatCtx);
  }

  async updateInstructions(instructions: string | Instructions): Promise<void> {
    if (!this._agentActivity) {
      this._instructions = instructions;
      return;
    }

    await this._agentActivity.updateInstructions(instructions);
  }

  async updateOptions(options: AgentUpdateOptions = {}): Promise<void> {
    const resolved: AgentUpdateOptions = { ...options };
    if (typeof resolved.stt === 'string') {
      resolved.stt = InferenceSTT.fromModelString(resolved.stt);
    }
    if (typeof resolved.llm === 'string') {
      resolved.llm = llmFromModelString(resolved.llm);
    }
    if (resolved.llm instanceof DuplexModel) {
      resolved.llm = new DuplexRealtimeAdapter(resolved.llm);
    }
    if (typeof resolved.tts === 'string') {
      resolved.tts = InferenceTTS.fromModelString(resolved.tts);
    }

    if (!this._agentActivity) {
      if (resolved.stt !== undefined) this._stt = resolved.stt as STT | null;
      if (resolved.vad !== undefined) this._vad = resolved.vad as VAD | null;
      if (resolved.llm !== undefined) {
        this._llm = resolved.llm as LLM | RealtimeModel | null;
      }
      if (resolved.tts !== undefined) this._tts = resolved.tts as TTS | null;
      if (resolved.expressive !== undefined) this._expressive = resolved.expressive;
      return;
    }

    await this._agentActivity.updateModels(resolved);
    if (resolved.expressive !== undefined) this._expressive = resolved.expressive;
  }

  // TODO(parity): Add when AgentConfigUpdate is ported to ChatContext.
  async updateTools(tools: ToolContextLike<UserData>): Promise<void> {
    if (!this._agentActivity) {
      this._toolCtx = toToolContext(tools);
      this._chatCtx = this._chatCtx.copy({ toolCtx: this._toolCtx });
      return;
    }

    await this._agentActivity.updateTools(tools);
  }

  static default = {
    async sttNode(
      agent: Agent,
      audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>,
      _modelSettings: ModelSettings,
    ): Promise<ReadableStream<SpeechEvent | string> | null> {
      const input = audio instanceof ReadableStream ? audio : toStream(audio);
      const activity = agent.getActivityOrThrow();
      if (!activity.stt) {
        throw new Error('sttNode called but no STT node is available');
      }

      let wrappedStt = activity.stt;
      let temporaryAdapter: STTStreamAdapter | undefined;

      if (!wrappedStt.capabilities.streaming) {
        const vad = agent.vad || activity.vad;
        if (!vad) {
          throw new Error(
            'STT does not support streaming, add a VAD to the AgentTask/VoiceAgent to enable streaming',
          );
        }
        temporaryAdapter = new STTStreamAdapter(wrappedStt, vad);
        wrappedStt = temporaryAdapter;
      }

      const connOptions = activity.agentSession.connOptions.sttConnOptions;
      const registration = sttStreamRegistration.getStore();
      let stream!: ReturnType<STT['stream']>;
      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        try {
          if (stream) registration?.unregister(stream);
          stream?.detachInputStream();
          stream?.close();
        } finally {
          await temporaryAdapter?.close();
        }
      };
      try {
        stream = wrappedStt.stream({ connOptions });
        registration?.register(stream, wrappedStt, input);

        // Set startTimeOffset to provide linear timestamps across reconnections
        const audioInputStartedAt =
          activity.inputStartedAt ?? // Use input started at proxied from AudioRecognition if available
          activity.agentSession._recorderIO?.recordingStartedAt ?? // Fallback to recording start time if available
          activity.agentSession._startedAt ?? // Fallback to session start time
          Date.now(); // Fallback to current time

        stream.startTimeOffset = (Date.now() - audioInputStartedAt) / 1000;

        stream.updateInputStream(input);
      } catch (error) {
        await cleanup();
        throw error;
      }

      return new ReadableStream({
        async start(controller) {
          try {
            for await (const event of stream) {
              controller.enqueue(event);
            }
            // the retry loop swallows its own failure; surface it so the STT pipeline can
            // tell an exhausted stream from a closed audio input
            if (stream.terminalError) throw stream.terminalError;
          } finally {
            // Always clean up the STT stream, whether it ends naturally or is cancelled
            await cleanup();
          }
          controller.close();
        },
        cancel() {
          return cleanup();
        },
      });
    },

    async llmNode(
      agent: Agent,
      chatCtx: ChatContext,
      toolCtx: ToolContext,
      modelSettings: ModelSettings,
    ): Promise<ReadableStream<ChatChunk | string> | null> {
      const activity = agent.getActivityOrThrow();
      if (!activity.llm) {
        throw new Error('llmNode called but no LLM node is available');
      }

      if (!(activity.llm instanceof LLM)) {
        throw new Error(
          'llmNode should only be used with LLM (non-multimodal/realtime APIs) nodes',
        );
      }

      const { toolChoice } = modelSettings;
      const connOptions = activity.agentSession.connOptions.llmConnOptions;

      // parallelToolCalls is not passed here - it will use the value from LLM's modelOptions
      // This allows users to configure it via: new inference.LLM({ modelOptions: { parallel_tool_calls: false } })
      const stream = activity.llm.chat({
        chatCtx,
        toolCtx,
        toolChoice,
        connOptions,
      });

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        stream.close();
      };

      return new ReadableStream({
        async start(controller) {
          try {
            for await (const chunk of stream) {
              controller.enqueue(chunk);
            }
            controller.close();
          } finally {
            cleanup();
          }
        },
        cancel() {
          cleanup();
        },
      });
    },

    async ttsNode(
      agent: Agent,
      text: ReadableStream<string> | AsyncIterable<string>,
      _modelSettings: ModelSettings,
    ): Promise<ReadableStream<AudioFrame> | null> {
      const input = text instanceof ReadableStream ? text : toStream(text);
      const activity = agent.getActivityOrThrow();
      if (!activity.tts) {
        throw new Error('ttsNode called but no TTS node is available');
      }

      const expressiveActive = activity._resolveExpressiveOptions() !== undefined;
      let wrappedTts = activity.tts;

      if (!activity.tts.capabilities.streaming) {
        wrappedTts = new TTSStreamAdapter(
          wrappedTts,
          new BlingfireSentenceTokenizer({
            retainFormat: true,
            // markup only exists in the stream when expressive is active
            xmlAware: expressiveActive,
          }),
        );
      }

      // Mark whether expressive is active for this synthesis, synchronously just before
      // stream() snapshots it. Doing it here (the single synthesis choke point for both
      // generateReply and say()) scopes it to this turn rather than leaving stale state on
      // the instance. The provider's chunk defaults then drive the TTS's input tokenizer.
      activity.tts._setExpressive(expressiveActive);

      const connOptions = activity.agentSession.connOptions.ttsConnOptions;
      let stream!: SynthesizeStream;
      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        try {
          stream?.close();
        } finally {
          try {
            if (wrappedTts !== activity.tts) {
              await wrappedTts.close();
            }
          } finally {
            await input.cancel('tts node cleanup').catch(() => {});
          }
        }
      };
      try {
        stream = wrappedTts.stream({ connOptions });
        stream.updateInputStream(input);
      } catch (error) {
        await cleanup();
        throw error;
      }

      return new ReadableStream({
        async start(controller) {
          try {
            for await (const chunk of stream) {
              if (chunk === SynthesizeStream.END_OF_STREAM) {
                break;
              }
              // Attach timed transcripts to frame.userdata
              if (chunk.timedTranscripts && chunk.timedTranscripts.length > 0) {
                chunk.frame.userdata[USERDATA_TIMED_TRANSCRIPT] = chunk.timedTranscripts;
              }
              controller.enqueue(chunk.frame);
            }
            if (stream.error) throw stream.error;
          } finally {
            await cleanup();
          }
          controller.close();
        },
        cancel() {
          return cleanup();
        },
      });
    },

    async transcriptionNode(
      agent: Agent,
      text: ReadableStream<string | TimedString> | AsyncIterable<string | TimedString>,
      _modelSettings: ModelSettings,
    ): Promise<ReadableStream<string | TimedString> | null> {
      return text instanceof ReadableStream ? text : toStream(text);
    },

    async realtimeAudioOutputNode(
      _agent: Agent,
      audio: ReadableStream<AudioFrame> | AsyncIterable<AudioFrame>,
      _modelSettings: ModelSettings,
    ): Promise<ReadableStream<AudioFrame> | null> {
      return audio instanceof ReadableStream ? audio : toStream(audio);
    },
  };
}

export interface AgentTaskOptions<UserData = any> extends AgentOptions<UserData> {
  preserveFunctionCallHistory?: boolean;
}

export class AgentTask<ResultT = unknown, UserData = any> extends Agent<UserData> {
  private started = false;
  private future = new Future<ResultT>();
  private readonly inactive = new Event();
  private _preserveFunctionCallHistory: boolean;

  /** @internal */
  _oldAgent?: Agent;

  // set while awaited: complete() watches it on the active run, run() resolves it once the
  // parent's task is watched again
  private resumeGuard?: { future: Future<void>; task: Task<void>; session: AgentSession };

  #logger = log();

  static create<ResultT = unknown, UserData = unknown>(
    options: AgentTaskCreateOptions<ResultT, UserData>,
  ): AgentTask<ResultT, UserData> {
    return createAgentTaskV2<ResultT, UserData>(AgentTask, options);
  }

  constructor(options: AgentTaskOptions<UserData>) {
    const { preserveFunctionCallHistory = false, ...rest } = options;
    super(rest);
    this._preserveFunctionCallHistory = preserveFunctionCallHistory;
    this.inactive.set();
  }

  get done(): boolean {
    return this.future.done;
  }

  /** @internal */
  async _waitForInactive(): Promise<void> {
    await this.inactive.wait();
  }

  complete(result: ResultT | Error): void {
    if (this.future.done) {
      throw new Error(`${this.constructor.name} is already done`);
    }

    if (result instanceof Error) {
      this.future.reject(result);
    } else {
      this.future.resolve(result);
    }

    // the run checks its handles as soon as the completing task returns; the awaiter that
    // re-watches the parent only resumes a tick later
    if (this.resumeGuard) {
      const runState = this.resumeGuard.session._globalRunState;
      if (runState && !runState.done()) {
        runState._watchHandle(this.resumeGuard.task);
      }
    }

    const speechHandle = speechHandleStorage.getStore();
    if (speechHandle) {
      speechHandle._maybeRunFinalOutput = result;
    }
  }

  async run(): Promise<ResultT> {
    if (this.started) {
      throw new Error(
        `Task ${this.constructor.name} has already started and cannot be awaited multiple times`,
      );
    }
    this.started = true;

    const currentTask = Task.current();
    if (!currentTask) {
      throw new Error(`${this.constructor.name} must be executed inside a Task context`);
    }

    const taskInfo = _getActivityTaskInfo(currentTask);
    if (!taskInfo || !taskInfo.inlineTask) {
      throw new Error(
        `${this.constructor.name} should only be awaited inside function tools or the onEnter/onExit methods of an Agent`,
      );
    }

    const speechHandle = speechHandleStorage.getStore();
    const oldActivity = agentActivityStorage.getStore();
    if (!oldActivity) {
      throw new Error(`${this.constructor.name} must be executed inside an AgentActivity context`);
    }

    // A non-blocking tool (one that called ctx.update) detaches from its speech
    // task, so that task completes before a later ctx.foreground/AgentTask does.
    // Binding the guard below to the already-finished task would fire it
    // immediately and tear the AgentTask down; the tool's still-running promise
    // and the foreground hold keep it alive instead.
    const ownerIsNonBlocking =
      taskInfo.functionCall?.extra.__livekit_agents_tool_non_blocking === true;
    const oldAgent = oldActivity.agent;
    this._oldAgent = oldAgent;
    const session = oldActivity.agentSession;

    const blockedTasks: Task<any>[] = [currentTask];
    const onEnterTask = oldActivity._onEnterTask;

    if (onEnterTask && !onEnterTask.done && onEnterTask !== currentTask) {
      blockedTasks.push(onEnterTask);
    }

    // armed before onEnter can run: a task completing from its own onEnter does so while
    // this awaiter is still parked on it
    const resumeGuard = new Future<void>();
    this.resumeGuard = {
      future: resumeGuard,
      task: Task.from(
        async () => {
          await resumeGuard.await;
        },
        undefined,
        'AgentTask_resumeGuard',
      ),
      session,
    };

    this.inactive.clear();
    try {
      return await oldActivity._withInlineTaskSlot({
        speechHandle,
        blockedTasks,
        fn: async () => {
          if (!ownerIsNonBlocking) {
            currentTask.addDoneCallback(() => {
              if (this.future.done) return;

              // If the Task finished before the AgentTask was completed, complete it with an error.
              this.#logger.error(
                { agentTask: this.constructor.name },
                'task finished before the agent task completed',
              );
              this.complete(
                new Error(`The Task finished before ${this.constructor.name} was completed.`),
              );
            });
          }

          if (
            taskInfo.functionCall &&
            oldActivity.llm instanceof RealtimeModel &&
            !oldActivity.llm.capabilities.manualFunctionCalls
          ) {
            this.#logger.error(
              { hint: 'avoid using AgentTask inside a tool with this model' },
              'realtime model cannot resume tool calls from chat context',
            );
          }

          await session._updateActivity(this, {
            previousActivity: 'pause',
            newActivity: 'start',
            blockedTasks,
            waitOnEnter: false,
          });

          if (!this._agentActivity && !this.done) {
            this.complete(
              new ToolError(`activity did not start for ${this.id}, likely due to session closing`),
            );
          }

          let runState = session._globalRunState;
          let pendingOnEnterTask: Task<void> | undefined;
          const taskOnEnter = this._agentActivity?._onEnterTask;
          if (taskOnEnter) {
            if (runState && !runState.done()) {
              // Keep the run alive until onEnter has registered any speech it creates.
              runState._watchHandle(taskOnEnter);
              pendingOnEnterTask = taskOnEnter;
            } else {
              await taskOnEnter.result;
            }
          }

          const suspendedHandles: Array<SpeechHandle | Task<any>> = [];
          if (runState && !runState.done()) {
            const suspendHandle = (handle: SpeechHandle | Task<any>) => {
              if (runState!._unwatchHandle(handle)) {
                suspendedHandles.push(handle);
              }
            };

            if (speechHandle) suspendHandle(speechHandle);
            for (const blockedTask of blockedTasks) {
              suspendHandle(blockedTask);
            }
            if (suspendedHandles.length > 0) {
              runState._markDoneIfNeeded();
            }
          }

          try {
            return await this.future.await;
          } finally {
            // The active RunResult may have changed while the task waited for user input.
            runState = session._globalRunState;
            if (runState && !runState.done()) {
              for (const handle of [...suspendedHandles, currentTask as Task<void>]) {
                runState._watchHandle(handle);
              }
            }
            if (!resumeGuard.done) resumeGuard.resolve();

            if (pendingOnEnterTask) {
              try {
                await pendingOnEnterTask.result;
              } catch (error) {
                this.#logger.error(
                  { error, agentName: this.constructor.name },
                  'agent onEnter task failed',
                );
              }
            }

            if (session._closing && this._agentActivity === undefined) {
              // The activity never started because close owns the previous activity.
            } else if (session.currentAgent !== this) {
              this.#logger.warn(
                { agentName: this.constructor.name },
                'agent task completed after the active agent changed; skipping handoff',
              );
              // Shutdown closes the parent after this task returns. Closing it here
              // would wait for the tool that is currently awaiting this task.
              if (!session._closing) await oldActivity.close();
            } else {
              const mergedChatCtx = oldAgent._chatCtx.merge(this._chatCtx, {
                excludeFunctionCall: !this._preserveFunctionCallHistory,
                excludeInstructions: true,
              });
              oldAgent._chatCtx.items = mergedChatCtx.items;

              await session._updateActivity(oldAgent, {
                previousActivity: 'close',
                newActivity: 'resume',
                waitOnEnter: false,
              });
            }
          }
        },
      });
    } finally {
      if (!resumeGuard.done) resumeGuard.resolve();
      this.inactive.set();
    }
  }
}
