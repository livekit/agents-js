---
'@livekit/agents-plugin-fishaudio': patch
---

Stop Fish Audio TTS from ending the process when a stream is closed while its audio is still arriving, for example when the user interrupts the agent.
