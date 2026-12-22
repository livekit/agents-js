---
'@livekit/agents': patch
---

Record the end-to-end latency of a Realtime model's reply to speech, from the end of the user's speech to the reply's first frame, as the Python SDK does: `lk.e2e_latency` on the agent turn span and `e2eLatency` on the first played message.
