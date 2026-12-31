---
'@livekit/agents': patch
'@livekit/agents-plugin-openai': patch
---

Default OpenAI Chat Completions and Responses LLMs to `gpt-5.4`. Preserve temperature and top-p when GPT-5.4 reasoning is off. Warn and omit unsupported `prompt_cache_options` on known OpenAI models before GPT-5.6.
