---
'@livekit/agents-plugin-fishaudio': patch
---

Stop a Fish Audio `synthesize()` stream from waiting forever when its abort signal fires before the response headers arrive, or when the connection is cut during an error response.
