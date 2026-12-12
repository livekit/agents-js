<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Spero plugin for LiveKit Agents

The Agents Framework is designed for building realtime, programmable participants that run on
servers. Use it to create conversational, multi-modal voice agents that can see, hear, and
understand.

This package contains the [Spero](https://spero.audio) plugin, providing:

- **Streaming & batch Speech-to-Text (STT)** via `wss://api.spero.audio/v1/audio/stream` and
  `POST /v1/audio/transcriptions` ([Speech-to-Text docs](https://spero.audio/speech-to-text))
- **Streaming & file Text-to-Speech (TTS)** via `POST /v1/audio/speech`
  ([Text-to-Speech docs](https://spero.audio/text-to-speech))

Refer to the [Spero documentation](https://spero.audio/docs) and the
[LiveKit Agents documentation](https://docs.livekit.io/agents/overview/) for more information.

## Installation

```bash
pnpm add @livekit/agents-plugin-spero
```

## Usage

Set `SPERO_API_KEY` in your environment, or pass `apiKey` directly.

```typescript
import { voice } from '@livekit/agents';
import * as spero from '@livekit/agents-plugin-spero';

const session = new voice.AgentSession({
  stt: new spero.STT({
    model: 'odesa-1-pro',
    language: 'en',
  }),
  tts: new spero.TTS({
    model: 'spero-v1',
    voice: 'spero-f1',
  }),
  // ... llm, vad, etc.
});
```

### Models & Voices

- **STT models**: `odesa-1-pro` (default), `odesa-1-fast`, `odesa-1-mini`
- **TTS model**: `spero-v1` (default)
- **TTS voices**: `spero-f1` (female, US English, default) and `spero-m1` (male, US English)

### Zero Data Retention

Pass `zeroDataRetention: true` to `STT` or `TTS` to send the `X-Data-Retention: zero` header on
REST and WebSocket requests.
