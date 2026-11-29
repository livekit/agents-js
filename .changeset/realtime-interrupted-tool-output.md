---
'@livekit/agents': patch
---

Send a realtime tool's result when it returns if its speech was interrupted, instead of waiting for the current speech to play out. With Gemini Live, a caller who spoke during a tool call left the call silent: the model waited for the result while the result waited for the model's next reply. As in Python, an interrupted speech asks for no reply of its own; a model that replies to tool output itself still does.
