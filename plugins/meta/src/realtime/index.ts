// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { inference } from '@livekit/agents';

export * from '@livekit/agents/llm/meta_realtime';
export { DEFAULT_MODEL, DEFAULT_URL } from '@livekit/agents/llm/meta_realtime/api_proto';
export type { TurnDetection, Voice } from '@livekit/agents/llm/meta_realtime/api_proto';
export type { Delegation } from '@livekit/agents/llm/meta_realtime/realtime_model';

/** Muse Realtime Voice served through LiveKit Inference. */
export const InferenceRealtimeModel = inference.MetaRealtimeModel;
