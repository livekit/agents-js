---
'@livekit/agents': patch
---

Stop logging tool exceptions that are not agent errors at ERROR level, matching the Python SDK. A `StopResponse` thrown by a function tool is no longer logged, and a `ToolError` is logged at `warn` with its message in the redactable `lk.pii.error` field. Other exceptions are still logged at ERROR.
