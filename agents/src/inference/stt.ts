// SPDX-FileCopyrightText: 2025 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { type AudioFrame } from '@livekit/rtc-node';
import { ThrowsPromise } from '@livekit/throws-transformer/throws';
import type { RawData, WebSocket } from 'ws';
import { APIConnectionError, APIStatusError } from '../_exceptions.js';
import { AudioByteStream } from '../audio.js';
import { type LanguageCode, areLanguagesEquivalent, normalizeLanguage } from '../language.js';
import { ChatMessage } from '../llm/index.js';
import { log } from '../log.js';
import { createStreamChannel } from '../stream/stream_channel.js';
import {
  STT as BaseSTT,
  SpeechStream as BaseSpeechStream,
  type SpeechData,
  type SpeechEvent,
  SpeechEventType,
} from '../stt/index.js';
import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS } from '../types.js';
import { type AudioBuffer, Task, cancelAndWait, shortuuid, waitUntilAborted } from '../utils.js';
import { type VAD, VADEventType, type VADStream } from '../vad.js';
import type { ConversationItemAddedEvent } from '../voice/events.js';
import { type TimedString, createTimedString } from '../voice/io.js';
import {
  type SttServerEvent,
  type SttTranscriptEvent,
  sttKnownServerEventSchema,
  sttServerEventSchema,
} from './api_protos.js';
import {
  type AnyString,
  buildMetadataHeaders,
  connectWs,
  createAccessToken,
  getDefaultInferenceUrl,
  resolveCredentials,
} from './utils.js';
import { VAD as InferenceVAD } from './vad.js';

type STTWriterControl =
  | { kind: 'update'; send: () => void }
  | { kind: 'handoff'; id: string }
  | { kind: 'finalize' };

export type DeepgramModels =
  | 'deepgram/nova-3'
  | 'deepgram/nova-3-medical'
  | 'deepgram/nova-2'
  | 'deepgram/nova-2-medical'
  | 'deepgram/nova-2-conversationalai'
  | 'deepgram/nova-2-phonecall';

export type DeepgramFluxModels =
  | 'deepgram/flux-general'
  | 'deepgram/flux-general-en'
  | 'deepgram/flux-general-multi';

export type CartesiaModels = 'cartesia/ink-whisper' | 'cartesia/ink-2';

export type AssemblyaiModels =
  | 'assemblyai/universal-streaming'
  | 'assemblyai/universal-streaming-multilingual'
  | 'assemblyai/u3-rt-pro'
  | 'assemblyai/universal-3-5-pro'
  | 'assemblyai/universal-3-6-pro'
  | 'assemblyai/assemblyai-stt-3-7-realtime-agent';

export type XaiSTTModels = 'xai/stt-1' | 'xai/stt-2';

export type SpeechmaticsModels =
  | 'speechmatics/enhanced'
  | 'speechmatics/standard'
  | 'speechmatics/linden-1';

export type InworldSTTModels = 'inworld/inworld-stt-1';

export type GoogleSTTModels =
  | 'google/gemini-transcribe-live-1'
  | 'google/gemini-3.5-transcribe-live';

export type MetaSTTModels = 'meta/muse-voice-transcribe-1.0';

export type MicrosoftSTTModels = 'microsoft/mai-transcribe-2-streaming';

export type FishAudioSTTModels = 'fishaudio/transcribe-stream-2';

export interface CartesiaOptions {
  /** Minimum volume threshold. Ink Whisper only. Default: not specified. */
  min_volume?: number;
  /** Maximum silence duration in seconds. Ink Whisper only. Default: not specified. */
  max_silence_duration_secs?: number;
  // Turn-detection tuning for turn-detecting models such as Ink 2. The gateway validates
  // these values against Cartesia's documented ranges.
  /** Turn-start threshold (0.5-0.9). Default: 0.8. */
  turn_start_threshold?: number;
  /** Eager turn-end threshold (0.3-0.6). Default: 0.4. */
  turn_eager_end_threshold?: number;
  /** Turn-end threshold (0.05-0.5). Default: 0.2. */
  turn_end_threshold?: number;
  /** Turn-end timeout in milliseconds (640-11200). Default: 5600. */
  turn_end_timeout_ms?: number;
  /** Key terms, up to 100 terms totaling 1200 characters. */
  keyterm?: string | string[];
}

export interface DeepgramOptions {
  /** Enable filler words. Default: true. */
  filler_words?: boolean;
  /** Enable interim results. Default: true. */
  interim_results?: boolean;
  /** Endpointing timeout in milliseconds. Default: 25. */
  endpointing?: number;
  /** Enable punctuation. Default: false. */
  punctuate?: boolean;
  /** Enable smart formatting. */
  smart_format?: boolean;
  /** Keywords with boost values. */
  keywords?: Array<[string, number]>;
  /** Key terms for recognition. */
  keyterm?: string | string[];
  /** Enable profanity filter. */
  profanity_filter?: boolean;
  /** Convert spoken numbers to numerals. */
  numerals?: boolean;
  /** Always true for LiveKit Inference; the passed value is ignored. */
  mip_opt_out?: boolean;
  /** Enable speaker diarization. Default: false. */
  diarize?: boolean;
  /**
   * Languages to bias recognition toward. Only applies in Nova-3 multi language mode: the session
   * must also set `language: 'multi'`. LiveKit Inference may ignore the hint while support for it is
   * rolling out.
   */
  language_hint?: string | string[];
}

export interface DeepgramFluxOptions {
  /** Eager end-of-turn threshold (0.3–0.9). Enables preflight transcripts for preemptive generation. Default: 0.5. */
  eager_eot_threshold?: number;
  /** End-of-turn threshold (0.5–0.9). */
  eot_threshold?: number;
  /** End-of-turn timeout in milliseconds. */
  eot_timeout_ms?: number;
  /** Key terms for recognition. */
  keyterm?: string | string[];
  /** Always true for LiveKit Inference; the passed value is ignored. */
  mip_opt_out?: boolean;
  /** Language hint. A list biases recognition toward several languages. */
  language_hint?: string | string[];
  /** Enable automatic language detection. */
  detect_language?: boolean;
}

export interface AssemblyAIOptions {
  /** Enable turn formatting. Default: false. */
  format_turns?: boolean;
  /** End of turn confidence threshold. Default: 0.01. */
  end_of_turn_confidence_threshold?: number;
  /** Minimum silence duration in milliseconds when confident about end of turn. Default: 0. */
  min_end_of_turn_silence_when_confident?: number;
  /** Current name for `min_end_of_turn_silence_when_confident`. */
  min_turn_silence?: number;
  /** Maximum turn silence in milliseconds. Default: not specified. */
  max_turn_silence?: number;
  /** Key terms prompt for recognition. Default: not specified. */
  keyterms_prompt?: string[];
  /**
   * Include `language_code` and `language_confidence` on final transcripts.
   * Default: true for multilingual and U3 Pro models, false for Universal-Streaming English.
   */
  language_detection?: boolean;
  /** Seconds of inactivity before AssemblyAI closes the session. Default: not specified. */
  inactivity_timeout?: number;
  /** Context describing the audio. Only supported with U3 Pro models; works alongside keyterms_prompt. */
  prompt?: string;
  /** Enable speaker diarization. Default: false. */
  speaker_labels?: boolean;
  /** Context to bias recognition. Only supported with U3 Pro models. Max 1750 chars. */
  agent_context?: string;
  /** Prior turns carried as context; 0 disables carryover. Only supported with U3 Pro models. */
  previous_context_n_turns?: number;
  /** Isolate the primary voice. Only supported with u3-rt-pro. */
  voice_focus?: 'near-field' | 'far-field';
  /** Background suppression strength. Only supported with u3-rt-pro. */
  voice_focus_threshold?: number;
  /** Accuracy/latency preset. `manual` requires U3.7 Realtime Agent. */
  mode?: 'min_latency' | 'balanced' | 'max_accuracy' | 'manual';
}

export interface XaiOptions {
  /** Enable speaker diarization. Default: false. */
  diarize?: boolean;
  /** Silence duration in ms before utterance-final (0-5000). */
  endpointing?: number;
  /** Enable Inverse Text Normalization. Requires language. */
  format?: boolean;
  /** Default true; set false to opt out of interim transcripts. */
  interim_results?: boolean;
}

export interface SpeechmaticsOptions {
  /** Domain to use, for example "finance". */
  domain?: string;
  /** BCP-47 locale for output formatting. */
  output_locale?: string;
  /** Maximum delay in seconds. Valid range is 0.7-4.0. Default: 1.0. RT only. */
  max_delay?: number;
  /** Maximum delay mode. RT only. */
  max_delay_mode?: 'flexible' | 'fixed' | string;
  /** Enable diarization for modes other than "none". */
  diarization?:
    | 'none'
    | 'speaker'
    | 'channel'
    | 'channel_and_speaker_change'
    | 'speaker_change'
    | string;
  /** Speaker diarization sensitivity. Valid range is 0.0-1.0. */
  speaker_sensitivity?: number;
  /** Maximum number of speakers to detect. */
  max_speakers?: number;
  /** Prefer grouping nearby words as the current speaker. */
  prefer_current_speaker?: boolean;
  /** Enable partial results. Default: true, overridden by the gateway. */
  enable_partials?: boolean;
  /** Enable entity recognition. RT only. */
  enable_entities?: boolean;
  /** Punctuation override configuration. */
  punctuation_overrides?: Record<string, unknown>;
  /** Additional vocabulary entries in the form `{ content, sounds_like? }`. */
  additional_vocab?: Array<Record<string, unknown>>;
  /** Seconds of silence before finalizing an utterance. RT only. */
  end_of_utterance_silence_trigger?: number;
  /** Audio filtering configuration. RT only. */
  audio_filtering_config?: Record<string, unknown>;
  /** Transcript filtering configuration. */
  transcript_filtering_config?: Record<string, unknown>;
}

export interface InworldSTTOptions {
  /** Enable Voice Profile detection. Default: true. */
  enable_voice_profile?: boolean;
  /** Max labels per category in voice-profile responses (1–20). Default: 10. */
  voice_profile_top_n?: number;
  /** Enable word-level timestamps. Default: true. */
  include_word_timestamps?: boolean;
  /** Wire-format encoding sent to Inworld. Default: LINEAR16. */
  audio_encoding?: 'LINEAR16' | 'AUTO_DETECT';
  /** Stop transcription after this many seconds of silence; 0 disables. */
  inactivity_timeout_seconds?: number;
  /** End-of-turn confidence threshold (0.0–1.0). Default: 0.5. */
  end_of_turn_confidence_threshold?: number;
  /** Domain-specific contextual hints passed to the model. */
  prompts?: string[];
  /** Minimum end-of-turn silence in milliseconds when confident. */
  min_end_of_turn_silence_when_confident?: number;
  /** VAD threshold (0.0–1.0). Default: 0.5. */
  vad_threshold?: number;
}

export interface GoogleSTTOptions {
  /** BCP-47 language codes. Omit or pass an empty list to detect the language. */
  language_codes?: string[];
  /** Up to 1000 terms that bias recognition. */
  custom_vocabulary?: string[];
}

/** Options for `meta/muse-voice-transcribe-1.0`. The service rejects unlisted keys. */
export interface MetaSTTOptions {
  /** Terms that bias recognition. Up to 1000 terms, each up to 200 characters. */
  keywords?: string[];
  /** Expected language codes or names. Up to 25 languages. */
  language_bias?: string[];
  /** Label each final transcript with a speaker. A speaker change ends the turn. */
  diarize?: boolean;
}

/** Options for `fishaudio/transcribe-stream-2`. The service rejects unlisted keys. */
export interface FishAudioSTTOptions {
  /** How Fish ends a turn. `auto` uses its end-of-turn model; `vad` ends on silence. */
  turn_detection_mode?: 'auto' | 'vad';
  /** Send a preflight transcript when the turn has probably ended. `auto` mode only. Default: true. */
  eager_eot?: boolean;
  /** Silence that ends a turn: 3000-60000 in `auto` mode, 300-60000 in `vad` mode. */
  silence_timeout_ms?: number;
  /** Keep sound tags such as `[laughter]` in transcripts. Default: false. */
  tag_audio_events?: boolean;
  /** Terms that bias recognition. Up to 100 terms, each 1 to 32 characters. */
  keyterms?: string[];
}

export type STTLanguages =
  | 'multi'
  | 'en'
  | 'de'
  | 'es'
  | 'fr'
  | 'ja'
  | 'pt'
  | 'zh'
  | 'hi'
  | AnyString;

const DIARIZATION_EXTRA_KEYS = ['diarize', 'speaker_labels', 'diarization'] as const;

function diarizationEnabled(extraKwargs: Record<string, unknown> | undefined): boolean {
  if (!extraKwargs) return false;
  return DIARIZATION_EXTRA_KEYS.some((key) => {
    const value = extraKwargs[key];
    if (!value) return false;
    return !(typeof value === 'string' && value.toLowerCase() === 'none');
  });
}

// AssemblyAI U3 Pro models accept `agent_context`, so assistant replies can be carried over.
const ASSEMBLYAI_CARRYOVER_MODELS = new Set([
  'assemblyai/u3-rt-pro',
  'assemblyai/universal-3-5-pro',
  'assemblyai/universal-3-6-pro',
  'assemblyai/assemblyai-stt-3-7-realtime-agent',
]);

const ASSEMBLYAI_MAX_AGENT_CONTEXT_CHARS = 1750;

function supportsChatContext(model: string | undefined): boolean {
  return model !== undefined && ASSEMBLYAI_CARRYOVER_MODELS.has(model);
}

/**
 * Return the provider's keyterm `extra` entry: user keyterms (from `extraKwargs`)
 * merged with the framework `sessionKeyterms`.
 *
 * `undefined` if the model has no keyterm prompting, so
 * `keytermsExtraForModel(model) !== undefined` is also the capability check. `warn` logs session
 * keyterms that do not fit.
 */
function keytermsExtraForModel(
  model: string | undefined,
  opts?: {
    extraKwargs?: Record<string, unknown>;
    sessionKeyterms?: string[];
    warn?: boolean;
  },
): Record<string, unknown> | undefined {
  if (typeof model !== 'string' || !model) {
    return undefined;
  }

  const extraKwargs = opts?.extraKwargs ?? {};
  const sessionKeyterms = opts?.sessionKeyterms ?? [];

  if (model.startsWith('speechmatics/')) {
    // keep existing entries as-is (they may carry sounds_like etc.); append new session terms
    const rawExisting = extraKwargs.additional_vocab;
    const existing: Record<string, unknown>[] = Array.isArray(rawExisting) ? [...rawExisting] : [];
    const seen = new Set(existing.map((v) => v.content));
    const additions = sessionKeyterms.filter((term) => !seen.has(term));
    return { additional_vocab: [...existing, ...additions.map((term) => ({ content: term }))] };
  }

  let key: string | undefined;
  if (model.startsWith('deepgram/')) {
    key = 'keyterm';
  } else if (model.startsWith('assemblyai/')) {
    key = 'keyterms_prompt';
  } else if (model.startsWith('google/')) {
    key = 'custom_vocabulary';
  } else if (model.startsWith('meta/')) {
    key = 'keywords';
  } else if (model.startsWith('fishaudio/')) {
    key = 'keyterms';
  }

  if (key === undefined) {
    return undefined;
  }
  // deepgram's keyterm may be a bare string; wrap it so it isn't splat char-by-char
  const rawUser = extraKwargs[key] ?? [];
  const existing = typeof rawUser === 'string' ? [rawUser] : Array.isArray(rawUser) ? rawUser : [];
  const limits = BOUNDED_KEYTERM_LIMITS[model.split('/')[0] ?? ''];
  if (limits !== undefined) {
    const keywords = [...new Set(existing)] as unknown[];
    for (const term of sessionKeyterms) {
      if (keywords.length >= limits.maxTerms) break;
      const chars = Array.from(term).length;
      if (!keywords.includes(term) && chars >= limits.minChars && chars <= limits.maxChars) {
        keywords.push(term);
      }
    }
    const dropped = [...new Set(sessionKeyterms)].filter((term) => !keywords.includes(term));
    if (opts?.warn && dropped.length > 0) {
      log().warn(
        {
          dropped: dropped.length,
          total: sessionKeyterms.length,
          maxKeywords: limits.maxTerms,
          maxKeywordChars: limits.maxChars,
        },
        'dropped excess or oversized session keyterms; configured keywords take precedence',
      );
    }
    return { [key]: keywords };
  }
  return { [key]: [...new Set([...existing, ...sessionKeyterms])] };
}

// Limits the gateway enforces per provider: max terms, minimum chars, and maximum chars.
const BOUNDED_KEYTERM_LIMITS: Record<
  string,
  { maxTerms: number; minChars: number; maxChars: number }
> = {
  google: { maxTerms: 1000, minChars: 1, maxChars: 200 },
  meta: { maxTerms: 1000, minChars: 0, maxChars: 200 },
  fishaudio: { maxTerms: 100, minChars: 1, maxChars: 32 },
};

// Models verified to carry word timings. Unknown models stay disabled until verified.
const WORD_ALIGNED_MODELS = new Set([
  'deepgram/nova-3',
  'deepgram/nova-3-medical',
  'deepgram/nova-2',
  'deepgram/nova-2-medical',
  'deepgram/nova-2-conversationalai',
  'deepgram/nova-2-phonecall',
  'deepgram/flux-general',
  'deepgram/flux-general-en',
  'deepgram/flux-general-multi',
  'cartesia/ink-whisper',
  'assemblyai/universal-streaming',
  'assemblyai/universal-streaming-multilingual',
  'assemblyai/u3-rt-pro',
  'assemblyai/universal-3-5-pro',
  'assemblyai/universal-3-6-pro',
  'assemblyai/assemblyai-stt-3-7-realtime-agent',
  'xai/stt-1',
  'xai/stt-2',
  'speechmatics/enhanced',
  'speechmatics/standard',
  'fishaudio/transcribe-stream-2',
]);

/**
 * Word-level alignment, which adaptive interruption relies on to gatekeep transcripts.
 *
 * Returns false when the model sends no word timings, and for `auto`, where the provider is
 * picked server-side per language and cannot be known here. Claiming alignment we do not have
 * is the costlier error because it disables the fast VAD barge-in path.
 */
function alignedTranscriptForModel(model: string | undefined): 'word' | false {
  return model && WORD_ALIGNED_MODELS.has(model) ? 'word' : false;
}

type _STTModels =
  | DeepgramModels
  | DeepgramFluxModels
  | CartesiaModels
  | AssemblyaiModels
  | XaiSTTModels
  | SpeechmaticsModels
  | InworldSTTModels
  | GoogleSTTModels
  | MetaSTTModels
  | MicrosoftSTTModels
  | FishAudioSTTModels;

export type STTModels = _STTModels | 'auto' | AnyString;

export type ModelWithLanguage = `${_STTModels}:${STTLanguages}` | STTModels;

export type STTOptions<TModel extends STTModels> = TModel extends DeepgramFluxModels
  ? DeepgramFluxOptions
  : TModel extends DeepgramModels
    ? DeepgramOptions
    : TModel extends CartesiaModels
      ? CartesiaOptions
      : TModel extends AssemblyaiModels
        ? AssemblyAIOptions
        : TModel extends XaiSTTModels
          ? XaiOptions
          : TModel extends SpeechmaticsModels
            ? SpeechmaticsOptions
            : TModel extends InworldSTTModels
              ? InworldSTTOptions
              : TModel extends GoogleSTTModels
                ? GoogleSTTOptions
                : TModel extends MetaSTTModels
                  ? MetaSTTOptions
                  : TModel extends FishAudioSTTModels
                    ? FishAudioSTTOptions
                    : Record<string, unknown>;

/** Inference Fallback Adapter: configuration for a fallback STT model that runs server-side in LiveKit Inference, providing automatic fallback between providers. Extra fields are passed through to the provider. */
export interface STTFallbackModel {
  /** Model name (e.g. "deepgram/nova-3", "assemblyai/universal-streaming", "cartesia/ink-whisper"). */
  model: string;
  /** Extra configuration for the model. */
  extraKwargs?: Record<string, unknown>;
}

export type STTFallbackModelType = STTFallbackModel | string;

/** Parse a model string into [model, language]. Language is undefined if not specified. */
export function parseSTTModelString(model: string): [string, LanguageCode | undefined] {
  const idx = model.lastIndexOf(':');
  if (idx !== -1) {
    return [model.slice(0, idx), normalizeLanguage(model.slice(idx + 1))];
  }
  return [model, undefined];
}

/** Normalize a single or list of FallbackModelType into STTFallbackModel[]. */
export function normalizeSTTFallback(
  fallback: STTFallbackModelType | STTFallbackModelType[],
): STTFallbackModel[] {
  const makeFallback = (model: STTFallbackModelType): STTFallbackModel => {
    if (typeof model === 'string') {
      const [name] = parseSTTModelString(model);
      return { model: name };
    }
    return model;
  };

  if (Array.isArray(fallback)) {
    return fallback.map(makeFallback);
  }
  return [makeFallback(fallback)];
}

function isSpeechmaticsRTModel(model: string | undefined): boolean {
  return (model?.startsWith('speechmatics/') && model !== 'speechmatics/linden-1') ?? false;
}

function isMicrosoftModel(model: string | undefined): boolean {
  return model === 'microsoft' || model?.startsWith('microsoft/') === true;
}

function needsClientEndpointing(model: string | undefined): boolean {
  return isSpeechmaticsRTModel(model) || isMicrosoftModel(model);
}

function isAssemblyAIModel(model: string | undefined): boolean {
  return model?.startsWith('assemblyai/') ?? false;
}

function resolveVADForModel(
  model: string | undefined,
  vad: VAD | undefined,
  externalEndpointing = false,
): VAD | undefined {
  if (externalEndpointing && isAssemblyAIModel(model)) return vad;
  const clientEndpointing = needsClientEndpointing(model);
  if (vad && !clientEndpointing) {
    log().warn({ model }, '`vad` will be ignored: model handles endpointing server-side');
    return undefined;
  }
  if (clientEndpointing && vad === undefined) {
    // These models don't endpoint server-side, so fall back to the in-tree local inference VAD.
    return new InferenceVAD();
  }
  return vad;
}

/**
 * Deepgram applies `language_hint` only in Nova-3 multi language mode, and the gateway drops the
 * key for every other language, so sending one there is silently ignored. The Flux provider
 * forwards its hint under any language, so Flux models are exempt. False for a non-Deepgram model,
 * whose hint Deepgram's rules say nothing about and which therefore passes through.
 */
function languageHintSendable(model: string | undefined, language: string | undefined): boolean {
  if (!model?.startsWith('deepgram/')) return false;
  if (model.startsWith('deepgram/flux')) return true;
  return (language ?? '').trim().toLowerCase() === 'multi';
}

/**
 * Removes the key from `extra` in place and reports whether it removed one. Only Deepgram's
 * language rules make the key ours to withhold, so another provider's hint is left untouched.
 * Every caller passes a copy of the outgoing frame, so the hint stays in the caller's own options
 * and a later language or model change can send it again.
 */
function dropUnsupportedLanguageHint(
  model: string | undefined,
  language: string | undefined,
  extra: Record<string, unknown>,
): boolean {
  if (!model?.startsWith('deepgram/')) return false;
  if (languageHintSendable(model, language)) return false;
  if (!('language_hint' in extra)) return false;

  delete extra.language_hint;
  return true;
}

export type STTEncoding = 'pcm_s16le';

const DEFAULT_ENCODING: STTEncoding = 'pcm_s16le';
const DEFAULT_SAMPLE_RATE = 16000;
const DEFAULT_CANCEL_TIMEOUT = 5000;
const INACTIVITY_TIMEOUT_ERROR_CODE = 2007;
const FINALIZATION_TIMEOUT_MS = 30_000;
const FINAL_TRANSCRIPT_INACTIVITY_TIMEOUT_MS = 3_000;

export interface InferenceSTTOptions<TModel extends STTModels> {
  model?: TModel;
  language?: LanguageCode;
  encoding: STTEncoding;
  sampleRate: number;
  baseURL: string;
  apiKey: string;
  apiSecret: string;
  modelOptions: STTOptions<TModel>;
  fallback?: STTFallbackModel[];
  connOptions?: APIConnectOptions;
  externalEndpointing: boolean;
}

type STTOptionUpdate<TModel extends STTModels> = Partial<
  Pick<InferenceSTTOptions<TModel>, 'model' | 'language' | 'modelOptions'>
>;

function mergeSTTOptions<TModel extends STTModels>(
  current: InferenceSTTOptions<TModel>,
  update: STTOptionUpdate<TModel>,
): InferenceSTTOptions<TModel> {
  return {
    ...current,
    ...update,
    language: update.language !== undefined ? normalizeLanguage(update.language) : current.language,
    modelOptions: update.modelOptions
      ? ({ ...current.modelOptions, ...update.modelOptions } as STTOptions<TModel>)
      : current.modelOptions,
  };
}

/**
 * Livekit Cloud Inference STT
 */
export class STT<TModel extends STTModels> extends BaseSTT {
  private opts: InferenceSTTOptions<TModel>;
  private streams: Set<SpeechStream<TModel>> = new Set();
  private vad?: VAD;
  private configuredVad?: VAD;
  private _vadPromise?: Promise<VAD | undefined>;
  /** framework-managed; merged into modelOptions @internal */
  _sessionKeyterms: string[] = [];
  #languageHintWarned = false;

  /**
   * Resolves to the VAD instance for the current model, or `undefined` if the model
   * handles endpointing server-side. Lazily computed on first read.
   */
  get vadPromise(): Promise<VAD | undefined> {
    if (this._vadPromise === undefined) {
      this._vadPromise = Promise.resolve(this.vad);
    }
    return this._vadPromise;
  }

  #logger = log();

  constructor(opts?: {
    model?: ModelWithLanguage;
    language?: STTLanguages;
    baseURL?: string;
    encoding?: STTEncoding;
    sampleRate?: number;
    apiKey?: string;
    apiSecret?: string;
    modelOptions?: STTOptions<TModel>;
    fallback?: STTFallbackModelType | STTFallbackModelType[];
    connOptions?: APIConnectOptions;
    /**
     * External VAD that sends `session.finalize` at end of speech. Speechmatics RT and Microsoft
     * MAI-Transcribe use the default inference VAD when one is not supplied.
     */
    vad?: VAD;
    /**
     * Let AgentSession turn handling or a direct stream flush finalize AssemblyAI turns. A
     * supplied VAD drives finalization instead. Configure provider turn detection separately in
     * `modelOptions`, for example `{ mode: 'manual' }` for U3.7 Realtime Agent.
     */
    externalEndpointing?: boolean;
  }) {
    const modelOptions = (opts?.modelOptions ?? {}) as STTOptions<TModel>;
    const initialModel =
      typeof opts?.model === 'string' ? parseSTTModelString(opts.model)[0] : undefined;
    const normalizedFallback = opts?.fallback ? normalizeSTTFallback(opts.fallback) : undefined;
    const alignmentModels = [
      initialModel,
      ...(normalizedFallback?.map(({ model }) => model) ?? []),
    ];
    const alignedTranscript = alignmentModels.every(alignedTranscriptForModel) ? 'word' : false;
    const externalEndpointing = opts?.externalEndpointing ?? false;
    const resolvedVad = resolveVADForModel(initialModel, opts?.vad, externalEndpointing);
    super({
      streaming: true,
      interimResults: true,
      alignedTranscript,
      diarization: diarizationEnabled(modelOptions as Record<string, unknown>),
      keyterms: keytermsExtraForModel(initialModel) !== undefined,
      chatContext: supportsChatContext(initialModel),
      manualFlush:
        externalEndpointing && isAssemblyAIModel(initialModel) && resolvedVad === undefined,
    });

    const {
      model,
      language,
      baseURL,
      encoding = DEFAULT_ENCODING,
      sampleRate = DEFAULT_SAMPLE_RATE,
      apiKey,
      apiSecret,
      connOptions,
      vad,
    } = opts || {};

    const lkBaseURL = baseURL || getDefaultInferenceUrl();
    const { apiKey: lkApiKey, apiSecret: lkApiSecret } = resolveCredentials(apiKey, apiSecret);

    // Parse language from model string if provided: "provider/model:language"
    let nextModel = model;
    let nextLanguage = language;
    if (typeof nextModel === 'string') {
      const [parsedModel, parsedLanguage] = parseSTTModelString(nextModel);
      if (parsedLanguage !== undefined) {
        if (nextLanguage && !areLanguagesEquivalent(nextLanguage, parsedLanguage)) {
          this.#logger.warn(
            '`language` is provided via both argument and model, using the one from the argument',
            { language: nextLanguage, model: nextModel },
          );
        } else {
          nextLanguage = parsedLanguage as STTLanguages;
        }
        nextModel = parsedModel as TModel;
      }
    }
    this.configuredVad = vad;
    this.vad = resolvedVad;

    this.opts = {
      model: nextModel as TModel,
      language: nextLanguage ? normalizeLanguage(nextLanguage) : undefined,
      encoding,
      sampleRate,
      baseURL: lkBaseURL,
      apiKey: lkApiKey,
      apiSecret: lkApiSecret,
      modelOptions,
      fallback: normalizedFallback,
      connOptions: connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      externalEndpointing,
    };
  }

  get label(): string {
    return 'inference.STT';
  }

  get model(): string {
    return this.opts.model ?? 'auto';
  }

  get provider(): string {
    return 'livekit';
  }

  static fromModelString(modelString: string): STT<AnyString> {
    const [model, language] = parseSTTModelString(modelString);
    return new STT({ model, language });
  }

  protected async _recognize(_: AudioBuffer): Promise<SpeechEvent> {
    throw new Error('LiveKit STT does not support batch recognition, use stream() instead');
  }

  updateOptions(
    opts: Partial<Pick<InferenceSTTOptions<TModel>, 'model' | 'language' | 'modelOptions'>>,
  ): void {
    const nextOpts = { ...opts };
    if (typeof nextOpts.model === 'string') {
      const [parsedModel, parsedLanguage] = parseSTTModelString(nextOpts.model);
      nextOpts.model = parsedModel as TModel;
      if (parsedLanguage !== undefined && nextOpts.language === undefined) {
        nextOpts.language = parsedLanguage;
      }
    }

    const mergedModelOptions = opts.modelOptions
      ? ({ ...this.opts.modelOptions, ...opts.modelOptions } as STTOptions<TModel>)
      : this.opts.modelOptions;

    this.opts = {
      ...this.opts,
      ...nextOpts,
      language:
        nextOpts.language !== undefined ? normalizeLanguage(nextOpts.language) : this.opts.language,
      modelOptions: mergedModelOptions,
    };

    if (nextOpts.model !== undefined) {
      this.vad = resolveVADForModel(
        nextOpts.model,
        this.opts.externalEndpointing ? this.configuredVad : this.vad,
        this.opts.externalEndpointing,
      );
      this._vadPromise = undefined;
      const alignmentModels = [
        this.opts.model,
        ...(this.opts.fallback?.map(({ model }) => model) ?? []),
      ];
      this.updateCapabilities({
        keyterms: keytermsExtraForModel(this.opts.model) !== undefined,
        chatContext: supportsChatContext(this.opts.model),
        manualFlush:
          this.opts.externalEndpointing &&
          isAssemblyAIModel(this.opts.model) &&
          this.vad === undefined,
        alignedTranscript: alignmentModels.every(alignedTranscriptForModel) ? 'word' : false,
      });
    }

    if (nextOpts.modelOptions) {
      this.updateCapabilities({
        diarization: diarizationEnabled(this.opts.modelOptions as Record<string, unknown>),
      });
      // re-apply the active session keyterms on top of the update sent to live streams,
      // so a user extra update doesn't drop them. `this.opts.modelOptions` must stay a
      // pure user baseline (no session terms baked in), or a later session-keyterm
      // change could never remove previously applied terms.
      const keytermExtra = keytermsExtraForModel(this.opts.model, {
        extraKwargs: this.opts.modelOptions as Record<string, unknown>,
        sessionKeyterms: this._sessionKeyterms,
      });
      if (keytermExtra !== undefined) {
        nextOpts.modelOptions = {
          ...nextOpts.modelOptions,
          ...keytermExtra,
        } as STTOptions<TModel>;
      }
    }

    for (const stream of this.streams) {
      stream.updateOptions(nextOpts);
    }
  }

  override _updateSessionKeyterms(keyterms: string[]): void {
    if (
      keyterms.length === this._sessionKeyterms.length &&
      keyterms.every((t, i) => t === this._sessionKeyterms[i])
    ) {
      return;
    }
    const keytermExtra = keytermsExtraForModel(this.opts.model, {
      extraKwargs: this.opts.modelOptions as Record<string, unknown>,
      sessionKeyterms: keyterms,
      warn: true,
    });
    if (keytermExtra === undefined) {
      super._updateSessionKeyterms(keyterms); // warn-and-skip for unsupported models
      return;
    }

    this._sessionKeyterms = [...keyterms];
    // inference applies extra live via session.update; defer to END_OF_SPEECH since the
    // gateway may reconnect upstream when the keyterms change
    for (const stream of this.streams) {
      if (stream._speaking) {
        stream._pendingExtra = keytermExtra;
      } else {
        stream.updateOptions({ modelOptions: keytermExtra as STTOptions<TModel> });
      }
    }
  }

  override _pushConversationItem(ev: ConversationItemAddedEvent): void {
    const chatItem = ev.item;
    if (chatItem instanceof ChatMessage && chatItem.role === 'assistant' && chatItem.textContent) {
      // count code points, not UTF-16 units, to match the provider's character limit
      const chars = Array.from(chatItem.textContent);
      if (chars.length > ASSEMBLYAI_MAX_AGENT_CONTEXT_CHARS) {
        this.#logger.debug(
          { fromChars: chars.length, toChars: ASSEMBLYAI_MAX_AGENT_CONTEXT_CHARS },
          'truncating agent_context carryover',
        );
      }
      const agentContext = chars.slice(-ASSEMBLYAI_MAX_AGENT_CONTEXT_CHARS).join('');
      this.updateOptions({ modelOptions: { agent_context: agentContext } as STTOptions<TModel> });
    }
  }

  /**
   * Create a streaming transcription session.
   *
   * `extraHeaders` are sent on every connection the stream opens, reconnects included. SDK
   * identification headers take precedence.
   */
  stream(options?: {
    language?: STTLanguages | string;
    connOptions?: APIConnectOptions;
    extraHeaders?: Record<string, string>;
  }): SpeechStream<TModel> {
    const {
      language,
      connOptions = this.opts.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      extraHeaders,
    } = options || {};
    const streamOpts = {
      ...this.opts,
      language: language !== undefined ? normalizeLanguage(language) : this.opts.language,
    } as InferenceSTTOptions<TModel>;

    const stream = new SpeechStream(this, streamOpts, connOptions, extraHeaders);
    this.streams.add(stream);

    return stream;
  }

  /**
   * Warn once per instance that a `language_hint` is being left off the wire, whether that happens
   * at connect time or in a mid-session update. The hint stays in the caller's `modelOptions`, so
   * a later change that makes it applicable sends it again.
   *
   * @internal
   */
  _warnLanguageHintIgnored(model: string | undefined, language: string | undefined): void {
    if (this.#languageHintWarned) return;
    this.#languageHintWarned = true;
    const sessionLanguage = language?.trim() ? language : 'unset';
    this.#logger.warn(
      { model, language: sessionLanguage, expectedLanguage: 'multi' },
      'ignoring language_hint because the session language is not multi',
    );
  }

  async connectWs(
    timeout: number,
    opts: InferenceSTTOptions<TModel> = this.opts,
    sessionKeyterms: string[] = this._sessionKeyterms,
    handoffProbeId?: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<WebSocket> {
    // a copy of the caller's options: the hint is gated on this frame, never cleared from them
    const extra = {
      ...opts.modelOptions,
      ...(keytermsExtraForModel(opts.model, {
        extraKwargs: opts.modelOptions as Record<string, unknown>,
        sessionKeyterms,
      }) ?? {}),
    } as Record<string, unknown>;

    if (dropUnsupportedLanguageHint(opts.model, opts.language, extra)) {
      this._warnLanguageHintIgnored(opts.model, opts.language);
    }

    const params = {
      handoff_protocol: 2,
      settings: {
        sample_rate: String(opts.sampleRate),
        encoding: opts.encoding,
        // the framework session keyterms into the user's extra_kwargs keyterm key)
        extra,
      },
    } as Record<string, unknown>;

    if (handoffProbeId !== undefined) params.handoff_probe = { handoff_id: handoffProbeId };

    if (opts.model && opts.model !== 'auto') {
      params.model = opts.model;
    }

    if (opts.language) {
      (params.settings as Record<string, unknown>).language = opts.language;
    }

    if (opts.fallback?.length) {
      params.fallback = {
        models: opts.fallback.map((m) => ({
          model: m.model,
          extra: m.extraKwargs ?? {},
        })),
      };
    }

    if (opts.connOptions) {
      params.connection = {
        timeout: opts.connOptions.timeoutMs / 1000,
        retries: opts.connOptions.maxRetry,
      };
    }

    let baseURL = opts.baseURL;
    if (baseURL.startsWith('http://') || baseURL.startsWith('https://')) {
      baseURL = baseURL.replace('http', 'ws');
    }

    const token = await createAccessToken(opts.apiKey, opts.apiSecret);
    const url = `${baseURL}/stt?model=${encodeURIComponent(opts.model ?? 'auto')}`;
    const headers: Record<string, string> = {
      ...extraHeaders,
      ...buildMetadataHeaders(),
      Authorization: `Bearer ${token}`,
    };

    const socket = await connectWs(url, headers, timeout);
    const msg = { ...params, type: 'session.create' };
    socket.send(JSON.stringify(msg));

    return socket;
  }
}

export class SpeechStream<TModel extends STTModels> extends BaseSpeechStream {
  private opts: InferenceSTTOptions<TModel>;
  private requestId = shortuuid('stt_request_');
  private speaking = false;
  // keyterm extra set while the user is speaking; applied at END_OF_SPEECH (latest wins).
  // inference applies live, but the gateway may reconnect upstream, so defer to a calm moment.
  /** @internal */
  _pendingExtra?: Record<string, unknown>;
  private speechDuration = 0;
  private stt: STT<TModel>;
  private readonly vad: Promise<VAD | undefined>;
  private connOptions: APIConnectOptions;
  private extraHeaders: Record<string, string>;
  private activeWs?: WebSocket;
  private requestedHandoffId?: string;
  private handoffId?: string;
  private handoffWrites: { encoded: string; onSent?: () => void; discardOnRetry?: boolean }[] = [];
  private abortHandoff?: () => void;
  private connectedOptions?: InferenceSTTOptions<TModel>;
  private pendingUpdates: STTOptionUpdate<TModel>[] = [];
  private updateUncertain = false;
  private handoffAudioOffsetInS = 0;
  private connectionAudioDurationInS = 0;
  private connectionProviderDurationInS = 0;
  private connectionPadding: Array<[startInS: number, durationInS: number]> = [];
  private readonly _manualFlush: boolean;
  private queuedFlushes = 0;
  private processedFlushes = 0;
  private lastInputWasFlush = false;
  private finalFlush?: number;
  private retryHandoffOpts?: InferenceSTTOptions<TModel>;
  // Feeds written AssemblyAI audio to the external VAD of the current attempt. Audio buffered
  // during a handoff can replay on a retry, so its callback looks this up when the write lands.
  private feedExternalVAD?: (frame: AudioFrame) => void;

  // Queued updates must follow the audio ahead of them after reconnecting.
  private consumedOptions(): InferenceSTTOptions<TModel> | undefined {
    if (!this.connectedOptions) return undefined;
    return this.pendingUpdates.reduce<InferenceSTTOptions<TModel>>(
      (options, update) => mergeSTTOptions(options, update),
      this.connectedOptions,
    );
  }

  private sendOrBuffer(message: unknown, onSent?: () => void, discardOnRetry = false): void {
    const encoded = JSON.stringify(message);
    if (this.handoffId !== undefined) {
      if (this.handoffWrites.length < 1024) {
        this.handoffWrites.push({ encoded, onSent, discardOnRetry });
        return;
      }
      try {
        this.abortHandoff?.();
      } catch {
        throw new APIConnectionError({ message: 'STT handoff could not resume' });
      }
    }
    if (!this.activeWs || this.activeWs.readyState !== 1) {
      throw new APIConnectionError({ message: 'STT WebSocket is closed' });
    }
    try {
      this.activeWs.send(encoded);
    } catch {
      throw new APIConnectionError({ message: 'STT WebSocket write failed' });
    }
    onSent?.();
  }

  /**
   * Replays writes buffered during a handoff to `socket`. The queue empties only after every
   * write is sent: a failed write leaves it whole, because the retry dials a fresh session that
   * needs the full replay. `onSent` callbacks run once, after the last write.
   */
  private releaseHandoffWrites(socket: WebSocket): void {
    const writes = this.handoffWrites;
    for (const next of writes) {
      if (socket.readyState !== 1)
        throw new APIConnectionError({ message: 'STT WebSocket is closed' });
      try {
        socket.send(next.encoded);
      } catch {
        throw new APIConnectionError({ message: 'STT WebSocket write failed' });
      }
    }
    this.handoffWrites = [];
    for (const next of writes) next.onSent?.();
  }

  #logger = log();

  constructor(
    sttImpl: STT<TModel>,
    opts: InferenceSTTOptions<TModel>,
    connOptions: APIConnectOptions,
    extraHeaders: Record<string, string> = {},
  ) {
    super(sttImpl, opts.sampleRate, connOptions);
    this.opts = opts;
    this.stt = sttImpl;
    this.vad = sttImpl.vadPromise;
    this.connOptions = connOptions;
    this.extraHeaders = { ...extraHeaders };
    this._manualFlush = sttImpl.capabilities.manualFlush === true;
    const keyterms = keytermsExtraForModel(opts.model, {
      extraKwargs: opts.modelOptions as Record<string, unknown>,
      sessionKeyterms: sttImpl._sessionKeyterms,
    });
    this.connectedOptions = mergeSTTOptions(opts, { modelOptions: keyterms as STTOptions<TModel> });
  }

  get label(): string {
    return 'inference.SpeechStream';
  }

  override get manualFlush(): boolean {
    return this._manualFlush;
  }

  override pushFrame(frame: AudioFrame): void {
    this.lastInputWasFlush = false;
    super.pushFrame(frame);
  }

  override flush(): void {
    super.flush();
    this.lastInputWasFlush = true;
    this.queuedFlushes += 1;
  }

  override endInput(): void {
    if (this.lastInputWasFlush) this.finalFlush = this.queuedFlushes;
    super.endInput();
  }

  /** @internal */
  get _speaking(): boolean {
    return this.speaking;
  }

  updateOptions(
    opts: Partial<Pick<InferenceSTTOptions<TModel>, 'model' | 'language' | 'modelOptions'>>,
  ): void {
    // The running session keeps its original model and client VAD.
    const model = opts.model;
    const sameProvider =
      model === undefined || model.split('/')[0] === this.opts.model?.split('/')[0];
    const update = {
      language: opts.language,
      modelOptions: sameProvider ? opts.modelOptions : undefined,
    };
    this.opts = mergeSTTOptions(this.opts, update);

    if (update.modelOptions !== undefined) {
      this._pendingExtra = undefined;
    }

    const settings: Record<string, unknown> = {};
    // the hint the model and language can carry right now, if the caller configured one
    const hint = languageHintSendable(this.opts.model, this.opts.language)
      ? (this.opts.modelOptions as Record<string, unknown>).language_hint
      : undefined;
    if (model !== undefined) settings.model = model;
    if (update.language !== undefined) settings.language = normalizeLanguage(update.language);
    if (update.modelOptions !== undefined) {
      // judged against the language this.opts already merged, so an update that sets `multi`
      // keeps a hint supplied in the same call
      const extra = { ...update.modelOptions } as Record<string, unknown>;
      if (dropUnsupportedLanguageHint(this.opts.model, this.opts.language, extra)) {
        this.stt._warnLanguageHintIgnored(this.opts.model, this.opts.language);
      }
      // this frame carries the caller's keys alone, so a configured hint that no earlier frame
      // could send is added to it, and only that key
      if (hint !== undefined) extra.language_hint = hint;
      settings.extra = extra;
    } else if (update.language !== undefined) {
      // A language or model change decides whether the configured hint can go on the wire, and
      // no frame carried it while it could not: send it now that it can.
      if (hint !== undefined) {
        settings.extra = { language_hint: hint };
      }
    }
    if (Object.keys(settings).length > 0) {
      try {
        const send = () =>
          this.sendOrBuffer({ type: 'session.update', settings }, () => {
            this.pendingUpdates.push(update);
          });
        (this.input as unknown as { put(value: STTWriterControl): void }).put({
          kind: 'update',
          send,
        });
      } catch (e) {
        this.#logger.debug({ err: e }, 'failed to send session.update, ws may be closing');
      }
    }
  }

  private onEndOfSpeech(): void {
    if (this._pendingExtra !== undefined) {
      this.updateOptions({ modelOptions: this._pendingExtra as STTOptions<TModel> });
      this._pendingExtra = undefined;
    }
  }

  protected async run(): Promise<void> {
    this.handoffAudioOffsetInS = 0;
    this.connectionAudioDurationInS = 0;
    this.connectionProviderDurationInS = 0;
    this.connectionPadding = [];
    const vad = await this.vad;
    const assemblyAIExternal = this.opts.externalEndpointing && isAssemblyAIModel(this.opts.model);
    while (true) {
      // Create fresh resources for each connection attempt
      let ws: WebSocket | null = null;
      let inputEnded = false;
      let cleanedUp = false;
      let finalTranscriptReceived = false;
      let finalizationComplete = false;
      let sessionClosedReceived = false;
      let sessionCloseSent = false;
      let finalizationTimeout: ReturnType<typeof setTimeout> | undefined;
      let vadStream: VADStream | null = null;
      // Open until the final finalize is sent: audio buffered during a handoff reaches the
      // detector only when it replays.
      let vadInputOpen = false;
      // A detector may keep its output open after input EOF, so the reader stops on its own signal.
      const vadReader = new AbortController();
      let replacementWs: WebSocket | undefined;
      let replacementPreparation: AbortController | undefined;
      let replacementMessageMonitor: (() => void) | undefined;
      let attachSocket: ((socket: WebSocket) => void) | undefined;
      let handoffOpts: InferenceSTTOptions<TModel> | undefined;
      let audioStream: AudioByteStream | undefined;
      let handoffTimer: ReturnType<typeof setTimeout> | undefined;
      let handoffDeadline = 0;
      let waitingForUpdateAcks = false;
      let handoffCompleting = false;

      const eventChannel = createStreamChannel<SttServerEvent>();
      const eventSources = new WeakMap<object, WebSocket>();

      const sendSessionClose = (socket: WebSocket) => {
        if (sessionCloseSent || sessionClosedReceived || socket.readyState !== 1) return;
        sessionCloseSent = true;
        if (finalizationTimeout) {
          clearTimeout(finalizationTimeout);
          finalizationTimeout = undefined;
        }
        socket.send(JSON.stringify({ type: 'session.close' }));
      };

      const sendSessionFinalize = (onSent?: () => void) => {
        this.sendOrBuffer({ type: 'session.finalize' }, onSent, onSent !== undefined);
      };

      const closeReplacement = () => {
        replacementPreparation?.abort();
        replacementPreparation = undefined;
        replacementMessageMonitor = undefined;
        const candidate = replacementWs;
        replacementWs = undefined;
        candidate?.close();
      };

      const pushVADFrame = (frame: AudioFrame) => {
        if (vadInputOpen) vadStream?.pushFrame(frame);
      };

      // Once input has ended no turn can be finalized, so the detector has nothing left to do.
      const endVAD = () => {
        vadReader.abort();
        if (!vadInputOpen) return;
        vadInputOpen = false;
        vadStream?.endInput();
      };

      const prepareAudioFrame = (frame: AudioFrame) => {
        const durationInS = frame.samplesPerChannel / frame.sampleRate;
        const minimumBytes = Math.floor(this.opts.sampleRate / 20) * 2;
        let audio = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
        const paddingInS =
          assemblyAIExternal && audio.byteLength < minimumBytes
            ? (minimumBytes - audio.byteLength) / (2 * this.opts.sampleRate)
            : 0;
        if (paddingInS > 0) {
          const padded = Buffer.alloc(minimumBytes);
          audio.copy(padded);
          audio = padded;
        }
        return {
          message: { type: 'input_audio', audio: audio.toString('base64') },
          onSent: () => {
            this.speechDuration += durationInS;
            this.connectionAudioDurationInS += durationInS;
            this.connectionProviderDurationInS += durationInS;
            if (paddingInS > 0) {
              this.connectionPadding.push([this.connectionProviderDurationInS, paddingInS]);
              this.connectionProviderDurationInS += paddingInS;
            }
            if (assemblyAIExternal) this.feedExternalVAD?.(frame);
          },
        };
      };

      const resourceCleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (this.requestedHandoffId !== undefined || this.handoffWrites.length > 0) {
          this.retryHandoffOpts ??= this.consumedOptions();
          if (audioStream && this.retryHandoffOpts !== undefined) {
            for (const frame of audioStream.flush()) {
              const { message, onSent } = prepareAudioFrame(frame);
              this.handoffWrites.push({
                encoded: JSON.stringify(message),
                onSent,
              });
            }
          }
          this.requestedHandoffId = undefined;
          this.handoffId = undefined;
          this.abortHandoff = undefined;
          this.handoffWrites = this.handoffWrites.filter((entry) => !entry.discardOnRetry);
        }
        if (finalizationTimeout) clearTimeout(finalizationTimeout);
        if (handoffTimer) clearTimeout(handoffTimer);
        vadReader.abort();
        closeReplacement();
        void eventChannel.close().catch((error) => {
          this.#logger.debug({ error }, 'failed to close STT event channel');
        });
        if (ws) {
          try {
            sendSessionClose(ws);
          } catch (error) {
            this.#logger.debug({ error }, 'failed to send session.close');
          }
          ws.close();
        }
      };

      const finishFinalization = () => {
        if (finalizationComplete) return;
        finalizationComplete = true;
        resourceCleanup();
      };

      const scheduleFinalizationTimeout = () => {
        if (
          !inputEnded ||
          finalizationComplete ||
          sessionCloseSent ||
          sessionClosedReceived ||
          cleanedUp
        ) {
          return;
        }
        if (finalizationTimeout) clearTimeout(finalizationTimeout);
        // Lifecycle acknowledgments are optional and may precede trailing transcripts.
        // ponytail: Add an interim-specific deadline only if shutdown latency requires it.
        const timeout = finalTranscriptReceived
          ? FINAL_TRANSCRIPT_INACTIVITY_TIMEOUT_MS
          : FINALIZATION_TIMEOUT_MS;
        finalizationTimeout = setTimeout(finishFinalization, timeout);
      };

      const abortOrTerminate = () => {
        try {
          this.abortHandoff?.();
        } catch {
          this.activeWs?.terminate();
        }
      };

      const createWsListener = async (ws: WebSocket, signal: AbortSignal) => {
        return new ThrowsPromise<void, Error | APIStatusError>((resolve, reject) => {
          const onAbort = () => {
            resourceCleanup();
            reject(new Error('WebSocket connection aborted'));
          };

          signal.addEventListener('abort', onAbort, { once: true });

          attachSocket = (socket: WebSocket) => {
            socket.on('message', (data) => {
              if (socket !== this.activeWs) return;
              const json = JSON.parse(data.toString()) as SttServerEvent;
              if (typeof json === 'object' && json !== null) eventSources.set(json, socket);
              if (json.type === 'final_transcript') {
                finalTranscriptReceived = true;
              }
              // a transcript keeps the finalization wait open; an interim with no text is not one
              // (xai/stt-1 sends an empty interim every second after session.finalized, for as
              // long as the socket is open, and the stream would never end)
              const transcriptText = (json as { transcript?: string }).transcript;
              if (
                json.type === 'final_transcript' ||
                json.type === 'preflight_transcript' ||
                (json.type === 'interim_transcript' && Boolean(transcriptText))
              ) {
                scheduleFinalizationTimeout();
              }
              void eventChannel.write(json).catch((error) => {
                this.#logger.debug({ error }, 'failed to queue STT server event');
              });
            });

            socket.on('error', (e) => {
              if (socket !== this.activeWs) return;
              this.#logger.error({ error: e }, 'WebSocket error');
              resourceCleanup();
              reject(e);
            });

            socket.on('close', (code: number) => {
              if (socket !== this.activeWs) return;
              const expectedClose =
                signal.aborted || inputEnded || finalizationComplete || sessionCloseSent;
              resourceCleanup();

              if (expectedClose) return resolve();

              this.#logger.error('WebSocket closed unexpectedly');

              reject(
                new APIStatusError({
                  message: 'LiveKit STT connection closed unexpectedly',
                  options: { statusCode: code, retryable: !inputEnded },
                }),
              );
            });
          };
          attachSocket(ws);
        });
      };

      const sendAudioFrame = (frame: AudioFrame) => {
        const { message, onSent } = prepareAudioFrame(frame);
        this.sendOrBuffer(message, onSent);
      };

      const send = async (signal: AbortSignal) => {
        audioStream = new AudioByteStream(
          this.opts.sampleRate,
          1,
          Math.floor(this.opts.sampleRate / 20), // 50ms
        );

        const nextInput = async () => {
          try {
            return await this.input.next({ signal });
          } catch (e) {
            if (signal.aborted) return undefined;
            throw e;
          }
        };
        while (true) {
          const result = await nextInput();
          if (result === undefined) {
            // Expected abort, don't log
            return;
          }
          if (result.done) break;
          const ev = result.value;

          if (typeof ev === 'object' && ev !== null && 'kind' in ev) {
            const control = ev as unknown as STTWriterControl;
            if (control.kind === 'update') {
              for (const frame of audioStream.flush()) sendAudioFrame(frame);
              control.send();
            } else if (control.kind === 'finalize') {
              if (!(assemblyAIExternal && vadStream)) {
                for (const frame of audioStream.flush()) sendAudioFrame(frame);
              }
              sendSessionFinalize();
            } else if (
              control.kind === 'handoff' &&
              control.id === this.requestedHandoffId &&
              this.activeWs
            ) {
              for (const frame of audioStream.flush()) sendAudioFrame(frame);
              this.handoffId = control.id;
              await eventChannel.write({
                type: 'session.handoff.barrier',
                handoff_id: control.id,
              } as SttServerEvent);
            }
            continue;
          }

          let frames: AudioFrame[];
          if (ev === SpeechStream.FLUSH_SENTINEL) {
            this.processedFlushes += 1;
            frames = audioStream.flush();
          } else {
            const frame = ev as AudioFrame;
            if (!assemblyAIExternal) pushVADFrame(frame);
            frames = audioStream.write(new Int16Array(frame.data).buffer);
          }

          for (const frame of frames) {
            sendAudioFrame(frame);
          }
          if (
            ev === SpeechStream.FLUSH_SENTINEL &&
            assemblyAIExternal &&
            !vadStream &&
            this.processedFlushes !== this.finalFlush
          ) {
            sendSessionFinalize();
          }
        }

        for (const frame of audioStream.flush()) sendAudioFrame(frame);
        // A close in response to the final write is normal once it reaches the active socket.
        if (this.handoffId === undefined) inputEnded = true;
        sendSessionFinalize(() => {
          inputEnded = true;
          // Runs after every audio callback ahead of it, including a handoff replay.
          endVAD();
          scheduleFinalizationTimeout();
        });
      };

      const processVAD = async (stream: VADStream, signal: AbortSignal) => {
        // VADStream.next() does not support cancellation.
        const iterator = stream[Symbol.asyncIterator]();
        while (true) {
          const { result, isAborted } = await waitUntilAborted(iterator.next(), signal);
          if (isAborted) return;
          if (result.done) break;
          if (result.value.type !== VADEventType.END_OF_SPEECH) continue;
          if (this.activeWs?.readyState !== 1) return;
          try {
            (this.input as unknown as { put(value: STTWriterControl): void }).put({
              kind: 'finalize',
            });
          } catch {
            return;
          }
        }
      };

      const prepareReplacement = async (old: WebSocket, id: string, signal: AbortSignal) => {
        const probeTimeout = () =>
          Math.min(this.connOptions.timeoutMs, Math.max(1, handoffDeadline - Date.now()));
        try {
          old.send(JSON.stringify({ type: 'session.handoff.pause', handoff_id: id }));
          const candidate = await this.stt.connectWs(
            probeTimeout(),
            handoffOpts,
            [],
            id,
            this.extraHeaders,
          );
          if (signal.aborted) {
            candidate.close();
            return;
          }
          replacementWs = candidate;

          const replacementFailed = () => {
            if (replacementWs === candidate) abortOrTerminate();
          };
          const created = await new Promise<boolean>((resolve) => {
            let sawCreated = false;
            const timer = setTimeout(() => finish(false), probeTimeout());
            const finish = (ok: boolean) => {
              clearTimeout(timer);
              signal.removeEventListener('abort', onClose);
              candidate.off('message', onMessage);
              candidate.off('close', onClose);
              candidate.off('error', onClose);
              // Watch immediately for failures in the same batch as the ready event.
              if (ok) {
                candidate.on('error', replacementFailed);
                candidate.on('close', replacementFailed);
                candidate.on('message', replacementFailed);
                replacementMessageMonitor = replacementFailed;
              }
              resolve(ok);
            };
            const onMessage = (raw: RawData) => {
              try {
                const event = JSON.parse(raw.toString()) as { type: string; handoff_id?: string };
                if (event.type === 'session.created') {
                  sawCreated = true;
                  return;
                }
                if (event.type === 'session.handoff.ready' && event.handoff_id !== id) return;
                finish(sawCreated && event.type === 'session.handoff.ready');
              } catch {
                finish(false);
              }
            };
            const onClose = () => finish(false);
            signal.addEventListener('abort', onClose, { once: true });
            candidate.on('message', onMessage);
            candidate.once('close', onClose);
            candidate.once('error', onClose);
          });
          if (signal.aborted) return;
          if (!created) {
            abortOrTerminate();
            return;
          }
          old.send(JSON.stringify({ type: 'session.handoff.prepared', handoff_id: id }));
        } catch {
          if (!signal.aborted) abortOrTerminate();
        }
      };

      const recv = async (signal: AbortSignal) => {
        const serverEventStream = eventChannel.stream();
        const reader = serverEventStream.getReader();

        try {
          while (!this.closed && !signal.aborted) {
            const result = await reader.read();
            if (signal.aborted) return;
            if (result.done) return;
            // a retired socket's events queued behind the handoff acceptance
            const source = eventSources.get(result.value);
            if (source !== undefined && source !== this.activeWs) continue;

            const handoff = result.value as { type: string; handoff_id?: unknown };
            if (handoff.type === 'session.updated') {
              const ack = result.value as { success?: unknown };
              const update = this.pendingUpdates.shift();
              if (ack.success === true && update && this.connectedOptions) {
                this.connectedOptions = mergeSTTOptions(this.connectedOptions, update);
              } else {
                this.updateUncertain = true;
              }
              if (waitingForUpdateAcks && this.pendingUpdates.length === 0 && this.handoffId) {
                waitingForUpdateAcks = false;
                void eventChannel
                  .write({
                    type: 'session.handoff.barrier',
                    handoff_id: this.handoffId,
                  } as SttServerEvent)
                  .catch(abortOrTerminate);
              }
              continue;
            }
            if (
              handoff.type === 'session.handoff.request' &&
              typeof handoff.handoff_id === 'string' &&
              handoff.handoff_id &&
              this.requestedHandoffId === undefined &&
              !this.input.closed &&
              this.activeWs
            ) {
              if (this._pendingExtra !== undefined) {
                this.activeWs.send(
                  JSON.stringify({ type: 'session.handoff.abort', handoff_id: handoff.handoff_id }),
                );
                continue;
              }
              this.requestedHandoffId = handoff.handoff_id;
              handoffCompleting = false;
              handoffDeadline = Date.now() + 10_000;
              this.abortHandoff = () => {
                if (this.requestedHandoffId === undefined || !this.activeWs) return;
                if (handoffTimer) clearTimeout(handoffTimer);
                waitingForUpdateAcks = false;
                const socket = this.activeWs;
                try {
                  socket.send(
                    JSON.stringify({
                      type: 'session.handoff.abort',
                      handoff_id: this.requestedHandoffId,
                    }),
                  );
                } catch (error) {
                  socket.terminate();
                  throw error;
                }
                this.abortHandoff = undefined;
                this.requestedHandoffId = undefined;
                this.handoffId = undefined;
                closeReplacement();
                this.releaseHandoffWrites(this.activeWs);
                this.retryHandoffOpts = undefined;
              };
              handoffTimer = setTimeout(abortOrTerminate, 10_000);
              try {
                (this.input as unknown as { put(value: STTWriterControl): void }).put({
                  kind: 'handoff',
                  id: handoff.handoff_id,
                });
              } catch {
                this.abortHandoff();
              }
              continue;
            }
            if (
              handoff.type === 'session.handoff.abort' &&
              handoff.handoff_id === this.requestedHandoffId
            ) {
              if (handoffTimer) clearTimeout(handoffTimer);
              this.abortHandoff = undefined;
              this.requestedHandoffId = undefined;
              this.handoffId = undefined;
              waitingForUpdateAcks = false;
              closeReplacement();
              if (this.activeWs) {
                this.releaseHandoffWrites(this.activeWs);
                this.retryHandoffOpts = undefined;
              }
              continue;
            }
            if (
              handoff.type === 'session.handoff.barrier' &&
              this.handoffId !== undefined &&
              handoff.handoff_id === this.handoffId &&
              !replacementPreparation &&
              this.activeWs
            ) {
              if (this.pendingUpdates.length > 0) {
                waitingForUpdateAcks = true;
                continue;
              }
              if (this.updateUncertain) {
                this.abortHandoff?.();
                continue;
              }
              const requestedId = this.handoffId;
              handoffOpts = this.connectedOptions;
              this.retryHandoffOpts = handoffOpts;
              replacementPreparation = new AbortController();
              void prepareReplacement(this.activeWs, requestedId, replacementPreparation.signal);
              continue;
            }
            if (
              handoff.type === 'session.handoff.drained' &&
              !handoffCompleting &&
              handoff.handoff_id === this.handoffId &&
              this.activeWs
            ) {
              if (!replacementMessageMonitor || replacementWs?.readyState !== 1) {
                this.abortHandoff?.();
                continue;
              }
              this.activeWs.send(
                JSON.stringify({ type: 'session.handoff.complete', handoff_id: this.handoffId }),
              );
              handoffCompleting = true;
              continue;
            }
            if (
              handoff.type === 'session.handoff.accepted' &&
              handoffCompleting &&
              handoff.handoff_id === this.handoffId &&
              replacementWs &&
              this.activeWs
            ) {
              if (replacementWs.readyState !== 1) {
                this.abortHandoff?.();
                continue;
              }
              const old = this.activeWs;
              if (replacementMessageMonitor) {
                replacementWs.off('message', replacementMessageMonitor);
                replacementWs.off('close', replacementMessageMonitor);
                replacementWs.off('error', replacementMessageMonitor);
                replacementMessageMonitor = undefined;
              }
              try {
                old.send(
                  JSON.stringify({ type: 'session.handoff.switched', handoff_id: this.handoffId }),
                );
              } catch {
                // The replacement is ready even if the old socket closes before the metric acknowledgment.
              }
              this.activeWs = replacementWs;
              this.connectedOptions = handoffOpts;
              ws = replacementWs;
              replacementWs = undefined;
              replacementPreparation = undefined;
              attachSocket?.(this.activeWs);
              this.handoffAudioOffsetInS += this.connectionAudioDurationInS;
              this.connectionAudioDurationInS = 0;
              this.connectionProviderDurationInS = 0;
              this.connectionPadding = [];
              if (handoffTimer) clearTimeout(handoffTimer);
              this.abortHandoff = undefined;
              this.requestedHandoffId = undefined;
              this.handoffId = undefined;
              try {
                this.releaseHandoffWrites(this.activeWs);
              } finally {
                old.close();
              }
              this.retryHandoffOpts = undefined;
              continue;
            }

            // Parse broadly first; log only genuinely malformed messages.
            const parseResult = await sttServerEventSchema.safeParseAsync(result.value);
            if (!parseResult.success) {
              this.#logger.debug(
                { error: parseResult.error },
                'failed to parse STT server event; skipping it',
              );
              continue;
            }

            // Narrow to known event types; unknown types are silently skipped.
            const knownResult = sttKnownServerEventSchema.safeParse(parseResult.data);
            if (!knownResult.success) {
              continue;
            }

            const event = knownResult.data;

            switch (event.type) {
              case 'session.created':
                break;
              case 'session.finalized':
                break;
              case 'session.closed':
                if (!inputEnded && !sessionCloseSent) {
                  throw new APIStatusError({
                    message: 'LiveKit STT session closed before input ended',
                    options: { statusCode: -1, retryable: true },
                  });
                }
                sessionClosedReceived = true;
                finishFinalization();
                break;
              case 'start_of_speech':
                this.processStartOfSpeech();
                break;
              case 'interim_transcript':
                this.processTranscript(event, SpeechEventType.INTERIM_TRANSCRIPT);
                break;
              case 'final_transcript':
                this.processTranscript(event, SpeechEventType.FINAL_TRANSCRIPT);
                break;
              case 'preflight_transcript':
                this.processTranscript(event, SpeechEventType.PREFLIGHT_TRANSCRIPT);
                break;
              case 'error':
                this.#logger.error({ 'lk.pii.event': event }, 'received error from LiveKit STT');
                resourceCleanup();
                if (event.code === INACTIVITY_TIMEOUT_ERROR_CODE) {
                  throw new APIStatusError({
                    message: 'LiveKit STT returned an error',
                    options: {
                      statusCode: event.code,
                      body: { code: event.code },
                      retryable: false,
                    },
                  });
                }
                throw new APIStatusError({
                  message: `LiveKit Inference STT returned error: ${event.message}`,
                  options: {
                    statusCode: event.code ?? -1,
                    body: event,
                  },
                });
            }
          }
        } finally {
          reader.releaseLock();
          try {
            await serverEventStream.cancel();
          } catch (e) {
            this.#logger.debug({ error: e }, 'failed to cancel inference response stream');
          }
        }
      };

      const consumedOptions = this.consumedOptions();
      let dialOptions = this.retryHandoffOpts ?? consumedOptions ?? this.opts;
      const pendingExtra = this.retryHandoffOpts ? undefined : this._pendingExtra;
      if (pendingExtra !== undefined) {
        const update = { modelOptions: pendingExtra as STTOptions<TModel> };
        this.opts = mergeSTTOptions(this.opts, update);
        dialOptions = mergeSTTOptions(dialOptions, update);
      }
      try {
        ws = await this.stt.connectWs(
          this.connOptions.timeoutMs,
          dialOptions,
          [],
          undefined,
          this.extraHeaders,
        );
        // An abort that landed during connectWs has no listener yet: close the socket in cleanup.
        if (this.abortController.signal.aborted) break;
        this.activeWs = ws;
        this.connectedOptions = dialOptions;
        if (this._pendingExtra === pendingExtra) this._pendingExtra = undefined;
        this.pendingUpdates = [];
        this.updateUncertain = false;
        vadStream = vad?.stream() ?? null;
        vadInputOpen = vadStream !== null;
        this.feedExternalVAD = pushVADFrame;
        if (this.retryHandoffOpts) {
          this.releaseHandoffWrites(ws);
          this.retryHandoffOpts = undefined;
        }

        // Use a per-connection controller so reconnect loops don't inherit a permanently-aborted signal.
        const connController = new AbortController();
        const onStreamAbort = () => connController.abort();
        this.abortController.signal.addEventListener('abort', onStreamAbort);
        connController.signal.addEventListener('abort', () => vadReader.abort(), { once: true });

        const sendTask = Task.from(({ signal }) => send(signal), connController);
        const wsListenerTask = Task.from(
          ({ signal }) => createWsListener(ws!, signal),
          connController,
        );
        const recvTask = Task.from(({ signal }) => recv(signal), connController);
        const activeVADStream = vadStream;
        const vadTask = activeVADStream
          ? Task.from(({ signal }) => processVAD(activeVADStream, signal), vadReader)
          : undefined;

        try {
          const taskResults = [sendTask.result, wsListenerTask.result, recvTask.result];
          if (vadTask) taskResults.push(vadTask.result);

          await ThrowsPromise.all(taskResults);
          break;
        } finally {
          connController.abort();
          this.abortController.signal.removeEventListener('abort', onStreamAbort);
          this.activeWs = undefined;
          // Audio retained for a retry replays into the next attempt's detector, not this one.
          vadInputOpen = false;
          vadStream?.close();
          const tasks = [sendTask, wsListenerTask, recvTask];
          if (vadTask) tasks.push(vadTask);
          await cancelAndWait(tasks, DEFAULT_CANCEL_TIMEOUT);
          resourceCleanup();
        }

        if (this.abortController.signal.aborted) break;
      } finally {
        // Ensure cleanup even if connectWs throws
        this.activeWs = undefined;
        resourceCleanup();
      }
    }
  }

  /** Onset reported by a provider that detects it server-side (e.g. Cartesia Ink-2).
   *
   * Without this the first transcript has to stand in for onset, which lands about
   * 800ms late because it waits for a word to be decoded.
   */
  private processStartOfSpeech(): void {
    if (this.queue.closed) return;
    if (this.speaking) return;
    this.speaking = true;
    this.queue.put({ type: SpeechEventType.START_OF_SPEECH });
  }

  private sessionTime(providerTimeInS: number): number {
    let paddingInS = 0;
    for (const [startInS, durationInS] of this.connectionPadding) {
      if (providerTimeInS <= startInS) break;
      paddingInS += Math.min(durationInS, providerTimeInS - startInS);
    }
    return this.startTimeOffset + this.handoffAudioOffsetInS + providerTimeInS - paddingInS;
  }

  private processTranscript(data: SttTranscriptEvent, eventType: SpeechEventType) {
    // Check if queue is closed to avoid race condition during disconnect
    if (this.queue.closed) return;

    const requestId = data.session_id || this.requestId;
    const text = data.transcript;
    const language = normalizeLanguage(data.language || this.opts.language || 'en');

    if (!text && eventType !== SpeechEventType.FINAL_TRANSCRIPT) return;

    try {
      this.processStartOfSpeech();

      // The gateway carries provider-specific data on the `extra` field
      // of the transcript message. We surface it on SpeechData.metadata.
      const extra = data.extra;
      const metadata =
        extra &&
        typeof extra === 'object' &&
        !Array.isArray(extra) &&
        Object.keys(extra as Record<string, unknown>).length > 0
          ? (extra as Record<string, unknown>)
          : undefined;

      const speechData: SpeechData = {
        language,
        startTime: this.sessionTime(data.start),
        endTime: this.sessionTime(data.start + data.duration),
        confidence: data.confidence,
        text,
        speakerId: data.speaker_id ?? undefined,
        words: data.words.map(
          (word): TimedString =>
            createTimedString({
              text: word.word,
              startTime: this.sessionTime(word.start),
              endTime: this.sessionTime(word.end),
              startTimeOffset: this.startTimeOffset + this.handoffAudioOffsetInS,
              confidence: word.confidence,
              speakerId: word.speaker_id ?? undefined,
            }),
        ),
        metadata,
      };

      if (eventType === SpeechEventType.FINAL_TRANSCRIPT) {
        if (this.speechDuration > 0) {
          this.queue.put({
            type: SpeechEventType.RECOGNITION_USAGE,
            requestId,
            recognitionUsage: { audioDuration: this.speechDuration },
          });
          this.speechDuration = 0;
        }

        this.queue.put({
          type: SpeechEventType.FINAL_TRANSCRIPT,
          requestId,
          alternatives: [speechData],
        });

        if (this.speaking) {
          this.speaking = false;
          this.queue.put({ type: SpeechEventType.END_OF_SPEECH });
          this.onEndOfSpeech();
        }
      } else {
        this.queue.put({
          type: eventType,
          requestId,
          alternatives: [speechData],
        });
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('Queue is closed')) {
        this.#logger.debug({ error: e }, 'discarded transcript during disconnect');
      } else {
        this.#logger.error({ err: e }, 'error putting transcript to queue');
      }
    }
  }
}
