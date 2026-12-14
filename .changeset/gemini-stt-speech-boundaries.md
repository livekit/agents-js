---
'@livekit/agents': patch
'@livekit/agents-plugin-google': patch
---

Emit speech start and end events from Gemini STT voice activity, including provider timing and transcript-only fallbacks, so STT turn detection can commit Gemini user turns.
