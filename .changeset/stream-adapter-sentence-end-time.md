---
'@livekit/agents': patch
---

`tts.StreamAdapter` now marks where each sentence's audio ends, not only where it starts. It adds an empty timed transcript with the end time to the sentence's final frame, so the transcription synchronizer paces each sentence against its real duration instead of an estimated speaking rate.
