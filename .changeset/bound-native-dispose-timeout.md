---
'@livekit/agents': patch
---

Bound native `dispose()` during process job teardown so a job child still reaches `process.exit()` if FFI cleanup hangs.
