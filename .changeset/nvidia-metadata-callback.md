---
'@livekit/agents': patch
'@livekit/agents-plugin-nvidia': patch
---

Add `metadataCallback` to NVIDIA STT and TTS to supply the gRPC metadata for each call, for endpoints with custom authentication such as SAP AI Core.
Count callback timeouts that occur before recognition starts against the STT retry budget.
