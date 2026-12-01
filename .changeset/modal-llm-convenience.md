---
'@livekit/agents': patch
'@livekit/agents-plugin-openai': patch
---

Add a `withModal()` convenience method for creating Modal-hosted OpenAI-compatible LLMs.
Omit tool fields when no function tools are available and preserve an explicit zero temperature in OpenAI chat completions.
