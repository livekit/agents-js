---
'@livekit/agents': patch
'@livekit/agents-plugin-openai': patch
'@livekit/agents-plugin-xai': patch
---

Fix xAI realtime `generateReply()` timing out after 10 seconds when `response.created` omits `response.metadata.client_event_id`.
