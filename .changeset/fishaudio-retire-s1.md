---
'@livekit/agents-plugin-fishaudio': patch
---

Deprecate the Fish Audio `s1` TTS model, which Fish Audio retires on December 31, 2026. After that date Fish Audio serves requests for `s1` with `s3-pro`. The plugin still accepts `s1` and now logs a warning; use `s3-pro` instead. `normalizeLoudness` is now sent for `s1` too, and an `updateOptions()` call that fails validation no longer applies part of the update.
