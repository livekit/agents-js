---
'@livekit/agents-plugin-google': patch
---

Report the HTTP status of failed Gemini LLM and TTS requests as an `APIStatusError`, and stop retrying client errors such as 400 and 403.
