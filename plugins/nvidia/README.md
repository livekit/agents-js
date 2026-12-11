<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# NVIDIA plugin for LiveKit Agents

Support for [NVIDIA Riva](https://developer.nvidia.com/riva) speech AI services in LiveKit Agents.

## Installation

```bash
pnpm add @livekit/agents-plugin-nvidia
```

## Prerequisites

Use an NVIDIA API key through `NVIDIA_API_KEY`, supply `metadataCallback` for custom
authentication, or connect to a self-hosted
[NIM](https://developer.nvidia.com/nim) server with `useSsl: false`.

## Usage

```typescript
import * as nvidia from '@livekit/agents-plugin-nvidia';

const stt = new nvidia.STT();
const tts = new nvidia.TTS();
```

For a local NIM deployment, pass its gRPC address to `server` and disable SSL.

TTS reuses pooled gRPC channels. The last session using a provider releases its idle
channels; active synthesis finishes before its channel closes. STT releases its channel
after each recognition attempt. For standalone use, call `close()` after all streams finish.

TTS keeps one logical audio segment per stream. `flush()` sends pending text;
`endInput()` ends the segment. A failed sentence is logged and skipped so later
sentences can still play. If every sentence fails, the stream emits a nonrecoverable
error so a fallback provider can take over. `synthesize()` sends one request per
sentence of the complete text. It retries only when no audio was produced, and never
retries a request rejected for bad input or credentials.

STT reconnects after transport failures and unexpected server closure. Audio already
sent to the failed connection is not replayed. An utterance open when a connection
fails stays open until the next connection's final transcript ends it. Word timestamps
remain on the stream clock, and usage metrics count the audio sent on each connection.

Transcripts include word-level timestamps. Set `enableDiarization: true` with a
Sortformer-based model, such as the default model, to label final transcripts with a
speaker ID (`S<tag>`). Each word also carries its own speaker ID, so mixed-speaker
transcripts keep word-level attribution. `maxSpeakerCount` limits the number of speakers.

Built-in `apiKey` and `functionId` metadata is sent only over TLS, matching the Python
Riva client.

## Custom gRPC metadata

Both STT and TTS accept an async `metadataCallback` for endpoints with custom
authentication or routing headers. It returns the metadata as an object of header
names and string values. For example, SAP AI Core uses `authorization`,
`deployment-id`, and `ai-resource-group` metadata.

The application resolves the deployment endpoints and IDs and supplies `getToken()`,
an async function that returns a valid cached OAuth access token and renews it when
needed. Replace the example hosts, deployment IDs, and resource group with your
deployment settings. Pass `server` as `host:port` from the deployment URL, omitting
the HTTPS scheme and path, and enable TLS with `useSsl: true`.

```typescript
import * as nvidia from '@livekit/agents-plugin-nvidia';

// getToken() is supplied by your application's OAuth token cache.
function metadataFor(deploymentId: string) {
  return async (signal: AbortSignal) => ({
    authorization: `Bearer ${await getToken(signal)}`,
    'deployment-id': deploymentId,
    'ai-resource-group': 'default',
  });
}

const stt = new nvidia.STT({
  server: 'your-stt-grpc-host:443',
  useSsl: true,
  model: '',
  metadataCallback: metadataFor('your-stt-deployment-id'),
});

const tts = new nvidia.TTS({
  server: 'your-tts-grpc-host:443',
  useSsl: true,
  metadataCallback: metadataFor('your-tts-deployment-id'),
});
```

The callback supplies the complete outgoing metadata. When it is configured, an
NVIDIA API key is not required and the plugin does not add its default
`authorization` or `function-id` headers. The callback runs with TLS and with
`useSsl: false`.

The plugin calls the callback before every new gRPC call: each STT connection
attempt, each TTS sentence request, and model and voice discovery. Metadata is
sent when a streaming call starts; it does not change for audio within that call.
Token caching and renewal remain with the application.

Each wait for the callback has a deadline: `connOptions.timeoutMs` for STT and TTS
streams, and the SDK default timeout for discovery. The `signal` aborts when the
deadline passes or the stream is closed. The plugin then stops waiting, even if the
callback ignores the signal. A failed or timed-out callback is a retryable
connection error. To control retries, throw an `APIError` from `@livekit/agents`
with `retryable` set. For TTS, a callback failure skips only that sentence, like
any other failed sentence.

## Protocol definitions

NVIDIA does not publish a Node.js Riva client. This plugin calls the Riva gRPC API
directly. `@grpc/proto-loader` loads the protocol files at runtime; there is no
code-generation step.

The files in `proto/riva/proto/` are trimmed copies of NVIDIA's MIT-licensed definitions
from [`nvidia-riva/common`](https://github.com/nvidia-riva/common). They keep only the
messages, fields and RPCs this plugin uses. The field numbers match
`nvidia-riva-client` 2.16.0, the client used by the Python plugin.

To use a new Riva field:

1. Copy the field from the upstream `.proto` file. Keep its field number exactly.
2. Add the field to the matching type in `src/proto.ts`.

A wrong field number does not cause an error. The server ignores the field or reads it
as a different field.
