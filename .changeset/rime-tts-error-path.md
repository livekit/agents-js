---
'@livekit/agents-plugin-rime': patch
---

Rime HTTP synthesis now reports its final failure through the standard TTS stream error path: the error is still emitted once on the TTS, is also available on the stream, and is kept off the TTS's errors when the request is a `FallbackAdapter` recovery check. In websocket mode, where Rime only streams, a `FallbackAdapter` checks it for recovery through its stream.
