---
'@livekit/agents-plugin-assemblyai': patch
---

Replace an idle AssemblyAI TTS connection that is lost without a close, for example after a network change. The next reply used to wait 10 seconds for its timeout. A new connection that closes right after `Begin` is replaced too. It could block every later reply.
