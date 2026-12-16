---
'@livekit/agents': patch
---

When a TTS fails after it has started speaking, the TTS `FallbackAdapter` now ends the reply quietly with the audio already produced, instead of raising an error to the caller: another TTS would replay what the listener already heard, so there is no fallback for that reply, and the session no longer receives an error for it. The failed TTS is marked unavailable, as for any other failure, so the next replies go to another TTS until a recovery check finds it working again (which can be right away), instead of being cut short by the same one.
