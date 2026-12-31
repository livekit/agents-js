---
'@livekit/agents-plugin-fishaudio': patch
---

Deprecate the Fish Audio `s1` TTS model, which Fish Audio retires on December 31, 2026. After that date Fish Audio serves requests for `s1` with `s3-pro`. Passing `s1` still works and now logs a warning, but it is no longer part of the `TTSModels` type; use `s3-pro` instead. `normalizeLoudness` is now sent for `s1` too, and an `updateOptions()` call with an invalid value no longer applies part of the update.
