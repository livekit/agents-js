<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Fish Audio plugin for LiveKit Agents

The Agents Framework is designed for building realtime, programmable
participants that run on servers. Use it to create conversational, multi-modal
voice agents that can see, hear, and understand.

This package contains the Fish Audio plugin, which allows for voice synthesis.
Refer to the [Fish Audio documentation](https://docs.fish.audio) for
information on how to use it.

The plugin uses the Fish Audio Live TTS WebSocket API for streaming synthesis,
and the HTTP `/v1/tts` endpoint for one-shot synthesis. Output is delivered as
raw 16-bit little-endian PCM (24 kHz by default).

See the [repository](https://github.com/livekit/agents-js) for more information
about the framework as a whole.

### Converse (Duplex API)

`fishaudio.realtime.ConverseModel` runs a conversation on Fish Audio's
[Duplex API](https://docs.fish.audio/features/duplex-api) with the Live 3 model.
Fish Audio listens, detects turns and interruptions, and speaks. The `llm` you
pass writes the replies, so instructions, chat context and tools work as with
any LLM:

```ts
import { voice } from '@livekit/agents';
import * as fishaudio from '@livekit/agents-plugin-fishaudio';

const session = new voice.AgentSession({
  llm: new fishaudio.realtime.ConverseModel({
    llm: 'google/gemma-4-31b-it',
  }),
});
```

No `stt`, `tts`, `vad` or turn detector is needed. Fish Audio decides what
interrupts the agent, and only the text the user heard is kept in the chat
context. Fish Audio also decides when the user's turn ends, so push-to-talk and
other manual turn-taking are not supported.

The agent speaks English unless you pass `language`, one of `en`, `zh`, `ja`,
`es`, `pt`, `fr`, `de` or `ko`. Tell the `llm` in its instructions to reply in
that language, and pick a `voice` that speaks it. The user is transcribed in
whatever language they speak.
