---
'@livekit/agents': patch
---

Skip chat history summarization when the LLM provider stores the conversation itself, and export `llm.isRunningToolPlaceholder` so plugins can tell the temporary output of a running tool from its real result.
