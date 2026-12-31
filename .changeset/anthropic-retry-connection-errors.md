---
'@livekit/agents-plugin-anthropic': patch
---

Retry an Anthropic request that fails with a connection error, a request timeout, or an `error` event inside the stream before any output. These failures were reported as a status error without a status code, which is never retried, so the turn got no reply. A request timeout is now reported as an `APITimeoutError`.
