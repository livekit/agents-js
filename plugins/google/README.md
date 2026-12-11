<!--
SPDX-FileCopyrightText: 2025 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# LiveKit Agents Google Plugin

This plugin provides Google Gemini LLM and decisions support for LiveKit Node Agents using the new unified `@google/genai` SDK.

## Installation

The Google plugin requires Node.js 22 or later.

```bash
npm install @livekit/agents-plugin-google
```

## Usage

### Basic Setup

```typescript
import { LLM } from '@livekit/agents-plugin-google';

// Using Google AI Studio (API Key)
const llm = new LLM({
  model: 'gemini-1.5-flash',
  apiKey: 'your-api-key', // or set GOOGLE_API_KEY env var
});

// Using Vertex AI
const llm = new LLM({
  model: 'gemini-1.5-pro',
  vertexai: true,
  project: 'your-project-id', // or set GOOGLE_CLOUD_PROJECT env var
  location: 'us-central1', // or set GOOGLE_CLOUD_LOCATION env var
});
```

To use the Gemini realtime model or TTS (TTS is Beta)

```typescript
import * as google from '@livekit/agents-plugin-google';

const realtimeModel = new google.realtime.RealtimeModel({
  model: 'gemini-2.5-flash-native-audio-preview-12-2025',
})
const geminiTTS = new google.beta.TTS(),
```

### Live API model support

LiveKit supports the Gemini Live API through both the Gemini Developer API and Vertex AI. Model availability and behavior differ between APIs. Some models, such as `gemini-3.8-live`, are available on both.

For model/API pairs that appear incompatible, the plugin logs a warning and lets the API decide whether the model is available.

On the Gemini Developer API, `gemini-3.8-live` does not support `thinkingConfig.thinkingLevel`. Use `gemini-3.8-live-extended-thinking` for configurable thinking.

References:

- [Gemini API Models](https://ai.google.dev/gemini-api/docs/models)
- [Gemini Live API thinking](https://ai.google.dev/gemini-api/docs/live-api/thinking)
- [Vertex Live API](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api)

### Live Avatar

On Vertex AI, `gemini-3.8-live` can render lip-synced talking-head video with its speech.
Set `avatarConfig` on `RealtimeModel` and publish the rendered stream with `AvatarSession`:

```typescript
import { voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';

const model = new google.realtime.RealtimeModel({
  model: 'gemini-3.8-live',
  vertexai: true,
  avatarConfig: { avatarName: 'Kira' },
});
const session = new voice.AgentSession({ llm: model });
const avatar = new google.realtime.AvatarSession(model);
await avatar.start(session, ctx.room);
await session.start({ agent: new MyAgent(), room: ctx.room });
```

The agent participant publishes the avatar as a camera track and a microphone track. One avatar
is supported per `RealtimeModel`. Decoding requires a video-capable `ffmpeg` executable on
`PATH`; set `LIVEKIT_FFMPEG_PATH` to use another executable.

Known limits follow from publishing Gemini's continuous stream as it arrives:

- Start the avatar before the session. If the session starts first, its own room audio track stays
  published and silent next to the avatar's. To use that order, disable the session's room audio
  output.
- The avatar goes quiet when a reply is interrupted or session audio output is disabled, but a
  reply held back or dropped elsewhere in the voice pipeline may still be heard.
- Speech not rendered by Gemini, such as `session.say()` through a TTS model, is mixed into the
  avatar audio track but is not lip-synced.
- Every agent in the session must use the avatar's `RealtimeModel`; after a handoff to another
  model, no stream exists to carry scripted speech.
- The avatar appears after the decoder has probed the beginning of each connection's stream.

Closing the avatar restores the session's previous audio output. A reply playing at that moment is
cut off, while speech queued behind it uses the restored output.

- [Configure Live Avatars](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/configure-live-avatars)

### Environment Variables

- `GOOGLE_API_KEY` or `GOOGLE_GENAI_API_KEY`: Your Google AI Studio API key
- `GOOGLE_GENAI_USE_VERTEXAI`: Set to `true` or `1` to enable Vertex AI
- `GOOGLE_CLOUD_PROJECT`: Your Google Cloud project ID (for Vertex AI)
- `GOOGLE_CLOUD_LOCATION`: Your preferred location (default: `us-central1`)

### Supported Models

- `gemini-4-live` - Gemini Live model with in-session instruction and tool updates
- `gemini-1.5-pro` - Most capable model
- `gemini-1.5-flash` - Fast and efficient
- `gemini-1.5-flash-8b` - Ultra-fast lightweight model
- `gemini-2.0-flash-exp` - Latest experimental model
- And more (see models.ts for full list)

### Thinking Configuration

- `thinkingConfig` is model-specific.
- Gemini 3.1 live models use `thinkingLevel` such as `minimal`, `low`, `medium`, and `high`.
- Gemini 2.5 live models use `thinkingBudget`.

### Advanced Configuration

```typescript
const llm = new LLM({
  model: 'gemini-1.5-pro',
  temperature: 0.7,
  maxOutputTokens: 2048,
  topP: 0.8,
  topK: 40,
  toolChoice: 'auto',
});
```

## Authentication

### Google AI Studio

Set your API key via environment variable or constructor option:

```bash
export GOOGLE_API_KEY=your-api-key
```

### Vertex AI

For Vertex AI, ensure you have:

1. Google Cloud CLI installed and authenticated
2. Vertex AI API enabled in your project
3. Proper authentication configured (Application Default Credentials)

```bash
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT=your-project-id
export GOOGLE_GENAI_USE_VERTEXAI=true
```

## License

Apache 2.0
