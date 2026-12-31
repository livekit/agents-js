// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS, llm, log } from '@livekit/agents';
import { realtime } from '@livekit/agents-plugin-openai';

/** @public */
export const DEFAULT_BASE_URL = 'wss://api.studio.poly.ai/v1/realtime';
/** @public */
export const DEFAULT_MODEL = 'dialog-rsn-1';

/** @public */
export type ToolSpeech = 'none' | 'required';

/** One topic Dialog-RSN-1 can answer from and cite. @public */
export interface KnowledgeTopic {
  /** The topic name. `response.done` cites topics by this name. */
  name: string;
  /** What the model should know about the topic. */
  content: string;
  /** Optional instructions for what to do when the topic comes up. */
  actions?: string;
}

/** Options for PolyAI's Dialog-RSN-1 realtime model. @public */
export interface RealtimeModelOptions {
  model?: string;
  /** A Cartesia voice ID. Omit to use the deployment's default voice. */
  voice?: string;
  /** Use audio for provider speech or text with a separate TTS plugin. */
  modalities?: realtime.Modality[];
  apiKey?: string;
  baseURL?: string;
  turnDetection?: realtime.TurnDetectionType | null;
  knowledge?: KnowledgeTopic[];
  /** ISO 639 language tag such as `es` or `pt-BR`. */
  responseLanguage?: string;
  /** Message spoken word for word as soon as the session is configured. */
  firstMessage?: string;
  /** Per tool, keep speech silent or require a spoken line. */
  toolSpeech?: Record<string, ToolSpeech>;
  /** Per tool, one string argument that the model says while the tool runs. */
  spokenArguments?: Record<string, string>;
  /** Milliseconds before recycling the connection. `null` disables recycling. */
  maxSessionDuration?: number | null;
  connOptions?: APIConnectOptions;
}

type PolySession = {
  poly_knowledge?: KnowledgeTopic[];
  poly_response_language?: string;
  poly_first_assistant_message?: string;
};

type PolyTool = realtime.Tool & {
  poly_speech?: ToolSpeech;
  parameters?: {
    properties?: Record<string, Record<string, unknown>>;
  };
};

type SessionState = {
  firstMessageSent: boolean;
  toolsHidden: boolean;
};

const sessionStates = new WeakMap<RealtimeSession, SessionState>();

function state(session: RealtimeSession): SessionState {
  let value = sessionStates.get(session);
  if (!value) {
    value = { firstMessageSent: false, toolsHidden: false };
    sessionStates.set(session, value);
  }
  return value;
}

/** PolyAI Dialog-RSN-1, ready to pass to `AgentSession`. @public */
export class RealtimeModel extends realtime.RealtimeModel {
  private readonly sessions = new Set<WeakRef<RealtimeSession>>();
  /** @internal */
  readonly polySession: {
    poly_knowledge?: KnowledgeTopic[];
    poly_response_language?: string;
    poly_first_assistant_message?: string;
  };
  /** @internal */
  readonly toolSpeech: Record<string, ToolSpeech>;
  /** @internal */
  readonly spokenArguments: Record<string, string>;

  constructor(options: RealtimeModelOptions = {}) {
    const apiKey = (options.apiKey || process.env.POLY_API_KEY || '').trim();
    if (!apiKey) {
      throw new Error(
        'Dialog-RSN-1 needs an API key: pass apiKey or set POLY_API_KEY. Create one at https://studio.poly.ai (API Keys tab).',
      );
    }
    if (options.turnDetection?.interrupt_response === false) {
      throw new Error(
        "Dialog-RSN-1 doesn't support interruptResponse=false: the server rejects it and drops the rest of the session update.",
      );
    }

    const conflicting = Object.keys(options.toolSpeech ?? {})
      .filter((name) => options.spokenArguments?.[name] !== undefined)
      .sort();
    if (conflicting.length > 0) {
      throw new Error(
        `A tool takes toolSpeech or a spoken argument, not both: the server rejects poly_speech on a tool with a poly_spoken parameter (${conflicting.join(', ')}).`,
      );
    }

    super({
      model: options.model ?? DEFAULT_MODEL,
      voice: options.voice ?? '',
      modalities: options.modalities ?? ['audio'],
      apiKey,
      baseURL: options.baseURL ?? process.env.DIALOG_REALTIME_URL ?? DEFAULT_BASE_URL,
      ...(options.turnDetection === undefined ? {} : { turnDetection: options.turnDetection }),
      ...(options.maxSessionDuration === undefined
        ? {}
        : { maxSessionDuration: options.maxSessionDuration }),
      connOptions: options.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
    });

    this.capabilities.perResponseToolChoice = false;
    this.polySession = {
      ...(options.knowledge === undefined ? {} : { poly_knowledge: options.knowledge }),
      ...(options.responseLanguage === undefined
        ? {}
        : { poly_response_language: options.responseLanguage }),
      ...(options.firstMessage === undefined
        ? {}
        : { poly_first_assistant_message: options.firstMessage }),
    };
    this.toolSpeech = { ...options.toolSpeech };
    this.spokenArguments = { ...options.spokenArguments };
  }

  override get provider(): string {
    return 'PolyAI';
  }

  override label(): string {
    return 'polyai.RealtimeModel';
  }

  /** Update the model and its existing sessions. */
  updateOptions({ voice }: { voice?: string }): void {
    if (voice === undefined) return;
    this._options.voice = voice;
    for (const reference of this.sessions) {
      const session = reference.deref();
      if (session) session.updateOptions({ voice });
      else this.sessions.delete(reference);
    }
  }

  override session(options?: llm.RealtimeSessionOptions): RealtimeSession {
    const session = new RealtimeSession(this, options);
    this.sessions.add(new WeakRef(session));
    return session;
  }
}

/** A Dialog-RSN-1 session with PolyAI's OpenAI-protocol extensions. @public */
export class RealtimeSession extends realtime.RealtimeSession {
  constructor(realtimeModel: RealtimeModel, options?: llm.RealtimeSessionOptions) {
    super(realtimeModel, options);
    this.on('session_reconnected', () => {
      if (state(this).toolsHidden)
        this.sendEvent(this.createToolsUpdateEvent(new llm.ToolContext()));
    });
  }

  protected override createSessionUpdateEvent(): realtime.SessionUpdateEvent {
    const event = super.createSessionUpdateEvent();
    const session = event.session as realtime.SessionUpdateEvent['session'] & PolySession;
    if (!this.realtimeOptions.voice && session.audio?.output) {
      delete session.audio.output.voice;
    }
    if (session.tool_choice !== undefined && session.tool_choice !== 'auto') {
      delete session.tool_choice;
    }

    const extensions = { ...(this.realtimeModel as RealtimeModel).polySession };
    if (state(this).firstMessageSent) {
      delete extensions.poly_first_assistant_message;
    } else if (extensions.poly_first_assistant_message !== undefined) {
      state(this).firstMessageSent = true;
    }
    Object.assign(session, extensions);
    return event;
  }

  override updateOptions(options: { toolChoice?: llm.ToolChoice | null; voice?: string }): void {
    const { toolChoice, voice } = options;
    if (voice !== undefined) {
      const mutableOptions = this.realtimeOptions as { voice: string };
      mutableOptions.voice = voice;
      const event = this.createSessionUpdateEvent();
      this.sendEvent(event);
    }
    if ('toolChoice' in options) this.applyToolChoice(toolChoice ?? null);
  }

  private applyToolChoice(toolChoice: llm.ToolChoice | null): void {
    const currentState = state(this);
    if (toolChoice === 'none') {
      if (!currentState.toolsHidden) {
        currentState.toolsHidden = true;
        this.sendEvent(this.createToolsUpdateEvent(new llm.ToolContext()));
      }
      return;
    }
    if (toolChoice !== null && toolChoice !== 'auto') {
      log().warn({ toolChoice }, "Dialog-RSN-1 takes toolChoice 'auto' only; using 'auto'");
    }
    if (currentState.toolsHidden) {
      currentState.toolsHidden = false;
      this.sendEvent(this.createToolsUpdateEvent(this.tools));
    }
  }

  override sendEvent(event: realtime.ClientEvent): void {
    super.sendEvent(this.prepareEvent(event));
  }

  /** @internal */
  protected prepareEvent(event: realtime.ClientEvent): realtime.ClientEvent {
    if (
      state(this).toolsHidden &&
      event.type === 'session.update' &&
      event.session.tools &&
      event.session.tools.length > 0
    ) {
      event = { ...event, session: { ...event.session, tools: [] } };
    }
    return event;
  }

  protected override createToolsUpdateEvent(tools: llm.ToolContext): realtime.SessionUpdateEvent {
    const event = super.createToolsUpdateEvent(tools);
    const model = this.realtimeModel as RealtimeModel;
    for (const tool of (event.session.tools ?? []) as PolyTool[]) {
      const speech = model.toolSpeech[tool.name];
      if (speech) tool.poly_speech = speech;

      const argument = model.spokenArguments[tool.name];
      if (!argument) continue;
      const property = tool.parameters?.properties?.[argument];
      if (!property) {
        log().warn({ tool: tool.name, argument }, 'spoken argument not found on tool');
      } else {
        property.poly_spoken = true;
      }
    }
    return event;
  }

  override generateReply(
    instructions?: string,
    options: { signal?: AbortSignal; toolChoice?: llm.ToolChoice; tools?: llm.ToolContext } = {},
  ): Promise<llm.GenerationCreatedEvent> {
    if (options.toolChoice !== undefined || options.tools !== undefined) {
      log().warn("Dialog-RSN-1 doesn't take tools or toolChoice per reply; using the session's");
    }
    return super.generateReply(instructions, { signal: options.signal });
  }
}
