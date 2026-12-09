<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Zoom plugin for LiveKit Agents

Support for [Zoom Decisions](https://developers.zoom.us/docs/ai-services/decisions/), which
evaluates probability, choice, and score questions about a conversation in one batch.

## Installation

```bash
pnpm add @livekit/agents-plugin-zoom
```

## Pre-requisites

Create a Zoom AI Services API key at [zoom.ai](https://www.zoom.ai/) with Decisions permission,
then pass it directly or set `ZOOM_AI_API_KEY`.

## Usage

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

## Options

| Option    | Default                                       | Description                                                                               |
| --------- | --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `model`   | `'zoom-decisions'`                            | Use `'zoom-decisions'` for latency and cost or `'zoom-decisions-pro'` for higher accuracy |
| `apiKey`  | `$ZOOM_AI_API_KEY`                            | Zoom AI Services API key                                                                  |
| `baseURL` | `https://api.zoom.us/v2/aiservices/decisions` | Decisions API base URL; requests go to `<base>/decide`                                    |
