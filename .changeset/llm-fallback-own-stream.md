---
'@livekit/agents': patch
---

`llm.FallbackAdapter` now fails an attempt only on an error from that attempt's own request. Before, it listened for `error` on the whole LLM, so when two requests to the same LLM overlapped (a second reply, or a recovery probe) and one failed, the other request failed too, even after it had streamed its full answer. Closing a reply now also closes the request it is waiting on, and a closed reply no longer fails over to the next LLM or marks the current one unavailable. A child LLM's configured retries now run before the adapter falls back, even when nothing else listens for that LLM's `error` events, and an error that a retry recovered from no longer fails the attempt.
