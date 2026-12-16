---
'@livekit/agents': patch
---

Fix the TTS `FallbackAdapter` never restoring a streaming-only TTS (such as the LiveKit Inference TTS) after it failed: the recovery check now synthesizes through the instance's stream when it supports streaming, instead of chunked synthesis it may not implement. Streaming-only TTS such as LiveKit Inference therefore now receive these recovery checks, short test syntheses that providers may bill (see `recoveryDelayMs` for when they are sent); previously the check failed locally without sending a request. A recovery check that gets no complete answer within 10 seconds now counts as failed, so a later request can check again, and a failed check no longer emits an `error` event on the TTS it checks. Recovery check syntheses are included in reported usage: their `metrics_collected` events are forwarded with `recovery: true` and are not attributed to any speech.
