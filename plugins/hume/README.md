# Hume AI audio decisions plugin for LiveKit Agents

Support for audio decisions with [Hume](https://www.hume.ai/).

## Installation

```bash
pnpm add @livekit/agents-plugin-hume
```

Set a Hume API key in `HUME_API_KEY` or pass it as `apiKey`.

## Audio decisions

`DecisionModel` calls Hume's [Audio Decisions API](https://dev.hume.ai/audio-decisions/docs/overview),
which answers decisions by listening to a recording. Use it for qualities a transcript cannot show,
such as tone, frustration, naturalness, or whether speakers talk over one another.

```ts
import { llm } from '@livekit/agents';
import { DecisionModel } from '@livekit/agents-plugin-hume';

const model = new DecisionModel();
const response = await model.evaluate({
  audio: frames,
  input: 'A support call between a voice AI agent and a caller.',
  decisions: {
    frustrated: new llm.Probability('Does the caller sound frustrated?'),
    naturalness: new llm.Score('How natural does the agent sound?', [
      'Not at all',
      '2',
      '3',
      '4',
      'Extremely',
    ]),
  },
});

console.log(response.results.frustrated?.value);
```

Every call needs 1 second to 5 minutes of `AudioFrame` data. `input` is optional context of up to
1,000 characters. Audio is mixed to mono and resampled to 16 kHz before upload.
