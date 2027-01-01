---
'@livekit/agents-plugin-assemblyai': patch
---

Retry an AssemblyAI TTS reply when the connection is lost after its text was sent and before any audio came back. The reply used to stay silent. A failing `synthesize()` no longer retries more often than `connOptions` allows.
