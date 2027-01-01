---
'@livekit/agents-plugin-google': patch
---

Pass an explicit `apiKey` to Vertex AI in the Gemini Live `RealtimeModel`. With `vertexai: true` the key was dropped and the session could only authenticate with Application Default Credentials, although the Gen AI SDK accepts Vertex AI API keys. `GOOGLE_API_KEY` is still read for the Gemini API only, so a Gemini API key never goes to Vertex AI. A Vertex AI API key with a regional `location` but no project now throws instead of silently using the global express mode endpoint. A failed Gemini Live connection now logs only the underlying error, not the WebSocket event, whose handshake request carries the API key or access token.
