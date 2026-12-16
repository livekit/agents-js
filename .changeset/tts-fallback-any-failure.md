---
'@livekit/agents': patch
---

The TTS `FallbackAdapter` now fails over on any error from a TTS, not only API errors: a TTS that throws a plain error (for example the LiveKit Inference TTS on chunked synthesis, which it does not support) is marked unavailable and the next TTS serves, instead of the error ending the request. Closing a request is still not treated as a failure. When every TTS fails on a streamed request, the error is now reported at once, without waiting for the request's input to end, and the request takes no more input.
