# ICOSIA (ICO-1) plugin for LiveKit Agents

Attach an [ICOSIA](https://icosia.ai) ICO-1 real-time interactive avatar to a LiveKit voice agent. The avatar joins your LiveKit room directly via BYO LiveKit output, streams resampled 24 kHz PCM16 speech audio over the `icosia.v1` control WebSocket, and supports real-time gestures, product showcases, conversational listening states, and speech interruption.

- Website: <https://icosia.ai>
- Documentation: <https://developers.icosia.ai>
- API Keys: <https://console.icosia.ai/platform/keys>

## Installation

```bash
npm install @livekit/agents-plugin-icosia
```

## Pre-requisites

You'll need an ICOSIA API key (set as `ICOSIA_API_KEY`) and LiveKit room credentials (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`).

## Usage

```typescript
import { voice } from '@livekit/agents';
import * as icosia from '@livekit/agents-plugin-icosia';

const session = new voice.AgentSession(/* ... */);
const avatar = new icosia.AvatarSession({
  avatarId: 'av_your_avatar_id', // optional: defaults to the first ready avatar
  quality: '720p',
});

await avatar.start(session, ctx.room); // before session.start()
await session.start({ agent: new Agent(/* ... */), room: ctx.room });

// Optional mid-session director controls:
await avatar.setState('listening');
await avatar.perform({ presets: ['wave'], text: 'smile warmly' });
await avatar.showcaseProduct('pr_your_product_id');
```

## Parameters

| Parameter                   | Default                | Description                                                                |
| --------------------------- | ---------------------- | -------------------------------------------------------------------------- |
| `avatarId`                  | First `ready` avatar   | ICOSIA avatar ID (`av_...`).                                               |
| `apiKey`                    | `ICOSIA_API_KEY`       | ICOSIA API key.                                                            |
| `baseUrl`                   | `https://api.icosia.ai` | Override the ICOSIA REST API base URL (`ICOSIA_BASE_URL`).                |
| `quality`                   | `"720p"`               | Output video quality (`"720p"` or `"1080p"`).                              |
| `profile`                   | `"interactive_stream"` | Rendering pipeline profile (`"interactive_stream"` or `"buffered_timeline"`). |
| `idleMode`                  | `"silent_listen"`      | Idle behavior (`"silent_listen"` or `"script_loop"`).                      |
| `avatarParticipantIdentity` | `"ico-avatar"`         | LiveKit participant identity used by the avatar.                           |
| `avatarParticipantName`     | `"ICOSIA Avatar"`      | LiveKit participant display name used by the avatar.                       |
| `keepaliveIntervalMs`       | `20000`                | Session keepalive interval in milliseconds (`0` disables keepalive).       |
