---
'@livekit/agents-plugin-elevenlabs': patch
---

ElevenLabs `TTS.synthesize()` now uses the `connOptions` and `abortSignal` it is given, so a `FallbackAdapter` can limit its retries and cancel its request.
