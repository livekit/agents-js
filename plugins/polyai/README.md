<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# PolyAI plugin for LiveKit Agents

Use [PolyAI](https://poly.ai)'s Dialog-RSN-1 as the realtime model of a LiveKit Agents session.
Dialog-RSN-1 hears the caller, confirms when their turn is over, calls tools, and writes the reply.
PolyAI's realtime API speaks the reply or streams it as text for a TTS plugin.

See the [Dialog-RSN-1 overview](https://docs.poly.ai/dialog-rsn-1/overview), the
[realtime API reference](https://docs.poly.ai/dialog-rsn-1/reference), and the
[LiveKit documentation](https://docs.livekit.io/agents/models/realtime/polyai/).

## Installation

```bash
pnpm add @livekit/agents-plugin-polyai
```

## Prerequisites

Set `POLY_API_KEY` to a Dialog-RSN-1 API key from [studio.poly.ai](https://studio.poly.ai). A key
from a regional Studio only works on that region's host; set `DIALOG_REALTIME_URL`, for example
`wss://api.us.poly.ai/v1/realtime` for `studio.us.poly.ai`.

## Usage

```ts
import { voice } from '@livekit/agents';
import * as polyai from '@livekit/agents-plugin-polyai';

const session = new voice.AgentSession({
  llm: new polyai.RealtimeModel({
    knowledge: [{ name: 'Opening hours', content: 'Saturday 10am to 4pm.' }],
    firstMessage: 'Thanks for calling Larkspur Bikes, this is Ivy. How can I help?',
  }),
});

await session.start({
  agent: new voice.Agent({ instructions: 'You are Ivy, at Larkspur Bikes.' }),
  room: ctx.room,
});
```

The API speaks the reply, so the session needs no TTS plugin. Talking over the agent interrupts
it. `firstMessage` is said word for word as soon as the session is configured, so do not also call
`generateReply()` to greet. To use your own TTS plugin, pass `modalities: ['text']` and configure
`tts` on `AgentSession`.

## PolyAI options

| Option             | What it does                                                         |
| ------------------ | -------------------------------------------------------------------- |
| `voice`            | A Cartesia voice ID. Unset, the deployment's default voice speaks.   |
| `knowledge`        | Topics the model answers from, sent as `poly_knowledge`.             |
| `responseLanguage` | The answer language as an ISO 639 tag, such as `es` or `pt-BR`.      |
| `firstMessage`     | What the assistant says first, word for word.                        |
| `spokenArguments`  | Per tool, one string argument spoken while the tool runs.            |
| `toolSpeech`       | Per tool, `none` for silence or `required` for a line on every call. |

## Cited topics

Each `response.done` can carry `poly_cited_topics` and `poly_out_of_domain`. These fields are
available unchanged on the realtime session's `openai_server_event_received` event.

## Limits

Dialog-RSN-1 takes tools and `toolChoice` on the session, not on a single reply. Per-reply tools
and tool choice still work through `AgentSession`, which temporarily updates the session. Only
`auto` is accepted by the API. `none` hides tools until the choice changes; `required` and a named
tool are treated as `auto` with a warning. A tool can use `toolSpeech` or a spoken argument, not
both. Turn timing is not tunable: only `create_response` is read, and
`interrupt_response: false` is rejected when the model is created.
