---
'@livekit/agents-plugin-phonic': patch
---

Send the Phonic model as `model` instead of the deprecated `phonic_model`, in the first config and in mid-session resets. `phonicModel` still works but is deprecated; use `model`.
