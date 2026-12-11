<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# VLM Run plugin for LiveKit Agents

Vision-language models from the [VLM Run gateway](https://docs.vlm.run/gateway/introduction)
through its OpenAI-compatible chat completions API, plus typed probability, choice, and score
decisions through [System One](https://docs.vlm.run/gateway/system-one).

## Installation

```bash
pnpm add @livekit/agents-plugin-vlmrun
```

Set `VLMRUN_API_KEY` from [app.vlm.run](https://app.vlm.run). Set
`VLMRUN_GATEWAY_BASE_URL` (or `VLMRUN_GATEWAY_URL`) to use another gateway.

## Chat

```typescript
import { voice } from '@livekit/agents';
import { LLM } from '@livekit/agents-plugin-vlmrun';

const session = new voice.AgentSession({
  llm: new LLM({ model: 'qwen/qwen3.8-27b' }),
  stt,
  tts,
});
```

Images in the chat context, including camera `VideoFrame`s, are sent to the model. `AgentSession`
forwards live video only to realtime models, so add camera frames to the chat context when using
this chat-completions model. Tool calling works on `qwen/qwen3.8-27b` and the hosted provider
models (`google/gemini-*`, `moonshotai/kimi-k3`, `minimax/minimax-m3`, and `meta/muse-*`); hosted
provider models require a paid account. Sampling settings are sent only when set because the
gateway rejects settings unsupported by a model.

## Decisions

```typescript
import { llm } from '@livekit/agents';
import { DecisionModel } from '@livekit/agents-plugin-vlmrun';

const response = await new DecisionModel().evaluate({
  input: chatContext,
  decisions: {
    handoff: new llm.Probability('The caller requests a human.'),
    intent: new llm.Choice('What does the caller want?', {
      booking: 'Make a reservation',
      other: 'Anything else',
    }),
    frustration: new llm.Score('How frustrated is the caller?', ['Calm', 'Annoyed', 'Angry']),
  },
});
```

Decision input may also be a string, which is sent as-is. Each requested decision appears in
either `response.results` or `response.errors`; request failures and malformed responses throw.

Requests time out after 70 seconds by default, above the gateway's first-token deadline. Explicit
connection options passed to chat, decisions, or `AgentSession` are preserved. Configure
`AgentSession({ connOptions: ... })` or pass `connOptions` directly to `DecisionModel.evaluate()`
to change the timeout.

See the [LiveKit docs](https://docs.livekit.io/agents/models/llm/vlmrun/) for more.
