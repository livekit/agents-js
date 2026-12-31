---
'@livekit/agents': patch
---

Add an internal `RoomIO._ensureParticipantAudioOutput()` helper so external audio outputs such as avatars can fall back to a RoomIO-owned `ParticipantAudioOutput` when detached after `RoomIO.start()`.
