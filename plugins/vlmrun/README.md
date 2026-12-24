<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# VLM Run plugin for LiveKit Agents

VLM Run's realtime vision models on the [VLM Run gateway](https://docs.vlm.run/gateway/introduction)
WebSocket API. `LLM` answers the user about a camera frame in a voice pipeline: each reply reads
the user's words with the conversation's latest frame.

`DecisionModel` answers typed probability, choice, and score questions through the gateway's
[System One](https://docs.vlm.run/gateway/system-one) API. For OpenAI-compatible chat
completions, use `openai.LLM.withVLMRun()` from `@livekit/agents-plugin-openai`.

## Installation

```bash
pnpm add @livekit/agents-plugin-vlmrun
```

Set `VLMRUN_API_KEY` from [app.vlm.run](https://app.vlm.run). `LLM` and `DecisionModel` read
`VLMRUN_GATEWAY_BASE_URL` (or `VLMRUN_GATEWAY_URL`) to use another gateway;
`openai.LLM.withVLMRun()` takes `baseURL` instead.

## Vision LLM

Add the camera's latest frame to the user's message after the turn completes, and disable
preemptive generation so it does not run before the frame is added:

```typescript
import { llm, voice } from '@livekit/agents';
import { LLM } from '@livekit/agents-plugin-vlmrun';
import type { VideoFrame } from '@livekit/rtc-node';

class VisionAgent extends voice.Agent {
  private latestFrame?: VideoFrame;

  // Call this from the room video-track reader whenever it receives a frame.
  updateLatestFrame(frame: VideoFrame): void {
    this.latestFrame = frame;
  }

  override async onUserTurnCompleted(
    _turnCtx: llm.ChatContext,
    newMessage: llm.ChatMessage,
  ): Promise<void> {
    if (this.latestFrame) {
      newMessage.content.push(llm.createImageContent({ image: this.latestFrame }));
      this.latestFrame = undefined;
    }
  }
}

const session = new voice.AgentSession({
  llm: new LLM(), // google/gemma4-e2b-it:realtime
  stt,
  tts,
  turnHandling: { preemptiveGeneration: { enabled: false } },
});
```

- Each reply uses the conversation's latest image. Before the first image there is no reply.
- A `VideoFrame` or `data:` URL is accepted. Non-JPEG data URLs are re-encoded as JPEG. Remote
  URLs, invalid data URLs, and images above the gateway limit fail once without retrying.
- Replies arrive whole as one chunk. Earlier turns and tools are not sent; tools are ignored.
- One gateway session is reused and one frame is in flight at a time. Prompt changes use
  `session.update`; frame-only models retain the prompt used to open the session.
- `connOptions.timeoutMs` (10 seconds by default) bounds the entire session open, including the
  gateway queue. Increase it to wait longer in the queue.

### Breaking change

`vlmrun.LLM` previously sent chat completions over HTTP. That behavior is now
`openai.LLM.withVLMRun()`:

```typescript
import { LLM as OpenAILLM } from '@livekit/agents-plugin-openai';

const model = OpenAILLM.withVLMRun({ model: 'qwen/qwen3.8-27b' });
```

For a custom gateway, pass `baseURL` with the `/openai` suffix. `withVLMRun()` does not add the
suffix or read `VLMRUN_GATEWAY_BASE_URL` or `VLMRUN_GATEWAY_URL`:

```typescript
const model = OpenAILLM.withVLMRun({ baseURL: 'https://gateway.example.com/openai' });
```

The realtime `vlmrun.LLM` still accepts the previous chat-completion options with a deprecation
warning. `maxCompletionTokens` sets `maxTokens`; `client`, `temperature`, `topP`,
`parallelToolCalls`, `toolChoice`, `extraBody`, and `maxRetries` are ignored. An API key is now
required even when `client` is passed. `withVLMRun()` takes the same chat options except
`maxRetries`; use `connOptions.maxRetry` instead.

## Chat completions

```typescript
import { voice } from '@livekit/agents';
import { LLM as OpenAILLM } from '@livekit/agents-plugin-openai';

const session = new voice.AgentSession({
  llm: OpenAILLM.withVLMRun(), // qwen/qwen4-35b-a3b
  stt,
  tts,
});
```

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

Decision input may also be a string. Each requested decision appears in `response.results` or
`response.errors`; request failures and malformed responses throw.
