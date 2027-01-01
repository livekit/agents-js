---
'@livekit/agents-plugin-silero': patch
---

Reuse pre-allocated `inferenceData` and `#context` buffers in Silero VAD and replace `map().reduce()` sample counting with a loop to avoid per-tick allocations.
