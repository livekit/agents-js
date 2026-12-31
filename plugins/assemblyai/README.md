<!--
SPDX-FileCopyrightText: 2026 LiveKit, Inc.

SPDX-License-Identifier: Apache-2.0
-->

# AssemblyAI plugin for LiveKit Agents

Support for Streaming Speech-to-Text and Streaming Text-to-Speech from AssemblyAI.

More information is available in the docs for the
[STT](https://docs.livekit.io/agents/integrations/stt/assemblyai/) integration and for
AssemblyAI's
[Streaming TTS](https://www.assemblyai.com/docs/tts/getting-started/quickstart).

## Installation

```bash
pnpm add @livekit/agents-plugin-assemblyai
```

## Pre-requisites

You'll need to specify an AssemblyAI API Key. It can be set as environment variable:
`ASSEMBLYAI_API_KEY`.

## Usage

```ts
import { voice } from '@livekit/agents';
import * as assemblyai from '@livekit/agents-plugin-assemblyai';

const session = new voice.AgentSession({
  stt: new assemblyai.STT({
    speechModel: 'assemblyai-stt-3-7-realtime-agent',
    mode: 'balanced',
  }),
  tts: new assemblyai.TTS({
    voice: '49c443a4-8a1d-5f7e-b70b-98bdbd9823c3', // Audrey
  }),
  // Let AssemblyAI decide when the user has finished speaking.
  turnHandling: { turnDetection: 'stt' },
  // Use the TTS word timings for the transcript and for what an interrupted reply said.
  useTtsAlignedTranscript: true,
  // ... llm, vad, etc.
});
```

### Speech-to-text

`assemblyai.STT` streams AssemblyAI-STT-3.7-Realtime-Agent by default (`speechModel`). Useful options:

- `mode`: `"min_latency"`, `"balanced"` or `"max_accuracy"`.
- `languageCodes`: steer transcription toward one or more expected languages (`"es"` or
  `["en", "es"]`).
- `prompt`: context about the audio, such as its domain or scenario, to help recognize likely
  vocabulary (up to 1,750 characters).
- `keytermsPrompt`: names and terms the model should get right.

### Text-to-speech

`assemblyai.TTS` streams speech over a pooled WebSocket and cancels in-flight audio when the user
interrupts. Useful options:

- `voice`: a voice's id, from the [voice library](https://www.assemblyai.com/docs/tts/voices)
  or a custom (cloned) voice. Slugs such as `"aai-linda-3"` also work, but can change, while ids
  don't. Without `voice`, the plugin uses Audrey in English (and when `language` isn't set); in
  another language, AssemblyAI picks that language's default voice.
- `language`: a code such as `"es"` or `"ja"`, or an English name such as `"cantonese"`, set
  independently of the voice. Set it to the language of the text: AssemblyAI doesn't detect it.
  Without it, a voice speaks its own language.
- `model`: leave it out unless you need a particular model. AssemblyAI then runs its default model,
  `assemblyai-tts-1-1` in every language, and `tts.model` reports which one it used. Set
  `model: 'assemblyai-tts-1'` to keep the model earlier versions of the plugin always used.
- `baseUrl`: the US data zone by default; `wss://tts.eu.assemblyai.com` keeps data in the EU.
- `wordTimestamps`: per-word timings (default `true`). With
  `AgentSession({ useTtsAlignedTranscript: true })`, LiveKit uses them to sync the transcript and to
  record an interrupted reply up to the word the user heard.

Call `tts.prewarm()` to open the session before the first reply.

#### Models and languages

| Model                              | Languages                                                                                                                                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assemblyai-tts-1-1` (the default) | English, Spanish, German, French, Italian, Portuguese, Japanese, Vietnamese, Chinese (Mandarin), Swedish, Dutch, Russian, Danish, Hindi, Arabic, Norwegian, Romanian, Finnish, Korean, Urdu, Catalan, Hebrew, Turkish, Cantonese and Afrikaans |
| `assemblyai-tts-1`                 | English, Spanish, German, French, Italian, Portuguese                                                                                                                                                                                          |

Each model speaks its voices in any of its languages, though a voice sounds best in its own
language. Library voices recorded in English, Spanish, German, French, Italian or Portuguese work
on both models, and voices recorded in the other 19 languages on `assemblyai-tts-1-1` only.

A custom (cloned) voice works only on the models it's ready on, and a session on another model is
refused with error 3014 (`voice_not_paired`). Without `model`, the session runs the default model,
so a custom voice that's ready only on `assemblyai-tts-1` needs `model: 'assemblyai-tts-1'`.

Language codes are mapped to AssemblyAI's language names: `"yue"`, `"zh-yue"`, `"zh-HK"` and
`"zh-MO"` select Cantonese, and the other Chinese codes (including `"cmn-HK"`) and `"mandarin"`
select Mandarin; `"nb"`, `"nn"`, `"nob"` and `"nno"` select Norwegian, and `"iw"` Hebrew.

In Japanese, Chinese and Cantonese, word timings come per Han or kana character, and the aligned
transcript keeps the text's own spacing, so it reads `我用iPhone15拍照。` rather than with a space
after every character.
