---
'@livekit/agents': patch
'@livekit/agents-plugin-openai': patch
---

Add a `withModal()` convenience method for creating Modal-hosted OpenAI-compatible LLMs.
Omit tool fields when no function tools are available and preserve an explicit zero temperature in OpenAI chat completions.
Keep the LiveKit worker token on gateway requests when using the shared chat stream.
