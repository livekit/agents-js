---
'@livekit/agents': patch
---

Fix the TTS `FallbackAdapter` never restoring a streaming-only TTS (such as the LiveKit Inference TTS) after it failed: the recovery check now synthesizes through the instance's stream when it supports streaming, instead of chunked synthesis it may not implement.
