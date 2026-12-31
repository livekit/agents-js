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

await ctx.connect(); // connect first so avatar.start() verifies the avatar joins the room
await avatar.start(session, ctx.room); // before session.start()
await session.start({ agent: new Agent(/* ... */), room: ctx.room });

// Optional mid-session director controls:
await avatar.setState('listening');
await avatar.perform({ presets: ['wave'], text: 'smile warmly' });
await avatar.showcaseProduct('pr_your_product_id');
```

## Parameters

| Parameter                   | Default                 | Description                                                                                            |
| --------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `avatarId`                  | First `ready` avatar    | ICOSIA avatar ID (`av_...`).                                                                           |
| `apiKey`                    | `ICOSIA_API_KEY`        | ICOSIA API key.                                                                                        |
| `baseUrl`                   | `https://api.icosia.ai` | Override the ICOSIA REST API base URL (`ICOSIA_BASE_URL`).                                             |
| `quality`                   | `"720p"`                | Output video quality (`"720p"` or `"1080p"`).                                                          |
| `profile`                   | `"interactive_stream"`  | Rendering pipeline profile (`"interactive_stream"` or `"buffered_timeline"`).                          |
| `idleMode`                  | `"silent_listen"`       | Idle behavior (`"silent_listen"` or `"script_loop"`).                                                  |
| `avatarParticipantIdentity` | `"ico-avatar"`          | LiveKit participant identity used by the avatar.                                                       |
| `avatarParticipantName`     | `"ICOSIA Avatar"`       | LiveKit participant display name used by the avatar.                                                   |
| `keepaliveIntervalMs`       | `20000`                 | Session keepalive interval in milliseconds (`0` disables keepalive).                                   |
| `joinTimeoutMs`             | `15000`                 | Maximum time in milliseconds to wait for the avatar participant to join and publish video after ready. |

## Startup room-join verification

When `room` is already connected during `avatar.start()` (for example after `await ctx.connect()` or after `session.start()`), `avatar.start()` waits up to `joinTimeoutMs` after `session.ready` for the newly started avatar participant to join the LiveKit room and publish its video track before binding `session.output.audio`. Any preexisting participant with the same identity is ignored. If the avatar does not join in time (for example because the LiveKit URL is unreachable), `avatar.start()` throws `IcosiaError`, leaves the original audio output untouched, and deletes the remote ICOSIA session.

If `room` is not connected yet when `avatar.start()` is called (for example when relying on `session.start()` to connect the room), `avatar.start()` does not block on room connection; once the room connects, it watches for the avatar participant to join and publish video within `joinTimeoutMs` and falls back to room audio if it never arrives.

## Playback timing and fallback behavior

Playback timing (`playbackStarted`, played position, remaining playout duration, and reconnect/drain/interrupt estimates) is anchored to ICOSIA's `command.on_air` event rather than when audio frames are first uploaded, with a 0.5 s tail margin (plus an extra ~3 s rendering-window margin on disconnect when `audio.end` was not yet delivered) to avoid audio overlap. Before `command.on_air` arrives, `AvatarSession` estimates the on-air start from the maximum of recent local open-to-`on_air` measurements—or `command.accepted` timestamp plus the maximum of recent `latency_s` values once `command.accepted` has arrived—defaulting to 5 s when no `on_air` has been observed yet. Interruptions before the avatar starts speaking report `playbackPosition: 0` without emitting `playbackStarted`, and `command.done` events with `interrupted: true`, `success: false`, or a non-empty `code` are completed as interrupted. Waiting for `command.done` scales with the estimated remaining playout duration plus `clipDoneTimeoutMs` headroom (30 s by default) so long utterances are not truncated.

While the ICOSIA control WebSocket is reconnecting after an unexpected drop:

- If no reply is currently speaking, `AvatarSession` temporarily routes new replies to room audio (restoring a user-configured `session.output.audio` if set before `avatar.start()`, or otherwise asking `RoomIO` for a fallback participant audio track when `outputOptions.audioEnabled` is enabled) without emitting an `error` event.
- If a reply is already mid-speech (before `flush()` / `audio.end`), remaining frames wait up to `max(1s, estimated remaining playout from on_air + 0.5s margin)` (with a finite ceiling) for reconnect so they do not overlap with audio still playing on ICOSIA; if reconnect completes in time, the clip is reopened with `when: "queue"` on the new connection, otherwise playback switches to room audio without dropping the waiting frame.
- If a reply was already flushed and `audio.end` was delivered before the disconnect, `AvatarSession` waits for the estimated remaining playback duration from `on_air` (plus 0.5 s margin, with a finite ceiling) and completes that utterance normally (`interrupted: false`), delaying the next reply until it finishes.
- If the user interrupts while the control WebSocket is disconnected and previously sent audio is still estimated to be playing on ICOSIA, the interrupt is replayed once after reconnect before any new clip starts.
- Once reconnect succeeds, `AvatarSession` waits for any in-flight room audio reply to finish and then routes subsequent replies back to the avatar.

If the ICOSIA control WebSocket disconnects permanently (or exhausts reconnect attempts) or the avatar participant leaves the LiveKit room unexpectedly, `AvatarSession` detaches the avatar sink and falls back permanently without interrupting an in-flight room audio reply:

- When the control WebSocket disconnects permanently while the avatar participant is still in the room and estimated to be playing previously sent audio, `AvatarSession` emits the `error` event once immediately, keeps REST keepalives running, waits for the estimated remaining avatar playout (releasing immediately on interruption, `aclose()`, session close, or avatar participant departure), then switches to room audio for any remaining/subsequent content and deletes the remote ICOSIA session. When idle or when the avatar participant leaves the room, teardown and fallback happen immediately.

- If `session.output.audio` was already set before `avatar.start()`, that user-configured output is restored.
- Otherwise, when `AgentSession` is running with `RoomIO` and room audio output is enabled, `RoomIO` publishes a fallback participant audio track while keeping existing wrappers (such as transcription synchronization and recording) intact.
- If `RoomIO` `outputOptions.audioEnabled` is `false`, no room audio is published and `recoverable` is `false`.

When permanent fallback occurs, an `AvatarError` (with `recoverable` and `reason`: `"websocket_disconnected"` or `"participant_disconnected"`) is emitted once on `AvatarSession`'s `"error"` event and forwarded to `AgentSession`'s `Error` event.
