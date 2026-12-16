---
'@livekit/agents': patch
---

The TTS `FallbackAdapter` now marks a TTS unavailable when it fails after it has started speaking, as it does for any other failure: the reply still ends with the audio already heard, but the next reply goes to another TTS instead of being cut short by the same one again, and the failed TTS is checked for recovery like any other.
