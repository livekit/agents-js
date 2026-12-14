---
'@livekit/agents': patch
---

Keep the period and the leading space around `Inc.`, `Ltd.`, `Jr.`, `Sr.` and `Co.` in the basic sentence tokenizer, so streamed sentences no longer leak characters into the next one.
