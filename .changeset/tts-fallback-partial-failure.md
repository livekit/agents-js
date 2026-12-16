---
'@livekit/agents': patch
---

When a TTS fails after it has started speaking, the TTS `FallbackAdapter` now ends the reply quietly with the audio already produced, instead of raising an error to the caller: another TTS would replay what the listener already heard, so there is no fallback for that reply, and the session no longer receives an error for it. The failed TTS is marked unavailable, as for any other failure, so the next reply goes to another TTS instead of being cut short by the same one again, and it is checked for recovery like any other.
