---
'@livekit/agents': patch
'@livekit/agents-plugin-openai': patch
---

Add `entraTokenProvider` to the OpenAI `RealtimeModel` (and `RealtimeModel.withAzure`) so Azure Entra tokens are refreshed on every websocket reconnect instead of reusing the token captured at startup.
