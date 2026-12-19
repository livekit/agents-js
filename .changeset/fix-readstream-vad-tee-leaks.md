---
'@livekit/agents': patch
---

Fix memory leaks in `readStream` abort racing and unconsumed `AudioRecognition` VAD `tee()` branch.
