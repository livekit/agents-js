---
'@livekit/agents': patch
---

`tts.FallbackAdapter` can now replace a sentence whose synthesis fails before the caller reads any of its audio. `StreamAdapter` starts synthesizing the next sentence while the previous one is still being read, so a provider that sent some audio and then failed made the whole sentence fail without fallback, even though none of that audio had been read yet. Chunked synthesis now holds its audio until the first read: a failure before then drops that audio and the next instance speaks the sentence. Once reading has started, a failure is still reported without replaying the sentence.
