<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# Vartaloop plugin for LiveKit Agents

The Agents Framework is designed for building realtime, programmable
participants that run on servers. Use it to create conversational, multi-modal
voice agents that can see, hear, and understand.

This package contains the [Vartaloop](https://vartaloop.ai) plugin, which provides
Hinglish and Indian-language speech-to-text and text-to-speech. Refer to the
[documentation](https://docs.livekit.io/agents/overview/) for information on how to use the
framework, or browse the [API reference](https://docs.livekit.io/agents-js/modules/plugins_agents_plugin_vartaloop.html).
See the [repository](https://github.com/livekit/agents-js) for more information about the
framework as a whole.

## Installation

```bash
pnpm add @livekit/agents-plugin-vartaloop
```

## Usage

```typescript
import { voice } from '@livekit/agents';
import * as vartaloop from '@livekit/agents-plugin-vartaloop';

const session = new voice.AgentSession({
  stt: new vartaloop.STT({ language: 'hi' }),
  tts: new vartaloop.TTS({ voice: 'saanvi' }),
  // llm, vad, turn handling ...
});
```

Set the `VARTALOOP_API_KEY` environment variable or pass `apiKey` directly. Speech-to-text is in
alpha and has keys of its own: if you use both, set that one as `VARTALOOP_STT_API_KEY`.

## Speech-to-text

`stream()` keeps one WebSocket per conversation: interim transcripts come back while the user
speaks and a final one at every pause. `recognize()` sends one recording of up to 2 minutes.

Audio is sent at the rate it comes in and is resampled on the server, so nothing waits in a
resampler. If the connection breaks, the words that no final transcript has covered yet are sent
again on the next one.

`stt.updateOptions({ expect: 'digits' })` applies at once, for the moment the agent asks for a phone
number. A change of `language`, `script`, `endpointingMs` or `verbatim` opens a new connection, which
takes over the utterance in progress.

| Option           | Default                                          | Description                                                                                                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`       | `'hi'`                                           | `hi` for Hindi and Hinglish, `en` for English, `auto` for callers who may speak either.                                                                                                                                                                                                                                    |
| `script`         | `'native'`                                       | `native` writes Hindi in Devanagari and English in Latin letters, `roman` and `deva` write everything in one of them.                                                                                                                                                                                                      |
| `endpointingMs`  | `160`                                            | The pause after which a final transcript is sent. At 160 ms it is there before the session's turn detection decides to answer. With `turnDetection: 'stt'` the same pause ends the turn, so use a longer one. With `turnDetection: 'manual'` use `0`: the whole turn then comes back as one transcript when you commit it. |
| `expect`         | `'free'`                                         | `digits`, `amount`, `date` or `time` when that is what the agent has asked for; it decides how numbers are written.                                                                                                                                                                                                        |
| `verbatim`       | `false`                                          | Keep numbers as words.                                                                                                                                                                                                                                                                                                     |
| `interimResults` | `true`                                           | Emit interim transcripts.                                                                                                                                                                                                                                                                                                  |
| `apiKey`         | `$VARTALOOP_STT_API_KEY` or `$VARTALOOP_API_KEY` | The API key.                                                                                                                                                                                                                                                                                                               |
| `baseUrl`        | `'https://api.vartaloop.ai'`                     | The API base URL.                                                                                                                                                                                                                                                                                                          |

## Text-to-speech

`stream()` cuts the text into sentences as the LLM produces it and sends each one as its own
utterance over a pooled WebSocket; the server queues them in order, so the next sentence is
synthesised while the current one plays. `synthesize()` is one HTTP request per text whose audio
is forwarded as it arrives. Both produce 16-bit PCM mono at 24 kHz, or at 16 or 8 kHz with `sampleRate`.

Every option travels with each utterance, so `tts.updateOptions({ voice: 'sahil' })` applies from
the next sentence on without reconnecting.

| Option         | Default                      | Description                                                                                                                 |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `voice`        | `'saanvi'`                   | Voice id. The voice decides the language: Hinglish text to a Hinglish voice, English text to an English one.                |
| `expression`   | `'neutral'`                  | `neutral`, `excited`, `sad` or `whisper`. A voice without the expression plays neutral.                                     |
| `digits`       | `'auto'`                     | How digits are read by Hinglish voices: `auto`, `hi`, `mixed` (codes in English, amounts in Hindi) or `en`.                 |
| `speed`        | voice's own pace             | Speaking pace, 0.5 to 2.0.                                                                                                  |
| `temperature`  | server default (0.3)         | Sampling noise, 0 to 2.                                                                                                     |
| `seed`         | unset                        | Fixes the sampling noise for reproducible output.                                                                           |
| `postfx`       | server default (on)          | The server's output chain: loudness to -16 LUFS, high-pass, true-peak limiter.                                              |
| `profile`      | `'default'`                  | `default` or `telephony` (shaped for 8 kHz mu-law delivery).                                                                |
| `romanHindi`   | server default (`auto`)      | `auto` reads typed Roman Hindi ("aapka order kal aayega") as Hindi; `off` reads Latin words as written.                     |
| `raw`          | `false`                      | Skip the server's text normaliser.                                                                                          |
| `sampleRate`   | `24000`                      | Output sample rate: 24000, 16000 or 8000 (resampled on the server). Fixed for the life of the TTS.                          |
| `apiKey`       | `$VARTALOOP_API_KEY`         | The API key.                                                                                                                |
| `baseUrl`      | `'https://api.vartaloop.ai'` | The API base URL.                                                                                                           |
| `chunkTimeout` | `10000`                      | Milliseconds to wait for the next WebSocket message of an utterance in flight before the turn is retried on a fresh socket. |
