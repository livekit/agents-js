---
'@livekit/agents': patch
'@livekit/agents-plugin-zoom': patch
---

Add the Zoom Voice Agent realtime model (`realtime.RealtimeModel`) to the Zoom plugin. It runs on the shared OpenAI Realtime engine, which now lets subclasses reach its message queue, reply requests and error handling.
