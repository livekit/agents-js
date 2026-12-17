---
'@livekit/agents': patch
---

`RealtimeSession.close()` no longer waits for a WebSocket handshake that is still in progress, and closes the socket if it opens later. `Task.cancelAndWait` clears its timeout when the task settles first.
