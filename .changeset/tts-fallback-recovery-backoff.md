---
'@livekit/agents': patch
---

The TTS `FallbackAdapter` no longer checks an unavailable TTS on a timer: a background recovery check is started by a request that fails on the TTS, or skips it because it is unavailable (with `sticky`, also by a request that ends before reaching it), including the attempts an outer adapter's recovery check makes through a nested adapter; an idle adapter sends nothing. After the n-th failed check in a row, a request may start the next one only after a backoff window that starts at `recoveryDelayMs` and doubles after each further failed check (1, 2, 4, 8, ... times `recoveryDelayMs`), capped by the new `maxRecoveryDelayMs` option (default 30000), with equal jitter (a random 50-100% of the window); the first check after a failure runs at once, and the backoff starts over when the TTS recovers.
