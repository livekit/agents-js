// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { llm } from '@livekit/agents';
import { ReadableStream } from 'node:stream/web';

/**
 * A Web Stream that never makes the protocol reader wait. With a limit, a push past
 * `limit` unread chunks throws.
 */
export class OutputQueue<T> {
  readonly stream: ReadableStream<T>;
  private controller!: ReadableStreamDefaultController<T>;
  private ended = false;

  constructor(
    onCancel: () => void,
    private readonly limit?: number,
  ) {
    this.stream = new ReadableStream<T>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        cancel: () => {
          this.ended = true;
          onCancel();
        },
      },
      limit === undefined ? undefined : { highWaterMark: limit },
    );
  }

  push(value: T): void {
    if (this.ended) return;
    if (this.limit !== undefined && (this.controller.desiredSize ?? 0) <= 0) {
      throw new llm.RealtimeError(`Prism output exceeds ${this.limit} queued chunks`);
    }
    this.controller.enqueue(value);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.controller.close();
  }

  discard(): void {
    discardOutput(this.controller);
    this.ended = true;
  }

  /**
   * End the queue for its owner. With `discard`, drop its unread output. Otherwise close
   * it and return a weak handle: the reader's stream keeps the output and the handle alive,
   * so `discardReleased` can still drop it, and a stream nobody holds is freed.
   */
  release(discard: boolean): ReleasedOutput | undefined {
    if (discard) {
      this.discard();
      return undefined;
    }
    this.close();
    return new WeakRef(this.controller);
  }
}

/** A closed queue's output that its reader may still hold. */
export type ReleasedOutput = WeakRef<ReadableStreamDefaultController<unknown>>;

/** Drop a released queue's unread output if a reader still holds it. */
export function discardReleased(output: ReleasedOutput): void {
  const controller = output.deref();
  if (controller) discardOutput(controller);
}

function discardOutput(controller: ReadableStreamDefaultController<unknown>): void {
  // Erroring releases queued audio as well as pending reads. A drained or errored
  // stream ignores it.
  controller.error(new llm.RealtimeError('Prism output was interrupted'));
}

/** FIFO for acknowledged mutations. Rejections do not poison later operations. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending >= 128) throw new llm.RealtimeError('Too many pending Prism operations');
    this.pending++;
    const result = this.tail.then(operation);
    this.tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.pending--;
      });
    return result;
  }

  async idle(): Promise<void> {
    await this.tail;
  }
}
