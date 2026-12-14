// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { SentenceTokenizer, splitSentences } from './blingfire.js';

// Fixtures and expected output mirror tests/test_tokenizer.py in the python agents repo;
// both run the same livekit-blingfire core, so they must stay in sync.
const TEXT =
  'Hi! ' +
  'LiveKit is a platform for live audio and video applications and services. \n\n' +
  'R.T.C stands for Real-Time Communication... again R.T.C. ' +
  'Mr. Theo is testing the sentence tokenizer. ' +
  '\nThis is a test. Another test. ' +
  'A short sentence.\n' +
  'A longer sentence that is longer than the previous sentence. ' +
  'f(x) = x * 2.54 + 42. ' +
  'Hey!\n Hi! Hello! ' +
  '\n\n' +
  'This is a sentence. 这是一个中文句子。これは日本語の文章です。' +
  '你好！LiveKit是一个直播音频和视频应用程序和服务的平台。' +
  '\nThis is a sentence contains   consecutive spaces.';

const EXPECTED_MIN_20 = [
  'Hi! LiveKit is a platform for live audio and video applications and services.',
  'R.T.C stands for Real-Time Communication... again R.T.C. Mr. Theo is testing the sentence tokenizer.',
  'This is a test. Another test.',
  'A short sentence. A longer sentence that is longer than the previous sentence. f(x) = x * 2.54 + 42.',
  'Hey! Hi! Hello! This is a sentence.',
  '这是一个中文句子。これは日本語の文章です。',
  '你好！LiveKit是一个直播音频和视频应用程序和服务的平台。',
  'This is a sentence contains   consecutive spaces.',
];

const NEWLINE_LIST_TEXT =
  'Keep the dressing clean and dry\n' +
  'Change it once a day after a bath\n' +
  'Call your nurse if you see redness or swelling';

const NEWLINE_LIST_EXPECTED = [
  'Keep the dressing clean and dry',
  'Change it once a day after a bath',
  'Call your nurse if you see redness or swelling',
];

const NEWLINE_EDGE_CASES: [string, string[]][] = [
  [
    'Keep the dressing clean and dry\r\nChange it once a day after a bath\r\nCall your nurse if you see redness',
    [
      'Keep the dressing clean and dry',
      'Change it once a day after a bath',
      'Call your nurse if you see redness',
    ],
  ],
  [
    'Keep the dressing clean and dry  \n\n\n  Change it once a day after a bath',
    ['Keep the dressing clean and dry', 'Change it once a day after a bath'],
  ],
  ['Step one\nStep two', ['Step one Step two']],
  [
    'Quick steps\nKeep the dressing clean and dry\nChange it once a day after a bath',
    ['Quick steps Keep the dressing clean and dry', 'Change it once a day after a bath'],
  ],
];

const LINE_START_INITIAL_CASES: [string, string[]][] = [
  [
    'Preferred provider\nJ. Smith will handle your request.',
    ['Preferred provider J. Smith will handle your request.'],
  ],
  [
    'Preferred provider\r\nJ. Smith will handle your request.',
    ['Preferred provider J. Smith will handle your request.'],
  ],
  ['Line one\nJ. Smith arrived.', ['Line one J. Smith arrived.']],
  ['Line one\r\nJ. Smith arrived.', ['Line one J. Smith arrived.']],
  [
    'Keep the dressing clean and dry\nJ. Smith will handle your request.',
    ['Keep the dressing clean and dry', 'J. Smith will handle your request.'],
  ],
  [
    'Preferred provider\nJ. Smith will handle your request. Please call tomorrow.',
    ['Preferred provider J. Smith will handle your request.', 'Please call tomorrow.'],
  ],
  [
    'Preferred provider\r\nJ. Smith will handle your request.\r\nPlease call tomorrow.',
    ['Preferred provider J. Smith will handle your request.', 'Please call tomorrow.'],
  ],
];

const MULTILINGUAL_SENT_CASES: [string, string[]][] = [
  // Arabic question mark
  [
    'هل تريد حجز موعد غداً؟ لدينا مواعيد متاحة في الصباح.',
    ['هل تريد حجز موعد غداً؟', 'لدينا مواعيد متاحة في الصباح.'],
  ],
  // Urdu full stop
  ['آپ کیسے ہیں۔ میں ٹھیک ہوں۔', ['آپ کیسے ہیں۔', 'میں ٹھیک ہوں۔']],
  // Devanagari danda (Hindi)
  ['आप कैसे हैं। मैं ठीक हूँ। धन्यवाद', ['आप कैसे हैं।', 'मैं ठीक हूँ।', 'धन्यवाद']],
  // Devanagari double danda
  ['श्लोक एक॥ श्लोक दो॥', ['श्लोक एक॥', 'श्लोक दो॥']],
  // Bengali also uses the danda
  ['আপনি কেমন আছেন। আমি ভালো আছি।', ['আপনি কেমন আছেন।', 'আমি ভালো আছি।']],
  // the closing quote stays with the sentence it ends
  ['वह बोली “मैं ठीक हूँ।” अगला वाक्य।', ['वह बोली “मैं ठीक हूँ।”', 'अगला वाक्य।']],
];

// push the text in chunks of arbitrary length (1-4)
function chunked(text: string): string[] {
  const pattern = [1, 2, 4];
  const chunks: string[] = [];
  for (let i = 0; text; i++) {
    const size = pattern[i % pattern.length]!;
    chunks.push(text.slice(0, size));
    text = text.slice(size);
  }
  return chunks;
}

describe('blingfire.SentenceTokenizer', () => {
  it('tokenizes sentences', () => {
    expect(new SentenceTokenizer({ minSentenceLength: 20 }).tokenize(TEXT)).toStrictEqual(
      EXPECTED_MIN_20,
    );
  });

  it('stream tokenizes sentences', async () => {
    const stream = new SentenceTokenizer({ minSentenceLength: 20 }).stream();
    for (const chunk of chunked(TEXT)) stream.pushText(chunk);
    stream.endInput();

    const tokens: string[] = [];
    for await (const ev of stream) tokens.push(ev.token);
    expect(tokens).toStrictEqual(EXPECTED_MIN_20);
  });

  it.each(MULTILINGUAL_SENT_CASES)('splits on non-latin terminators: %s', (text, expected) => {
    expect(new SentenceTokenizer({ minSentenceLength: 1 }).tokenize(text)).toStrictEqual(expected);
  });

  it('emits a hindi sentence before end of input', async () => {
    // the first sentence must reach TTS while the LLM is still generating
    const stream = new SentenceTokenizer().stream();
    for (const word of 'आप कैसे हैं, आज का दिन कैसा रहा। मैं ठीक हूँ, धन्यवाद आपका'.split(' ')) {
      stream.pushText(word + ' ');
    }

    const { value } = await stream.next();
    expect(value!.token).toBe('आप कैसे हैं, आज का दिन कैसा रहा।');
    stream.close();
  });

  it('retainFormat tokens slice back to the source text', () => {
    // offsets are UTF-16 code units, so astral characters (surrogate pairs) must not shift
    // the spans; joining the retained tokens must give back the input exactly
    const text = 'I love 🎉🎉 parties.\nNext sentence here. 𝒳 marks the spot. Bye';
    const tokens = new SentenceTokenizer({ minSentenceLength: 1, retainFormat: true }).tokenize(
      text,
    );
    expect(tokens.length).toBeGreaterThan(1);
    expect(tokens.join('')).toBe(text);
  });

  it('returns nothing for blank text', () => {
    expect(new SentenceTokenizer().tokenize('')).toStrictEqual([]);
    expect(new SentenceTokenizer().tokenize(' \n ')).toStrictEqual([]);
  });

  it('splits on line breaks', () => {
    expect(new SentenceTokenizer().tokenize(NEWLINE_LIST_TEXT)).toStrictEqual(
      NEWLINE_LIST_EXPECTED,
    );
  });

  it.each(NEWLINE_EDGE_CASES)('handles line break edge case: %s', (text, expected) => {
    expect(new SentenceTokenizer().tokenize(text)).toStrictEqual(expected);
  });

  it.each([
    [
      NEWLINE_LIST_TEXT,
      [
        'Keep the dressing clean and dry\n',
        'Change it once a day after a bath\n',
        'Call your nurse if you see redness or swelling',
      ],
    ],
    [
      'Keep the dressing clean and dry\n\nChange it once a day after a bath',
      ['Keep the dressing clean and dry\n', '\nChange it once a day after a bath'],
    ],
  ] as [string, string[]][])('retains formatting across line breaks: %s', (text, expected) => {
    const tokens = new SentenceTokenizer({ retainFormat: true }).tokenize(text);
    expect(tokens).toStrictEqual(expected);
    expect(tokens.join('')).toBe(text);
  });

  it.each([
    [
      'Keep the dressing clean and dry\n',
      'Change it once a day after a bath\n',
      'Call your nurse if you see redness or swelling',
    ],
    [
      'Keep the dressing ',
      'clean and dry\nChange ',
      'it once a day ',
      'after a bath\nCall your ',
      'nurse if you see redness or swelling',
    ],
    [
      'Keep the dressing clean and dry\r\n',
      '\r\n',
      'Change it once a day after a bath\n\n',
      'Call your nurse if you see redness or swelling',
    ],
  ])('emits lines before end of input: %s', async (...chunks: string[]) => {
    const stream = new SentenceTokenizer().stream();
    stream.pushText(chunks[0]!);
    stream.pushText(chunks[1]!);
    const remaining = chunks[1]!.trim() === '' ? chunks.slice(3) : chunks.slice(2);
    if (chunks[1]!.trim() === '') stream.pushText(chunks[2]!);

    const first = await stream.next();
    expect(first.value!.token).toBe(NEWLINE_LIST_EXPECTED[0]);

    for (const chunk of remaining) stream.pushText(chunk);
    stream.endInput();
    const rest: string[] = [];
    for await (const ev of stream) rest.push(ev.token);
    expect([first.value!.token, ...rest]).toStrictEqual(NEWLINE_LIST_EXPECTED);
  });

  it('keeps line break offsets accurate', () => {
    const text =
      'Keep the dressing clean and dry\n\nChange it once a day after a bath\r\nCall your nurse if you see redness';
    const spans = splitSentences(text, 20, false);
    expect(spans.map(([sentence]) => sentence)).toStrictEqual([
      'Keep the dressing clean and dry',
      'Change it once a day after a bath',
      'Call your nurse if you see redness',
    ]);
    expect(spans[0]![1]).toBe(0);
    expect(spans.at(-1)![2]).toBe(text.length);
    for (const [sentence, start, end] of spans) {
      expect(text.slice(start, end).trim()).toBe(sentence);
    }
    for (let i = 1; i < spans.length; i++) expect(spans[i - 1]![2]).toBe(spans[i]![1]);
  });

  it('handles line breaks with XML-aware tokenization', () => {
    const tokenizer = new SentenceTokenizer({ minSentenceLength: 20, xmlAware: true });
    const text =
      'Keep the dressing clean and dry\n' +
      '<expr type="emotion" label="warm"/>Change it once a day after a bath';
    expect(tokenizer.tokenize(text)).toStrictEqual([
      'Keep the dressing clean and dry',
      '<expr type="emotion" label="warm"/>Change it once a day after a bath',
    ]);
    const wrapped =
      '<whisper>Keep the dressing clean and dry\nChange it once a day after a bath</whisper>';
    expect(tokenizer.tokenize(wrapped)).toStrictEqual([wrapped]);
  });

  it.each([
    [
      'The placeholder is <nel>. Then continue with the next step.',
      ['The placeholder is <nel>.', 'Then continue with the next step.'],
    ],
    [
      'The placeholder is <nel>\nThen continue with the next step.',
      ['The placeholder is <nel>', 'Then continue with the next step.'],
    ],
  ] as [string, string[]][])(
    'streams while preserving literal <nel>: %s',
    async (text, expected) => {
      const stream = new SentenceTokenizer().stream();
      for (const chunk of chunked(text)) stream.pushText(chunk);
      stream.endInput();
      const emitted: string[] = [];
      for await (const ev of stream) emitted.push(ev.token);
      expect(emitted).toStrictEqual(expected);
    },
  );

  it.each(LINE_START_INITIAL_CASES)('preserves line-start initials: %s', async (text, expected) => {
    const tokenizer = new SentenceTokenizer();
    expect(tokenizer.tokenize(text)).toStrictEqual(expected);
    const stream = tokenizer.stream();
    for (const chunk of chunked(text)) stream.pushText(chunk);
    stream.endInput();
    const emitted: string[] = [];
    for await (const ev of stream) emitted.push(ev.token);
    expect(emitted).toStrictEqual(expected);
  });
});
