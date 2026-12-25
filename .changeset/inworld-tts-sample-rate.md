---
'@livekit/agents-plugin-inworld': patch
---

Report the sample rate set through `updateOptions` from the Inworld TTS `sampleRate` property, so a TTS `FallbackAdapter` no longer resamples the audio at the wrong speed and pitch.
