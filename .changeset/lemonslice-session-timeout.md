---
'@livekit/agents-plugin-lemonslice': patch
---

Raise the default timeout for creating a LemonSlice session from 10 to 45 seconds to accommodate new images, which are optimized the first time they're used. That can take just over 10 seconds, so the request was retried while it was still running, which could add a second avatar to the room.
