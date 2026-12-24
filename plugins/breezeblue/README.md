<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# BreezeBlue TTS plugin for LiveKit Agents

Send text to [Breeze TTS 2.6](https://docs.breezeblue.ai/guides/bidirectional-text-to-speech)
as your agent generates it and play speech as it arrives. The plugin excludes
synthesized turns from Breeze's user-facing history.

## Quickstart

```sh
pnpm add @livekit/agents-plugin-breezeblue
```

Set `BREEZE_API_KEY` to your [Breeze API key](https://breezeblue.ai/app/developer/api-keys)
and pass a saved voice ID.

```ts
import { voice } from '@livekit/agents';
import * as breezeblue from '@livekit/agents-plugin-breezeblue';

const session = new voice.AgentSession({
  tts: new breezeblue.TTS({ voice: 'your-breeze-voice-id' }),
});
```

## Voice and model

- `model` defaults to `breeze-tts-2.6`. Use a model that supports bidirectional streaming.
- Set `language` to provide a language hint such as `en`.
- Omit `instructions` to keep the saved voice's style. Set it to guide delivery.
- Use `voiceSettings` to adjust `speed` and `volume`.

Call `tts.updateOptions({ voice, instructions })` to change the voice or style for
subsequent requests. Pass `instructions: ''` to clear the style.
