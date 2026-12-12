---
'@livekit/agents': patch
---

Send a realtime tool's result when it returns if its speech was interrupted, instead of waiting for the current speech to play out. With Gemini Live, a caller who spoke during a tool call left the call silent: the model waited for the result while the result waited for the model's next reply. As in Python, an interrupted speech asks for no reply of its own; a model that replies to tool output itself still does.

Realtime chat context updates from the agent now take their snapshot and push it one at a time, as in Python. A tool result and a typed message sent close together no longer delete each other from the model's context.
