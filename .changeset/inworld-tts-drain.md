---
"@livekit/agents-plugin-inworld": patch
---

Move new Inworld TTS streams to a fresh WebSocket when the server announces a drain. Active streams can finish on their original connection.
