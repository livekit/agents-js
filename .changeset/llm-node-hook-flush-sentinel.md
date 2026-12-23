---
'@livekit/agents': patch
---

Allow the `llmNode` hook of `Agent.create()` to yield `FlushSentinel`, as an `Agent` subclass already can.
