---
'@livekit/agents-plugin-soniox': patch
---

Default to `stt-rt-v6` and `tts-rt-v2`. Split agent text over Soniox's 1000-byte message limit instead of ending the session, end the audio with the empty text frame Soniox expects, and end speech when every token of an utterance was retracted.
