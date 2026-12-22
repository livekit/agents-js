// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Tagger } from './observability.js';

describe('Tagger', () => {
  it('adding a reserved tag replaces the previous verdict and clears its reason', () => {
    const tagger = new Tagger();
    tagger.fail('no booking');

    tagger.add('lk.success');

    expect(tagger.tags).toEqual(new Set(['lk.success']));
    expect(tagger.outcomeReason).toBeUndefined();

    tagger.success('booked');
    tagger.add('lk.fail');

    expect(tagger.tags).toEqual(new Set(['lk.fail']));
    expect(tagger.outcomeReason).toBeUndefined();
  });

  it('re-adding the active reserved tag clears its reason', () => {
    const tagger = new Tagger();
    tagger.success('booked');

    tagger.add('lk.success');

    expect(tagger.tags).toEqual(new Set(['lk.success']));
    expect(tagger.outcomeReason).toBeUndefined();
  });

  it('removing the active reserved tag clears the verdict and its reason', () => {
    const tagger = new Tagger();
    tagger.fail('no booking');

    tagger.remove('lk.fail');

    expect(tagger.tags).toEqual(new Set());
    expect(tagger.outcomeReason).toBeUndefined();
  });

  it('removing the absent opposite reserved tag keeps the verdict and its reason', () => {
    const tagger = new Tagger();
    tagger.success('booked');

    tagger.remove('lk.fail');

    expect(tagger.tags).toEqual(new Set(['lk.success']));
    expect(tagger.outcomeReason).toBe('booked');
  });

  it('adding or removing custom tags keeps the verdict and its reason', () => {
    const tagger = new Tagger();
    tagger.fail('no booking');

    tagger.add('language:es');
    tagger.add('voicemail:true');
    tagger.remove('voicemail:true');
    tagger.remove('missing:tag');

    expect(tagger.tags).toEqual(new Set(['lk.fail', 'language:es']));
    expect(tagger.outcomeReason).toBe('no booking');
  });

  it('returns a defensive copy of the tags', () => {
    const tagger = new Tagger();
    tagger.add('language:es');

    tagger.tags.add('injected');
    tagger.tags.delete('language:es');

    expect(tagger.tags).toEqual(new Set(['language:es']));
  });
});
