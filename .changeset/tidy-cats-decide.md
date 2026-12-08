---
'@livekit/agents': patch
'@livekit/agents-plugin-typesafe': patch
---

Add the TypeSafe Jev decision model plugin with direct TypeSafe and OpenRouter support. Jev honors provider retry hints, including on direct TypeSafe 499 responses. The decision fallback adapter skips a model until a retry hint longer than 60 seconds expires.
