---
'@livekit/agents-plugin-silero': patch
---

Run Silero VAD on the CUDA execution provider when `forceCPU` is `false` and ONNX Runtime supports CUDA. Before, `forceCPU: false` created the same CPU session as `forceCPU: true`. The session falls back to the CPU, with a warning, when CUDA cannot be initialized. The default stays `forceCPU: true`.
