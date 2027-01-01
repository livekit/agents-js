// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/** Language of the speech: `hi` Hindi and Hinglish, `en` English, `auto` whichever is spoken. */
export type STTLanguages = 'hi' | 'en' | 'auto';

/**
 * How a transcript is written: `native` Hindi in Devanagari and English in Latin letters, `roman`
 * everything in Latin letters, `deva` everything in Devanagari.
 */
export type STTScripts = 'native' | 'roman' | 'deva';

/** What the user is asked for, which decides how numbers are written. */
export type STTExpect = 'free' | 'digits' | 'amount' | 'date' | 'time';

/**
 * A few of the voice ids. `GET /v1/voices` on the API lists every voice of the key with its
 * language, gender and the expressions it carries; any id from that list is accepted.
 */
export type TTSVoices =
  | 'saanvi'
  | 'sahil'
  | 'meera'
  | 'mahesh'
  | 'ananya'
  | 'arjun'
  | 'kiara'
  | 'kevin'
  | 'hx6_bela'
  | 'hx6_sahil';

/**
 * Expression of the delivery (the API's `style` field). `neutral` sends nothing and plays the
 * voice as is. A voice without the requested expression plays neutral; any other name is refused.
 */
export type TTSExpressions = 'neutral' | 'excited' | 'sad' | 'whisper';

/**
 * How digits are read in Hinglish text: `hi` Hindi number words, `mixed` codes / OTPs / phone
 * numbers in English digit names with amounts in Hindi, `en` English number words with Indian
 * grouping, `auto` picks `en` when the text has Latin words and `hi` otherwise. English voices
 * ignore it.
 */
export type TTSDigits = 'auto' | 'hi' | 'mixed' | 'en';

/**
 * Output chain profile. `telephony` adds a 300 Hz high-pass, a presence lift and a de-esser tuned
 * for 8 kHz mu-law / PSTN delivery.
 */
export type TTSProfiles = 'default' | 'telephony';

/**
 * Typed Roman Hindi: `auto` (server default) reads "aapka order kal aayega" as Hindi, `off` reads
 * Latin words as written.
 */
export type TTSRomanHindi = 'auto' | 'off';
