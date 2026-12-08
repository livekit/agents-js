# @livekit/agents-plugin-langchain

LangChain/LangGraph plugin for LiveKit Node Agents.

## Installation

```bash
npm install @livekit/agents-plugin-langchain @langchain/core @langchain/langgraph
```

## Usage

Any compiled LangGraph graph can be used as the agent's LLM with `langchain.LLMAdapter`. The
graph receives the conversation as `{ messages }`, and the AI message text it streams is spoken.
Tools run inside the graph.

```typescript
import { MemorySaver, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import * as langchain from '@livekit/agents-plugin-langchain';

// `model` is any LangChain chat model, e.g. `new ChatOpenAI({ model: 'gpt-4.1-mini' })`
const graph = new StateGraph(MessagesAnnotation)
  .addNode('chat', async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addEdge(START, 'chat')
  .compile({ checkpointer: new MemorySaver() });

const session = new voice.AgentSession({
  llm: new langchain.LLMAdapter({
    graph,
    config: { configurable: { thread_id: ctx.room.name } },
  }),
});
```

Use `streamMode: 'custom'` (or `['messages', 'custom']`) to speak text a node sends with
`config.writer`, and `subgraphs: true` to also stream output from subgraphs.
