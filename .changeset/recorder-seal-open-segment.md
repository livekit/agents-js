---
'@livekit/agents': patch
---

Fix `recorder capture has no active segment` being thrown when an agent audio frame arrives after `RecorderIO.close()` sealed the segment it belongs to, and keep that frame in the recording.
