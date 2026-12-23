---
'@livekit/agents': patch
---

Fix `stt.FallbackAdapter` never switching away from a non-streaming STT that fails or stops answering. A failed request is retried with the same audio up to `maxRetryPerSTT` times, each attempt limited by `attemptTimeoutMs`; the next instance then transcribes the turns that follow. When every instance fails, the stream's retries now keep receiving audio. A non-streaming STT used without a `FallbackAdapter` still only loses the failed turn.
