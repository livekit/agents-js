---
'@livekit/agents-plugin-openai': patch
'@livekit/agents-plugin-deepgram': patch
'@livekit/agents-plugin-assemblyai': patch
'@livekit/agents-plugin-baseten': patch
'@livekit/agents-plugin-inworld': patch
'@livekit/agents-plugin-xai': patch
'@livekit/agents-plugin-google': patch
'@livekit/agents-plugin-phonic': patch
---

Pass `AudioFrame.data` to `AudioByteStream.write()` (and to the WAV builder) as the typed-array view rather than as its underlying `ArrayBuffer`. Frames produced by zero-copy chunking (`Int16Array.subarray()`) or served from Node's `Buffer` pool have a nonzero `byteOffset` and a `byteLength` smaller than the backing buffer; passing `.buffer` discarded both and corrupted the PCM sent to the provider (and, for pooled buffers, could publish neighboring memory).
