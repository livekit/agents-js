---
'@livekit/agents': patch
---

Add a `sticky` option to the TTS `FallbackAdapter`: keep using the TTS that is working until it fails, even if a higher-priority TTS recovers. Sticky routing is off by default, but every user of the adapter, with or without it, also gets the new failure and recovery behaviour in this release (see the other `FallbackAdapter` notes), including recovery checks: short test syntheses sent to an unavailable TTS, which providers may bill.
