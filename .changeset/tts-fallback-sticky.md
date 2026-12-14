---
'@livekit/agents': patch
---

Add a `sticky` option to the TTS `FallbackAdapter`: keep using the TTS that is working until it fails, even if a higher-priority TTS recovers. The default behaviour is unchanged.
