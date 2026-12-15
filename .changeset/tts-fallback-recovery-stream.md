---
'@livekit/agents': patch
---

Fix the TTS `FallbackAdapter` never restoring a streaming-only TTS (such as the LiveKit Inference TTS) after it failed: the recovery check now synthesizes through the instance's stream when it supports streaming, instead of chunked synthesis it may not implement. A recovery check that gets no complete answer within its timeout now fails and is retried, and a failed check no longer emits an `error` event on the TTS it checks.
