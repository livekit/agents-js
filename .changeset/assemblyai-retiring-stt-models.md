---
'@livekit/agents': patch
'@livekit/agents-plugin-assemblyai': patch
---

Warn when a streaming STT model that AssemblyAI retires on 2027-02-01 (universal-streaming-english, universal-streaming-multilingual, universal-3-5-pro) is selected. After that date LiveKit Inference serves these ids with assemblyai-stt-3-7-realtime-agent, billed at that model's price.
