---
'@livekit/agents-plugin-openai': patch
---

Treat `APIUserAbortError` from the OpenAI SDK as a quiet stream abort in OpenAI TTS `ChunkedStream` instead of emitting a non-recoverable `tts_error`.
