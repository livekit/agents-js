---
'@livekit/agents-plugin-fishaudio': patch
---

End a Fish Audio `synthesize()` stream when its abort signal fires before the response headers arrive, instead of leaving the reader waiting forever.
