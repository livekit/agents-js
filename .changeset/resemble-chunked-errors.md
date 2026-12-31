---
'@livekit/agents-plugin-resemble': patch
---

Report Resemble `synthesize()` failures (HTTP error statuses, connection errors and `success: false` responses) as API errors, so they are retried, emitted as TTS errors and can trigger a fallback, instead of ending the stream without audio.
