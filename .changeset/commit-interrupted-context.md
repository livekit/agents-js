---
'@livekit/agents': patch
---

Wait for interrupted pipeline replies to commit their played transcript and completed tool outputs before copying the chat context for the next user turn. This keeps new replies from ignoring words that the caller has already heard.
