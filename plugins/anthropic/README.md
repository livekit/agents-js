# @livekit/agents-plugin-anthropic

Anthropic plugin for LiveKit Node Agents.

## Installation

```bash
npm install @livekit/agents-plugin-anthropic
```

## Usage

```typescript
import * as anthropic from '@livekit/agents-plugin-anthropic';

const session = new voice.AgentSession({
  llm: new anthropic.LLM({
    model: 'claude-sonnet-4-6',
  }),
});
```

### Prompt caching

Use `new anthropic.LLM({ caching: 'ephemeral' })` to enable
[automatic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
The plugin leaves caching off by default. A request's `extraKwargs.cache_control` takes precedence.
