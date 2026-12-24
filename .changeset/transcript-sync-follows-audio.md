---
'@livekit/agents': patch
---

Synchronized transcripts no longer run ahead of the agent's voice when its audio arrives in pieces. While the audio stalls, queued words wait for the next frame instead of going out on the wall clock, and a stall counts as paused time so the captions resume where the audio does. A span that has a start time but no end time yet is paced by the slower of the voice's rate so far and the estimate for its own text, so a brisk opener no longer rushes the span after it and a slow voice stays slow. Audio the room output drops while paused no longer counts toward the caption clock after resume. Because the captions no longer run ahead, an interrupted reply's transcript keeps only the words already played.
