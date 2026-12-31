---
'@livekit/agents': patch
---

Preserve `createdAt` when `JSON.stringify` serializes chat items in arrays or objects, including `session.history.items`. The default timestamp exclusion in `ChatContext.toJSON()` is unchanged.
