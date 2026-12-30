---
'@livekit/agents-plugin-phonic': patch
---

Send the Phonic model as `model` instead of the deprecated `phonic_model`, in the first config and in mid-session resets. `phonicModel` still works but is deprecated; use `model`. Old names such as `phonic_v1` are sent under their new names, e.g. `phonic-1`.
