---
'@livekit/agents-plugin-fishaudio': patch
---

Emit a final marker at the end of a Fish Audio `stream()` reply when all of its audio has already been sent, and ignore messages that still arrive for the same reply after its `finish` event.
