// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

const OUTCOME_TAGS = ['lk.success', 'lk.fail'] as const;

function isOutcomeTag(tag: string): boolean {
  return (OUTCOME_TAGS as readonly string[]).includes(tag);
}

/** Tag sessions with metadata for observability. */
export class Tagger {
  private readonly _tags = new Set<string>();
  private _outcomeReason?: string;

  /** Mark the session as successful. */
  success(reason?: string): void {
    this._tags.delete('lk.fail');
    this._tags.add('lk.success');
    this._outcomeReason = reason;
  }

  /** Mark the session as failed. */
  fail(reason?: string): void {
    this._tags.delete('lk.success');
    this._tags.add('lk.fail');
    this._outcomeReason = reason;
  }

  /**
   * Add a tag to the session.
   *
   * Adding `lk.success` or `lk.fail` replaces the current outcome and clears its reason.
   */
  add(tag: string): void {
    if (isOutcomeTag(tag)) {
      // keep the outcome tags mutually exclusive, like success()/fail() do
      for (const outcomeTag of OUTCOME_TAGS) {
        this._tags.delete(outcomeTag);
      }
      this._outcomeReason = undefined;
    }
    this._tags.add(tag);
  }

  /**
   * Remove a tag from the session.
   *
   * Removing the current `lk.success` or `lk.fail` tag also clears the outcome reason.
   */
  remove(tag: string): void {
    if (this._tags.delete(tag) && isOutcomeTag(tag)) {
      this._outcomeReason = undefined;
    }
  }

  /** All current tags. */
  get tags(): Set<string> {
    return new Set(this._tags);
  }

  /** Reason for the success or failure outcome. */
  get outcomeReason(): string | undefined {
    return this._outcomeReason;
  }
}
