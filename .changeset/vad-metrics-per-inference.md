---
'@livekit/agents': patch
---

Report VAD metrics about once per second of processed audio. They counted speech starts instead of inferences, so most sessions never reported any. `idleTimeMs` now runs from the last speech start or end, `inferenceDurationTotalMs` no longer rounds each inference to whole milliseconds, and `logMetrics()` logs VAD metrics at debug level.
