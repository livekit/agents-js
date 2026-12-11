// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Expressive tags in streamed text.
 *
 * The expressive voices (`hx_…` Hinglish v5, `x_…` English (US)) take direction inside the text:
 * a mood is a pair around words (`<warm> … </warm>`), a sound or a pause is one tag at a point
 * (`<laughs>`, `<pause>`). The server treats every WebSocket message as its own utterance, so a
 * mood opened in one sentence does not carry into the next and a message that holds nothing but a
 * mood tag is refused (`400 nothing to say`). {@link TagCarry} keeps a reply that the plugin cuts
 * into sentences reading the way it was written.
 *
 * @internal
 */

/** The 82 moods: a pair of tags around the words they colour. */
export const MOODS: ReadonlySet<string> = new Set(
  (
    'whispers shouts slow fast softly enunciated highpitch lowpitch happy excited cheerful ' +
    'delighted playful amused proud enthusiastic lively warm tender loving grateful reassuring ' +
    'soothing encouraging friendly hopeful relieved empathetic calm confident serious professional ' +
    'authoritative determined polite sad melancholic lonely disappointed tired worried nervous ' +
    'hesitant apologetic nostalgic gloomy heartbroken anxious doubtful confused embarrassed shy ' +
    'guilty ashamed angry frustrated annoyed sarcastic stern urgent panicked fearful furious bitter ' +
    'jealous contemptuous disgusted mocking smug desperate pleading terrified cold indifferent ' +
    'bored dramatic mysterious suspicious surprised shocked awed curious'
  ).split(' '),
);

/** The 17 sounds: one tag at the point where the sound happens. */
export const SOUNDS: ReadonlySet<string> = new Set(
  (
    'laughs chuckles giggles sighs gasps breath clearsthroat inhale exhale tsk hums coughs ' +
    'sniffs groans yawns cries snorts'
  ).split(' '),
);

const PAUSES: ReadonlySet<string> = new Set(['pause', 'longpause']);
const INTENSITY: ReadonlySet<string> = new Set(['slightly', 'very']);
const isTag = (name: string) =>
  MOODS.has(name) ||
  SOUNDS.has(name) ||
  PAUSES.has(name) ||
  INTENSITY.has(name) ||
  name === 'neutral';

const TAG = /<(\/?)([A-Za-z]+)>/g;

/** True for a voice that reads tags: `hx_…` (Hinglish v5) or `x_…` (English (US)). */
export const isExpressive = (voice: string): boolean =>
  voice.startsWith('hx_') || voice.startsWith('x_');

/**
 * The mood tag that plays `expression` on an expressive voice, `undefined` for neutral. `whisper`
 * is the `whispers` mood; any of the 82 moods is accepted as is. Anything else throws.
 */
export const expressionMood = (expression: string | undefined): string | undefined => {
  let e = (expression ?? '').trim().toLowerCase();
  if (e === '' || e === 'neutral') return undefined;
  if (e === 'whisper') e = 'whispers';
  if (!MOODS.has(e)) {
    throw new Error(
      `expression '${expression}' is not a mood of the expressive voices; use neutral, excited, ` +
        'sad, whisper or one of the 82 moods (warm, calm, whispers, …)',
    );
  }
  return e;
};

/** Remove the expressive tags, for a voice that would read them out as words. */
export const stripTags = (text: string): string =>
  text
    .replace(TAG, (whole, _slash: string, name: string) => (isTag(name.toLowerCase()) ? '' : whole))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

// Only the expressive tags are markup; anything else in angle brackets (`<button>`) is text.
const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(stripTags(text));

/**
 * Wraps every stretch of words that no mood covers in `mood`. A stretch runs over words, sounds and
 * pauses outside any mood pair, so a request that holds several sentences gets the mood on each
 * untagged one, and words after a closing tag get it too.
 */
const withFallbackMood = (text: string, mood: string): string => {
  const out: string[] = [];
  let run: string[] = [];
  const depth: string[] = [];
  const endRun = () => {
    const piece = run.join('');
    out.push(hasWords(piece) ? ` <${mood}> ${piece.trim()} </${mood}> ` : piece);
    run = [];
  };
  let pos = 0;
  for (const m of text.matchAll(TAG)) {
    const before = text.slice(pos, m.index);
    pos = m.index! + m[0].length;
    (depth.length ? out : run).push(before);
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    if (MOODS.has(name) || INTENSITY.has(name)) {
      if (!depth.length) endRun();
      out.push(m[0]);
      if (MOODS.has(name)) {
        if (!closing) depth.push(name);
        else depth.pop();
      }
    } else {
      (depth.length ? out : run).push(m[0]);
    }
  }
  (depth.length ? out : run).push(text.slice(pos));
  endRun();
  return out
    .join('')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
};

/**
 * Carries tags across the sentences of one streamed reply.
 *
 * - A mood still open at the end of a sentence is reopened at the start of the next one, with its
 *   intensity word (`<very> <happy>`), so it lasts until its closing tag as written.
 * - A sentence with no words, only tags (`</warm>` cut off after the full stop, a lone `<laughs>`),
 *   is not sent on its own: its sounds and pauses move to the start of the next sentence and its
 *   closing tags simply close the mood. Sounds left at the very end come back from `finish()`.
 * - `expression` (a mood name, given per sentence) colours every sentence with no mood of its own.
 *
 * @internal
 */
export class TagCarry {
  #open: string | undefined;
  #intensity: string | undefined;
  #pending = '';

  /** The text to send for `sentence`, or `undefined` when it holds only tags. */
  prepare(sentence: string, expression?: string): string | undefined {
    let carried = '';
    const open = this.#open;
    const closesFirst =
      open === undefined ? null : new RegExp(`^\\s*</${open}>`, 'i').exec(sentence);
    if (closesFirst) {
      // The carried mood ends right here: nothing to reopen, and the closer is spent.
      sentence = sentence.slice(closesFirst[0].length);
      this.#open = undefined;
      this.#intensity = undefined;
    } else if (open !== undefined) {
      carried = (this.#intensity ? `<${this.#intensity}> ` : '') + `<${open}> `;
    }
    const text = `${carried}${this.#pending}${sentence}`.trim();
    this.#pending = '';

    let intensity: string | undefined;
    for (const m of text.matchAll(TAG)) {
      const closing = m[1] === '/';
      const name = m[2]!.toLowerCase();
      if (INTENSITY.has(name) && !closing) {
        intensity = name;
        continue;
      }
      if (MOODS.has(name)) {
        if (closing) {
          if (this.#open === name) {
            this.#open = undefined;
            this.#intensity = undefined;
          }
        } else {
          this.#open = name;
          this.#intensity = intensity;
        }
      }
      intensity = undefined;
    }

    if (!hasWords(text)) {
      const kept = [...text.matchAll(TAG)]
        .filter(
          (m) =>
            m[1] === '' && (SOUNDS.has(m[2]!.toLowerCase()) || PAUSES.has(m[2]!.toLowerCase())),
        )
        .map((m) => m[0]);
      this.#pending = kept.length ? kept.join(' ') + ' ' : '';
      return undefined;
    }
    return expression ? withFallbackMood(text, expression) : text;
  }

  /** End of the input: sounds and pauses still waiting for words, sent on their own, if any. */
  finish(): string | undefined {
    const tail = this.#pending.trim();
    this.#pending = '';
    return tail || undefined;
  }
}
