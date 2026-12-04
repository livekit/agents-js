<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# NVIDIA plugin for LiveKit Agents

Support for [NVIDIA Riva](https://developer.nvidia.com/riva) speech AI services in LiveKit Agents.

## Installation

```bash
pnpm add @livekit/agents-plugin-nvidia "@grpc/grpc-js@1.14.6"
```

`@grpc/grpc-js` is a peer dependency supplied by the application. Declare it
directly so your application can import `Metadata` and share the gRPC runtime
with the plugin.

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

Both STT and TTS accept an async `metadataCallback` returning `grpc.Metadata` for
endpoints with custom authentication or routing headers. For example, SAP AI Core
uses `authorization`, `deployment-id`, and `ai-resource-group` metadata.

The application resolves the deployment endpoints and IDs and supplies `getToken()`,
an async function that returns a valid cached OAuth access token and renews it when
needed. Replace the example hosts, deployment IDs, and resource group with your
deployment settings. Pass `server` as `host:port` from the deployment URL, omitting
the HTTPS scheme and path, and enable TLS with `useSsl: true`.

```typescript
import { Metadata } from '@grpc/grpc-js';
import * as nvidia from '@livekit/agents-plugin-nvidia';

// getToken() is supplied by your application's OAuth token cache.
async function metadataFor(deploymentId: string): Promise<Metadata> {
  const metadata = new Metadata();
  metadata.set('authorization', `Bearer ${await getToken()}`);
  metadata.set('deployment-id', deploymentId);
  metadata.set('ai-resource-group', 'default');
  return metadata;
}

const stt = new nvidia.STT({
  server: 'your-stt-grpc-host:443',
  useSsl: true,
  model: '',
  metadataCallback: () => metadataFor('your-stt-deployment-id'),
});

const tts = new nvidia.TTS({
  server: 'your-tts-grpc-host:443',
  useSsl: true,
  metadataCallback: () => metadataFor('your-tts-deployment-id'),
});
```

The callback supplies the complete outgoing metadata. When it is configured, an
NVIDIA API key is not required and the plugin does not add its default
`authorization` or `function-id` headers.

The plugin awaits the callback before every new gRPC call, including STT
reconnections, model and voice discovery, and each TTS sentence request. Metadata
is supplied when a streaming RPC starts; it is not updated for individual audio
chunks within that RPC. Token caching and renewal remain with the application.

When constructing `Metadata`, the application and plugin must share the same
installed copy of `@grpc/grpc-js`. Align and deduplicate this dependency so both
use the same `Metadata` constructor; matching versions alone does not guarantee
that separately loaded copies share the same class.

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
