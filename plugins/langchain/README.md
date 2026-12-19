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

## Preemptive generation

`AgentSession` can start a reply before the user's turn is final, and throws it away if the
transcript changes. For a graph with a checkpointer, the adapter undoes such a run: the next run
starts from the checkpoint before it, so nothing it stored stays in the graph's state.

Anything outside the checkpoint is not undone. That includes tool calls made inside the graph, such
as sending an email, and writes to the graph's `store`. If your graph's tools have side effects,
turn preemptive generation off:

```typescript
const session = new voice.AgentSession({
  llm: new langchain.LLMAdapter({ graph }),
  turnHandling: { preemptiveGeneration: { enabled: false } },
});
```
