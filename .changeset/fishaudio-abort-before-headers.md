---
'@livekit/agents-plugin-fishaudio': patch
---

Stop a Fish Audio `synthesize()` stream from waiting forever when it is aborted before any audio arrives, or when the connection is lost during an error response. Nothing is sent when the signal is already aborted, and an error response keeps its status when the connection is reset.
