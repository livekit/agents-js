<!-- SPDX-FileCopyrightText: 2026 LiveKit, Inc. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Giggy TTS contribution for LiveKit Node Agents

Unreleased local contribution. This package is private to prevent accidental publication
under LiveKit's namespace. Upstream review, acceptance and release are separate steps.
It is not available from npm, LiveKit Inference or Agent Builder.

After building the source contribution, configure its exported `TTS` in an existing
`AgentSession`, using `GIGGY_API_KEY` and `GIGGY_VOICE_ID` or explicit constructor options.

```typescript
import { TTS } from '@livekit/agents-plugin-giggy';

const tts = new TTS({ voice: process.env.GIGGY_VOICE_ID });
// Supply tts to your existing AgentSession configuration.
```

The provider sends complete text once to `https://api.giggy.ai/v1/audio/speech`,
with `model=giggyspeech`, and progressively emits signed PCM16 little-endian,
24 kHz mono audio. Speed is 0.25–4 inclusive. Incremental text input and aligned
transcripts are unsupported; `streaming=false` describes the input capability.
AgentSession's standard TTS stream adapter may segment text into complete requests.
This is not a transport fallback. This contribution exports TTS only; it makes no
claim of Node STT plugin support. The existing Python plugin includes STT separately.

Synthesis uses paid Streaming admission. Automatic retries are disabled even if
requested by the caller. Redirects are rejected without forwarding credentials.
Errors do not expose provider response bodies or underlying request credentials.
Empty audio, incorrect content types and incomplete PCM samples are rejected.

`APIConnectOptions.timeoutMs` bounds headers and each idle body read, not the total
utterance. `stream.close()` aborts its request; `await tts.close()` aborts and drains
all active requests and rejects new synthesis. A caller abort signal is honored,
including when already aborted. Native fetch owns its HTTP connections; no caller
session, transport or framework configuration is mutated.

Offline tests use loopback HTTP fixtures only. They do not establish production
latency, live-room behavior, upstream acceptance or public package availability.
No credentials or paid service calls are required for those tests.
