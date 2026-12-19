---
'@livekit/agents-plugin-fishaudio': patch
---

Fail Fish Audio TTS streams when the provider sends a websocket error event, without retrying requests the provider has refused.
