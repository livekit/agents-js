---
'@livekit/agents-plugin-silero': patch
'@livekit/agents-plugin-elevenlabs': patch
---

Finish Silero VAD output after the final input frame and discard unread events on explicit close. Preserve ElevenLabs' pending end-of-speech detection when local VAD finishes first.
