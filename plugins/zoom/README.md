<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Zoom plugin for LiveKit Agents

Support for [Zoom Voice Agent](https://developers.zoom.us/docs/ai-services/voice-agent/)
speech-to-speech (see [Voice Agent](#voice-agent-realtime) below) and
[Zoom Decisions](https://developers.zoom.us/docs/ai-services/decisions/), which evaluates
probability, choice, and score questions about a conversation in one batch.

## Installation

```bash
pnpm add @livekit/agents-plugin-zoom
```

## Pre-requisites

Create a Zoom AI Services API key at [zoom.ai](https://www.zoom.ai/) with the Voice Agent or
Decisions permission, then pass it directly or set `ZOOM_AI_API_KEY`.

## Voice Agent (realtime)

`realtime.RealtimeModel` runs a conversation on the
[Voice Agent API](https://developers.zoom.us/docs/ai-services/voice-agent/live-mode/). One
WebSocket carries the caller's audio in and the agent's speech, transcripts and function calls
back; Zoom runs recognition, the model and synthesis. Zoom detects turns and handles barge-in, so
no VAD, STT or TTS is needed:

```typescript
import { voice } from '@livekit/agents';
import * as zoom from '@livekit/agents-plugin-zoom';

const session = new voice.AgentSession({
  llm: new zoom.realtime.RealtimeModel({ voice: 'jenna' }),
});
await session.start({
  agent: new voice.Agent({ instructions: 'You are a friendly support agent.' }),
  room: ctx.room,
});
```

It can also be the model of a single agent in a multi-agent handoff
(`new voice.Agent({ llm: new zoom.realtime.RealtimeModel() })`).

Function tools work as with any model: Zoom asks for the call, the agent runs it, and the plugin
returns the result and asks for the follow-up reply.

To use your own OpenAI or Anthropic account for the conversation model, pass its key in
`providerHeaders`:

```typescript
new zoom.realtime.RealtimeModel({
  llmProvider: 'openai',
  model: '<provider-model-id>',
  providerHeaders: { 'X-Api-Key': '<your-openai-key>' },
  providerMetadata: { context_window: 1000000, max_output_tokens: 128000 },
});
```

### Voice Agent options

| Option               | Default                                               | Description                                                                                                                |
| -------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `voice`              | `'jenna'`                                             | `alex`, `ariel`, `ava`, `brooke`, `hazel`, `jenna`, `mark`, `reid`, `scott` (American English) or `tony` (British English) |
| `model`              | `'gemma-4'`                                           | Conversational model; with your own provider, one of its model IDs                                                         |
| `llmProvider`        | `'zoom'`                                              | `'zoom'`, `'openai'` or `'anthropic'`                                                                                      |
| `providerHeaders`    | none                                                  | Your provider's API key headers; required unless `llmProvider` is `'zoom'`                                                 |
| `providerMetadata`   | none                                                  | Your model's `context_window` and `max_output_tokens`                                                                      |
| `vocabulary`         | none                                                  | Names and terms that improve transcription accuracy                                                                        |
| `reasoningEffort`    | none                                                  | Reasoning level, such as `'low'`                                                                                           |
| `responseTokenLimit` | Zoom's default (`'inf'`)                              | Maximum tokens per response                                                                                                |
| `toolChoice`         | Zoom's default (`'auto'`)                             | `'auto'`, `'none'` or `'required'`                                                                                         |
| `apiKey`             | `$ZOOM_AI_API_KEY`                                    | Zoom AI Services API key                                                                                                   |
| `url`                | `wss://api.zoom.us/v2/ws/aiservices/voice-agent/live` | Voice Agent endpoint                                                                                                       |
| `connOptions`        | `DEFAULT_API_CONNECT_OPTIONS`                         | Connection timeout and retries                                                                                             |

`voice`, `toolChoice` and `vocabulary` can be changed on a live session with `updateOptions()`
(on the model, or on one session); instructions and tools follow the agent.

### Debugging

The session emits every Zoom server event, unwrapped from its envelope, as
`zoom_server_event_received`. To see the raw protocol, listen on the realtime session directly,
for example `rtSession.on('zoom_server_event_received', console.log)` on a session from
`model.session()`.

### Voice Agent limitations

These come from the Voice Agent API:

- English only.
- Replies can't take their own instructions: `generateReply({ instructions })` is ignored with a
  warning, and the reply follows the session instructions. Put greetings and the like in the
  agent's `instructions`.
- Messages can't be added to a running conversation; only function results are sent. A chat
  history that exists before the session starts (an agent handoff) is added to the instructions
  instead.
- Turn detection, barge-in, noise reduction and history trimming are Zoom's and can't be
  configured or turned off.
- A session lasts up to 60 minutes. When Zoom ends it, the plugin reconnects and carries the
  conversation over in the instructions.

## Decisions

```typescript
import { llm } from '@livekit/agents';
import { DecisionModel } from '@livekit/agents-plugin-zoom';

const model = new DecisionModel(); // or { model: 'zoom-decisions-pro' }
const response = await model.evaluate({
  input: chatContext,
  decisions: {
    handoff: new llm.Probability('The caller asks for a human.'),
    intent: new llm.Choice('What does the caller want?', {
      order_status: 'Where an order is',
      refund: 'Money back',
      other: '',
    }),
    frustration: new llm.Score('How frustrated is the caller?', ['Calm', 'Annoyed', 'Angry']),
  },
});
console.log(response.results.handoff?.value);
```

Each decision maps to a Zoom question: `Probability` to `predicate`, `Choice` to `choice`, and
`Score` to `score`. A question Zoom declines is reported in `response.errors`, while the other
questions still answer. `zoom-guardrails` takes no questions and is not available as a
`DecisionModel`.

### Decisions options

| Option    | Default                                       | Description                                                                               |
| --------- | --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `model`   | `'zoom-decisions'`                            | Use `'zoom-decisions'` for latency and cost or `'zoom-decisions-pro'` for higher accuracy |
| `apiKey`  | `$ZOOM_AI_API_KEY`                            | Zoom AI Services API key                                                                  |
| `baseURL` | `https://api.zoom.us/v2/aiservices/decisions` | Decisions API base URL; requests go to `<base>/decide`                                    |
