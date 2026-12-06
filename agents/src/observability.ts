// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0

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

  /** Add a tag to the session. */
  add(tag: string): void {
    this._tags.add(tag);
  }

  /** Remove a tag from the session. */
  remove(tag: string): void {
    this._tags.delete(tag);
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
