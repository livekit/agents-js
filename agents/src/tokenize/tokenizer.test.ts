// SPDX-FileCopyrightText: 2024 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { SentenceTokenizer, WordTokenizer, hyphenateWord } from './basic/index.js';
import { splitParagraphs } from './basic/paragraph.js';
import { splitSentences } from './basic/sentence.js';

const TEXT =
  'Hi! ' +
  'LiveKit is a platform for live audio and video applications and services. ' +
  'R.T.C stands for Real-Time Communication... again R.T.C. ' +
  'Mr. Theo is testing the sentence tokenizer. ' +
  'This is a test. Another test. ' +
  'A short sentence. ' +
  'A longer sentence that is longer than the previous sentence. ' +
  'Find additional resources on livekit.com. ' +
  'Find additional resources on docs.livekit.com. ' +
  'f(x) = x * 2.54 + 42. ' +
  'Hey! Hi! Hello! ';

const EXPECTED_MIN_20 = [
  'Hi! LiveKit is a platform for live audio and video applications and services.',
  'R.T.C stands for Real-Time Communication... again R.T.C.',
  'Mr. Theo is testing the sentence tokenizer.',
  'This is a test. Another test.',
  'A short sentence. A longer sentence that is longer than the previous sentence.',
  'Find additional resources on livekit.com.',
  'Find additional resources on docs.livekit.com.',
  'f(x) = x * 2.54 + 42.',
  'Hey! Hi! Hello!',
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

const WORDS_TEXT = 'This is a test. Blabla another test! multiple consecutive spaces:     done';
const WORDS_EXPECTED = [
  'This',
  'is',
  'a',
  'test',
  'Blabla',
  'another',
  'test',
  'multiple',
  'consecutive',
  'spaces',
  'done',
];

const WORDS_PUNCT_TEXT =
  'This is <phoneme alphabet="cmu-arpabet" ph="AE K CH UW AH L IY">actually</phoneme> tricky to handle.';
const WORDS_PUNCT_EXPECTED = [
  'This',
  'is',
  '<phoneme',
  'alphabet="cmu-arpabet"',
  'ph="AE',
  'K',
  'CH',
  'UW',
  'AH',
  'L',
  'IY">actually</phoneme>',
  'tricky',
  'to',
  'handle.',
];

const HYPHENATOR_TEXT = ['Segment', 'expected', 'communication', 'window', 'welcome', 'bedroom'];
const HYPHENATOR_EXPECTED = [
  ['Seg', 'ment'],
  ['ex', 'pect', 'ed'],
  ['com', 'mu', 'ni', 'ca', 'tion'],
  ['win', 'dow'],
  ['wel', 'come'],
  ['bed', 'room'],
];

const PARAGRAPH_TEST_CASES: [string, [string, number, number][]][] = [
  ['Single paragraph.', [['Single paragraph.', 0, 17]]],
  [
    'Paragraph 1.\n\nParagraph 2.',
    [
      ['Paragraph 1.', 0, 12],
      ['Paragraph 2.', 14, 26],
    ],
  ],
  [
    'Para 1.\n\nPara 2.\n\nPara 3.',
    [
      ['Para 1.', 0, 7],
      ['Para 2.', 9, 16],
      ['Para 3.', 18, 25],
    ],
  ],
  ['\n\nParagraph with leading newlines.', [['Paragraph with leading newlines.', 2, 34]]],
  ['Paragraph with trailing newlines.\n\n', [['Paragraph with trailing newlines.', 0, 33]]],
  [
    '\n\n  Paragraph with leading and trailing spaces.  \n\n',
    [['Paragraph with leading and trailing spaces.', 4, 47]],
  ],
  [
    'Para 1.\n\n\n\nPara 2.', // Multiple newlines between paragraphs
    [
      ['Para 1.', 0, 7],
      ['Para 2.', 11, 18],
    ],
  ],
  [
    'Para 1.\n \n \nPara 2.', // Newlines with spaces between paragraphs
    [
      ['Para 1.', 0, 7],
      ['Para 2.', 12, 19],
    ],
  ],
  [
    '', // Empty string
    [],
  ],
  [
    '\n\n\n', // Only newlines
    [],
  ],
  [
    'Line 1\nLine 2\nLine 3', // Single paragraph with newlines
    [['Line 1\nLine 2\nLine 3', 0, 20]],
  ],
];

describe('tokenizer', () => {
  describe('SentenceTokenizer', () => {
    const tokenizer = new SentenceTokenizer();

    it('should tokenize sentences correctly', () => {
      expect(tokenizer.tokenize(TEXT).every((x, i) => EXPECTED_MIN_20[i] === x)).toBeTruthy();
    });

    it('should split Hindi sentences on the danda (।)', () => {
      const text =
        'आज मौसम बहुत अच्छा है और धूप भी निकली है। ' +
        'मुझे गरम चाय के साथ समोसे बहुत पसंद हैं। ' +
        'शाम को हम सब पार्क में टहलने जाएंगे।';
      expect(tokenizer.tokenize(text)).toStrictEqual([
        'आज मौसम बहुत अच्छा है और धूप भी निकली है।',
        'मुझे गरम चाय के साथ समोसे बहुत पसंद हैं।',
        'शाम को हम सब पार्क में टहलने जाएंगे।',
      ]);
    });

    it('should keep closing quotes with the Hindi sentence they end', () => {
      const text =
        'वह बोली “आज मौसम बहुत अच्छा है।” फिर हम पार्क में टहलने गए। ' +
        'उन्होंने कहा “शांति ही सबसे बड़ा धर्म है॥” इसके बाद सब चुप हो गए और ध्यान करने लगे॥';
      expect(tokenizer.tokenize(text)).toStrictEqual([
        'वह बोली “आज मौसम बहुत अच्छा है।”',
        'फिर हम पार्क में टहलने गए।',
        'उन्होंने कहा “शांति ही सबसे बड़ा धर्म है॥”',
        'इसके बाद सब चुप हो गए और ध्यान करने लगे॥',
      ]);
    });

    it('should not consume a straight quote opening the next Hindi sentence', () => {
      const opening =
        'आज मौसम बहुत अच्छा है और धूप भी निकली है।"चलो पार्क चलते हैं" कहकर वह बाहर निकल गई।';
      expect(tokenizer.tokenize(opening)).toStrictEqual([
        'आज मौसम बहुत अच्छा है और धूप भी निकली है।',
        '"चलो पार्क चलते हैं" कहकर वह बाहर निकल गई।',
      ]);
      const closing = 'वह बोली "आज मौसम बहुत अच्छा है।" फिर हम पार्क में टहलने गए।';
      expect(tokenizer.tokenize(closing)).toStrictEqual([
        'वह बोली "आज मौसम बहुत अच्छा है।"',
        'फिर हम पार्क में टहलने गए।',
      ]);
    });

    it('should keep nested straight closing quotes with the Hindi sentence they end', () => {
      const text = 'उसने कहा, "माँ ने कहा, \'समय पर घर आ जाना।\'" फिर वह काम पर चला गया।';
      expect(tokenizer.tokenize(text)).toStrictEqual([
        'उसने कहा, "माँ ने कहा, \'समय पर घर आ जाना।\'"',
        'फिर वह काम पर चला गया।',
      ]);
    });

    it('should stream tokenize sentences correctly', async () => {
      const pattern = [1, 2, 4];
      let text = TEXT;
      const chunks = [];
      const patternIter = Array(Math.ceil(text.length / pattern.reduce((sum, num) => sum + num, 0)))
        .fill(pattern)
        .flat()
        [Symbol.iterator]();

      for (const size of patternIter) {
        if (!text) break;
        chunks.push(text.slice(undefined, size));
        text = text.slice(size);
      }
      const stream = tokenizer.stream();
      for (const chunk of chunks) {
        stream.pushText(chunk);
      }
      stream.endInput();
      stream.close();

      for (const x of EXPECTED_MIN_20) {
        await stream.next().then((value) => {
          if (value.value) {
            expect(value.value.token).toStrictEqual(x);
          }
        });
      }
    });

    it('splits on line breaks', () => {
      expect(tokenizer.tokenize(NEWLINE_LIST_TEXT)).toStrictEqual(NEWLINE_LIST_EXPECTED);
    });

    it.each(NEWLINE_EDGE_CASES)('handles line break edge case: %s', (text, expected) => {
      expect(tokenizer.tokenize(text)).toStrictEqual(expected);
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
      const stream = tokenizer.stream();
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
      const spans = splitSentences(text, 20);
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

    it.each([false, true])(
      'preserves literal <nel> and offsets (retainFormat=%s)',
      (retainFormat) => {
        const text = 'The placeholder is <nel>. Then continue with the next step.';
        const spans = splitSentences(text, 20, retainFormat);
        expect(spans).toStrictEqual([
          ['The placeholder is <nel>.', 0, 25],
          [
            retainFormat
              ? ' Then continue with the next step.'
              : 'Then continue with the next step.',
            25,
            text.length,
          ],
        ]);

        const withNewline = 'The placeholder is <nel>\nThen continue with the next step.';
        expect(splitSentences(withNewline, 20, retainFormat)).toStrictEqual([
          [retainFormat ? 'The placeholder is <nel>\n' : 'The placeholder is <nel>', 0, 25],
          ['Then continue with the next step.', 25, withNewline.length],
        ]);
      },
    );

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
        const stream = tokenizer.stream();
        for (const chunk of chunked(text)) stream.pushText(chunk);
        stream.endInput();
        const emitted: string[] = [];
        for await (const ev of stream) emitted.push(ev.token);
        expect(emitted).toStrictEqual(expected);
      },
    );

    it.each(LINE_START_INITIAL_CASES)(
      'preserves line-start initials: %s',
      async (text, expected) => {
        expect(tokenizer.tokenize(text)).toStrictEqual(expected);
        const stream = tokenizer.stream();
        for (const chunk of chunked(text)) stream.pushText(chunk);
        stream.endInput();
        const emitted: string[] = [];
        for await (const ev of stream) emitted.push(ev.token);
        expect(emitted).toStrictEqual(expected);
      },
    );

    it.each([
      'Preferred provider\nJ. Smith will handle your request.',
      'Preferred provider\r\nJ. Smith will handle your request.',
    ])('retainFormat preserves line-start initials: %s', (text) => {
      const tokens = new SentenceTokenizer({ retainFormat: true }).tokenize(text);
      expect(tokens).toStrictEqual([text]);
      expect(tokens.join('')).toBe(text);
      expect(new SentenceTokenizer({ minSentenceLength: 1 }).tokenize(text)).toStrictEqual([
        'Preferred provider',
        'J. Smith will handle your request.',
      ]);
    });
  });
  describe('WordTokenizer', () => {
    const tokenizer = new WordTokenizer();

    it('should tokenize words correctly', () => {
      expect(tokenizer.tokenize(WORDS_TEXT).every((x, i) => WORDS_EXPECTED[i] === x)).toBeTruthy();
    });

    it('should stream tokenize words correctly', async () => {
      const pattern = [1, 2, 4];
      let text = WORDS_TEXT;
      const chunks = [];
      const patternIter = Array(Math.ceil(text.length / pattern.reduce((sum, num) => sum + num, 0)))
        .fill(pattern)
        .flat()
        [Symbol.iterator]();

      for (const size of patternIter) {
        if (!text) break;
        chunks.push(text.slice(undefined, size));
        text = text.slice(size);
      }
      const stream = tokenizer.stream();
      for (const chunk of chunks) {
        stream.pushText(chunk);
      }
      stream.endInput();
      stream.close();

      for (const x of WORDS_EXPECTED) {
        await stream.next().then((value) => {
          if (value.value) {
            expect(value.value.token).toStrictEqual(x);
          }
        });
      }
    });

    describe('punctuation handling', () => {
      const tokenizerPunct = new WordTokenizer(false);

      it('should tokenize words correctly', () => {
        expect(
          tokenizerPunct.tokenize(WORDS_PUNCT_TEXT).every((x, i) => WORDS_PUNCT_EXPECTED[i] === x),
        ).toBeTruthy();
      });

      it('should stream tokenize words correctly', async () => {
        const pattern = [1, 2, 4];
        let text = WORDS_PUNCT_TEXT;
        const chunks = [];
        const patternIter = Array(
          Math.ceil(text.length / pattern.reduce((sum, num) => sum + num, 0)),
        )
          .fill(pattern)
          .flat()
          [Symbol.iterator]();

        for (const size of patternIter) {
          if (!text) break;
          chunks.push(text.slice(undefined, size));
          text = text.slice(size);
        }
        const stream = tokenizerPunct.stream();
        for (const chunk of chunks) {
          stream.pushText(chunk);
        }
        stream.endInput();
        stream.close();

        for (const x of WORDS_PUNCT_EXPECTED) {
          await stream.next().then((value) => {
            if (value.value) {
              expect(value.value.token).toStrictEqual(x);
            }
          });
        }
      });

      it.each([
        ['مرحبا، كيف حالك؟', ['مرحبا', 'كيف', 'حالك']],
        ['تم الحجز؛ شكراً', ['تم', 'الحجز', 'شكراً']],
        ['آپ کیسے ہیں۔', ['آپ', 'کیسے', 'ہیں']],
        ['आप कैसे हैं।', ['आप', 'कैसे', 'हैं']],
        ['你好，我很好。', ['你好我很好']],
      ])('ignores non-ASCII punctuation in %s', (text, expected) => {
        expect(new WordTokenizer(true).tokenize(text)).toEqual(expected);
      });
    });
  });
  describe('hyphenateWord', () => {
    it('should hyphenate correctly', () => {
      HYPHENATOR_TEXT.forEach((x, i) => {
        expect(hyphenateWord(x)).toStrictEqual(HYPHENATOR_EXPECTED[i]);
      });
    });
  });
  describe('splitParagraphs', () => {
    it('should tokenize paragraphs correctly', () => {
      PARAGRAPH_TEST_CASES.forEach(([a, b]) => {
        expect(splitParagraphs(a)).toStrictEqual(b);
      });
    });
  });
});
