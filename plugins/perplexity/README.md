# Perplexity plugin for LiveKit Agents

Support for [Perplexity](https://www.perplexity.ai/) LLMs via the OpenAI-compatible
chat completions endpoint at `https://api.perplexity.ai`.

See [https://docs.livekit.io/agents/models/llm/perplexity/](https://docs.livekit.io/agents/models/llm/perplexity/) for more information.

## Installation

```bash
pnpm add @livekit/agents-plugin-perplexity
```

## Pre-requisites

You'll need an API key from Perplexity. It can be passed directly or set as the
`PERPLEXITY_API_KEY` environment variable.

## Usage

```ts
import { LLM } from '@livekit/agents-plugin-perplexity';

const llm = new LLM({
  model: 'sonar-pro',
  // apiKey is picked up from PERPLEXITY_API_KEY if omitted
});
```

The plugin reuses the OpenAI plugin's chat completions transport with
`baseURL: 'https://api.perplexity.ai'` and forwards an `X-Pplx-Integration`
attribution header on every outgoing request.

## Agent API usage

Perplexity's Agent API is compatible with OpenAI's Responses API and is available
through the `responses` submodule.

```ts
import { responses } from '@livekit/agents-plugin-perplexity';

const llm = new responses.LLM({
  model: 'sonar-pro',
  // apiKey is picked up from PERPLEXITY_API_KEY if omitted
});
```

The Responses LLM uses `baseURL: 'https://api.perplexity.ai/v1'`, disables
WebSocket transport, and sends the same `X-Pplx-Integration` attribution header
on its OpenAI-compatible client.

## Decisions API usage

`DecisionModel` implements `llm.DecisionModel` with Perplexity's
[Decisions API](https://docs.perplexity.ai/docs/decisions/quickstart). This example
gates each reply with one short attempt and fails open so a decision outage never
blocks the conversation:

```ts
import { APIError, llm } from '@livekit/agents';
import { DecisionModel } from '@livekit/agents-plugin-perplexity';

const decider = new DecisionModel(); // pplx-decider-flash-latest

try {
  const response = await decider.evaluate({
    input: conversation,
    decisions: { handoff: new llm.Probability('The caller asks for a human.') },
    connOptions: { timeoutMs: 1500, maxRetry: 0, retryIntervalMs: 0 },
  });
  const handoff = response.results.handoff; // failed questions land in response.errors
  if (handoff?.kind === 'probability' && handoff.value > 0.8) {
    // Transfer to a human.
  }
} catch (error) {
  if (!(error instanceof APIError)) throw error;
}
```

For [Decider for Mac](https://docs.perplexity.ai/docs/decisions/decider-for-mac),
pass `baseURL: 'http://127.0.0.1:8080/v1'` and `model: 'pplx-decider-flash-v1.2'`.
Decider for Mac needs no API key.
