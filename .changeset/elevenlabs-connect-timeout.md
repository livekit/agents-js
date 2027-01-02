---
'@livekit/agents-plugin-elevenlabs': patch
---

Apply the connection timeout to the ElevenLabs TTS WebSocket handshake, so a server that never answers no longer blocks every stream, and close a socket that is still connecting when the TTS closes.
