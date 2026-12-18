---
'@livekit/agents-plugin-fishaudio': patch
---

Fail the Fish Audio TTS stream when the websocket answers with an `error` event, for example `Reference not found` for a voice that does not exist. The event was ignored, so the reply stayed silent until the TTS read timeout and ended as if it had been spoken, with no `tts_error`. The error is not retried, except a concurrency refusal.
