---
'@livekit/agents-plugin-fishaudio': patch
---

Add a `wordTimestamps` option to the Fish Audio TTS. When enabled, the plugin uses the `/v1/tts/live/with-timestamp` endpoint and passes word-level timestamps to the framework for transcript synchronization. Off by default.
