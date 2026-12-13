// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import type * as apiProto from './api_proto.js';

/** @internal */
export interface XaiInputTurnTrackerHost {
  readonly tracksInputTurns: boolean;
  hasRemoteItem(itemId: string): boolean;
  resolveDeletedItemId(itemId: string): string;
  onFlush(event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent): void;
}

/** @internal */
export interface XaiServerEventLike {
  type?: string;
  item_id?: string;
  content_index?: number;
  delta?: string;
  transcript?: string;
  response?: { id?: string };
  error?: { code?: string; event_id?: string };
}

interface ActiveItemEpoch {
  epoch: number;
  fromCommit: boolean;
}

/** @internal */
export class XaiInputTurnTracker {
  private pendingTranscription?: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent;
  private pendingTranscriptionEpoch = 0;
  // false once the held turn resumes speaking or receives an interim update, until a new completion lands
  private pendingTranscriptionStable = false;
  private nextInputEpoch = 0;
  private latestInputEpoch = 0;
  private unclaimedCommitEpochs: { epoch: number; eventId?: string }[] = [];
  private earlyClaimedCommitItems = new Set<string>();
  private itemActiveEpochs = new Map<string, ActiveItemEpoch>();
  private itemsWithDelta = new Map<string, Set<number>>();
  private responseInputEpochs = new Map<string, number>();
  private discardedEpochs = new Set<number>();
  private activeResponseId?: string;
  private activeResponseEpoch = 0;
  private activeResponseTrackedEpoch = false;
  private hasTrackedResponseLifecycle = false;

  constructor(private readonly host: XaiInputTurnTrackerHost) {}

  get pending(): apiProto.ConversationItemInputAudioTranscriptionCompletedEvent | undefined {
    return this.pendingTranscription;
  }

  onClientEvent(command: apiProto.ClientEvent): void {
    if (!this.host.tracksInputTurns) {
      return;
    }
    if (command.type === 'input_audio_buffer.commit') {
      const epoch = ++this.nextInputEpoch;
      this.unclaimedCommitEpochs.push({ epoch, eventId: command.event_id });
      this.advanceLatestInput(epoch);
    } else if (command.type === 'response.create') {
      const clientEventId = command.response?.metadata?.client_event_id;
      if (clientEventId) {
        this.responseInputEpochs.set(clientEventId, this.latestInputEpoch);
      }
    }
  }

  onServerEvent(event: XaiServerEventLike): void {
    if (event.type === 'response.done') {
      if (event.response?.id && event.response.id === this.activeResponseId) {
        this.clearActiveResponse();
      }
      return;
    }

    if (!this.host.tracksInputTurns) {
      return;
    }

    if (event.type === 'input_audio_buffer.committed' && event.item_id) {
      const itemId = event.item_id;
      if (this.earlyClaimedCommitItems.delete(itemId)) {
        return;
      }
      const existing = this.itemActiveEpochs.get(itemId);
      const isNewUnseenItem =
        existing === undefined &&
        !this.host.hasRemoteItem(itemId) &&
        this.pendingTranscription?.item_id !== itemId;
      if (
        this.unclaimedCommitEpochs.length > 0 &&
        ((existing !== undefined && !existing.fromCommit) || isNewUnseenItem)
      ) {
        this.claimManualCommitForItem(itemId, existing, false);
      } else if (isNewUnseenItem) {
        this.advanceLatestInput(this.ensureItemActiveEpoch(itemId, false));
      }
      return;
    }

    if (
      event.type === 'conversation.item.input_audio_transcription.delta' &&
      event.item_id &&
      event.delta
    ) {
      this.recordDelta(event.item_id, event.content_index ?? 0);
      this.noteInterimTranscription(event.item_id);
      return;
    }

    if (
      event.type === 'conversation.item.input_audio_transcription.updated' &&
      event.item_id &&
      (event.transcript || event.delta)
    ) {
      this.noteInterimTranscription(event.item_id);
      return;
    }

    if (event.type === 'error') {
      const eventId = event.error?.event_id;
      if (eventId) {
        this.responseInputEpochs.delete(eventId);
        const commitIndex = this.unclaimedCommitEpochs.findIndex(
          (entry) => entry.eventId === eventId,
        );
        if (commitIndex !== -1) {
          this.dropRejectedCommitAt(commitIndex);
          return;
        }
      }
      if (
        event.error?.code === 'input_audio_buffer_commit_empty' &&
        this.unclaimedCommitEpochs.length > 0
      ) {
        this.dropRejectedCommitAt(0);
      }
      return;
    }

    if (event.type === 'conversation.item.deleted') {
      const itemId = this.host.resolveDeletedItemId(event.item_id ?? '');
      if (itemId) {
        this.earlyClaimedCommitItems.delete(itemId);
        this.itemsWithDelta.delete(itemId);
        let affectedLatest = false;
        if (this.pendingTranscription?.item_id === itemId) {
          const pendingEpoch = this.pendingTranscriptionEpoch;
          this.clearPendingState();
          if (pendingEpoch > 0) {
            this.discardedEpochs.delete(pendingEpoch);
            if (this.latestInputEpoch === pendingEpoch) {
              affectedLatest = true;
            }
          }
        }
        const removedActive = this.itemActiveEpochs.get(itemId);
        if (removedActive !== undefined) {
          this.itemActiveEpochs.delete(itemId);
          this.discardedEpochs.delete(removedActive.epoch);
          if (this.latestInputEpoch === removedActive.epoch) {
            affectedLatest = true;
          }
        }
        if (affectedLatest) {
          this.recomputeLatestInput();
        }
      }
    }
  }

  onResponseAbandoned(flushHeldTurn = false): void {
    const tracked = this.activeResponseTrackedEpoch;
    const targetEpoch = this.activeResponseEpoch;
    this.hasTrackedResponseLifecycle = true;
    this.clearActiveResponse();

    if (!flushHeldTurn || !this.host.tracksInputTurns) {
      return;
    }

    this.applyDiscardedResponse(tracked, targetEpoch);
  }

  onResponseCreated(event: apiProto.ResponseCreatedEvent, isDiscarded: boolean): void {
    this.hasTrackedResponseLifecycle = true;

    const clientEventId = event.response.metadata?.client_event_id;
    let hasTrackedEpoch = false;
    let targetEpoch = 0;
    if (
      this.host.tracksInputTurns &&
      clientEventId &&
      this.responseInputEpochs.has(clientEventId)
    ) {
      hasTrackedEpoch = true;
      targetEpoch = this.responseInputEpochs.get(clientEventId)!;
      this.responseInputEpochs.delete(clientEventId);
    }

    if (!isDiscarded) {
      this.activeResponseId = event.response.id;
      this.activeResponseTrackedEpoch = this.host.tracksInputTurns;
      this.activeResponseEpoch = this.host.tracksInputTurns
        ? hasTrackedEpoch
          ? targetEpoch
          : this.latestInputEpoch
        : 0;
      return;
    }

    this.clearActiveResponse();
    if (!this.host.tracksInputTurns) {
      return;
    }

    this.applyDiscardedResponse(hasTrackedEpoch, targetEpoch);
  }

  shouldAcceptResponseDelta(responseId: string | undefined): boolean {
    if (!this.hasTrackedResponseLifecycle) {
      return true;
    }
    if (this.activeResponseId === undefined) {
      return false;
    }
    return responseId === undefined || responseId === this.activeResponseId;
  }

  onSpeechStarted(itemId: string | undefined): void {
    if (this.pendingTranscription) {
      if (this.pendingTranscription.item_id === itemId) {
        this.pendingTranscriptionStable = false;
        if (this.host.tracksInputTurns && itemId) {
          this.advanceLatestInput(this.refreshItemActiveEpoch(itemId));
        }
      } else {
        this.flush();
        if (this.host.tracksInputTurns && itemId) {
          this.advanceLatestInput(this.refreshItemActiveEpoch(itemId));
        }
      }
    } else if (this.host.tracksInputTurns && itemId) {
      this.advanceLatestInput(this.refreshItemActiveEpoch(itemId));
    }
  }

  onConversationItemCreated(event: apiProto.ConversationItemCreatedEvent): void {
    const itemId = event.item.id;
    if (
      !this.host.tracksInputTurns ||
      !itemId ||
      this.host.hasRemoteItem(itemId) ||
      event.item.type !== 'message' ||
      event.item.role !== 'user'
    ) {
      return;
    }

    const contents = Array.isArray(event.item.content)
      ? event.item.content
      : event.item.content
        ? [event.item.content]
        : [];
    if (contents.length > 0 && !contents.some((part) => part?.type === 'input_audio')) {
      return;
    }

    const existing = this.itemActiveEpochs.get(itemId);
    if (existing) {
      if (!existing.fromCommit && this.unclaimedCommitEpochs.length > 0) {
        this.claimManualCommitForItem(itemId, existing, true);
      }
      return;
    }

    if (this.pendingTranscription?.item_id === itemId) {
      return;
    }

    this.advanceLatestInput(this.ensureItemActiveEpoch(itemId, true, true));
  }

  onTranscriptionCompleted(
    event: apiProto.ConversationItemInputAudioTranscriptionCompletedEvent,
    emitInterim: () => void,
  ): void {
    if (event.status === 'in_progress') {
      if (this.host.tracksInputTurns && event.transcript) {
        this.noteInterimTranscription(event.item_id);
      }
      emitInterim();
      return;
    }

    this.consumeDelta(event.item_id, event.content_index ?? 0);

    const isSamePendingItem = this.pendingTranscription?.item_id === event.item_id;
    const existingActive = this.itemActiveEpochs.get(event.item_id);
    if (
      this.host.tracksInputTurns &&
      existingActive !== undefined &&
      !existingActive.fromCommit &&
      this.unclaimedCommitEpochs.length > 0
    ) {
      this.claimManualCommitForItem(event.item_id, existingActive, true);
    }
    const isSameStablePending =
      isSamePendingItem && this.pendingTranscriptionStable && this.pendingTranscriptionEpoch > 0;
    if (this.pendingTranscription && !isSamePendingItem) {
      this.flush();
    }

    const epoch = this.host.tracksInputTurns
      ? isSameStablePending
        ? this.pendingTranscriptionEpoch
        : this.ensureItemActiveEpoch(event.item_id, !isSamePendingItem, true)
      : 0;
    if (epoch > 0) {
      this.itemActiveEpochs.delete(event.item_id);
      this.pendingTranscriptionEpoch = epoch;
      this.advanceLatestInput(epoch);
    }

    this.pendingTranscription = event;
    this.pendingTranscriptionStable = true;
    emitInterim();

    if (epoch > 0 && this.discardedEpochs.delete(epoch)) {
      this.flush();
    }
  }

  beforeTranscriptionFailed(event: { item_id: string; content_index?: number }): boolean {
    if (!this.host.tracksInputTurns) {
      return false;
    }
    const itemId = event.item_id;
    const hadDelta = this.consumeDelta(itemId, event.content_index ?? 0);
    const existingActive = this.itemActiveEpochs.get(itemId);
    if (
      existingActive !== undefined &&
      !existingActive.fromCommit &&
      this.unclaimedCommitEpochs.length > 0
    ) {
      this.claimManualCommitForItem(itemId, existingActive, true);
    }
    const removedActive = this.itemActiveEpochs.get(itemId);
    const activeWasDiscarded =
      removedActive !== undefined && this.discardedEpochs.has(removedActive.epoch);
    this.deleteActiveEpoch(itemId);

    if (this.pendingTranscription?.item_id !== itemId) {
      return false;
    }

    if (hadDelta) {
      const pendingEpoch = this.pendingTranscriptionEpoch;
      this.clearPendingState();
      if (pendingEpoch > 0) {
        this.discardedEpochs.delete(pendingEpoch);
        if (this.latestInputEpoch === pendingEpoch) {
          this.recomputeLatestInput();
        }
      }
      return false;
    }

    const pendingWasDiscarded =
      this.pendingTranscriptionEpoch > 0 &&
      this.discardedEpochs.has(this.pendingTranscriptionEpoch);
    if (removedActive !== undefined) {
      if (this.pendingTranscriptionEpoch > 0) {
        this.discardedEpochs.delete(this.pendingTranscriptionEpoch);
      }
      this.pendingTranscriptionEpoch = removedActive.epoch;
      this.advanceLatestInput(removedActive.epoch);
    }
    this.pendingTranscriptionStable = true;
    return activeWasDiscarded || pendingWasDiscarded;
  }

  flush(): void {
    const event = this.pendingTranscription;
    if (!event) return;
    const flushedEpoch = this.pendingTranscriptionEpoch;
    const active = this.itemActiveEpochs.get(event.item_id);
    this.clearPendingState();
    this.itemActiveEpochs.delete(event.item_id);
    this.consumeDelta(event.item_id, event.content_index ?? 0);
    if (flushedEpoch > 0) {
      this.discardedEpochs.delete(flushedEpoch);
    }
    if (active !== undefined) {
      this.discardedEpochs.delete(active.epoch);
    }
    if (
      (flushedEpoch > 0 && this.latestInputEpoch === flushedEpoch) ||
      (active !== undefined && this.latestInputEpoch === active.epoch)
    ) {
      this.recomputeLatestInput();
    }
    this.host.onFlush(event);
  }

  reset(): void {
    this.flush();
    this.unclaimedCommitEpochs.length = 0;
    this.earlyClaimedCommitItems.clear();
    this.itemActiveEpochs.clear();
    this.itemsWithDelta.clear();
    this.responseInputEpochs.clear();
    this.discardedEpochs.clear();
    this.latestInputEpoch = 0;
    this.clearActiveResponse();
    this.hasTrackedResponseLifecycle = false;
  }

  private applyDiscardedResponse(hasTrackedEpoch: boolean, targetEpoch: number): void {
    if (hasTrackedEpoch) {
      if (targetEpoch === 0) {
        return;
      }
      if (
        this.pendingTranscription !== undefined &&
        this.pendingTranscriptionStable &&
        targetEpoch === this.pendingTranscriptionEpoch
      ) {
        this.flush();
      } else if (this.isPendingFutureEpoch(targetEpoch)) {
        this.discardedEpochs.add(targetEpoch);
      }
      return;
    }

    // A discarded reply never produces the delta that would end the held turn.
    if (this.pendingTranscription !== undefined && this.pendingTranscriptionStable) {
      this.flush();
    }
  }

  private clearActiveResponse(): void {
    this.activeResponseId = undefined;
    this.activeResponseEpoch = 0;
    this.activeResponseTrackedEpoch = false;
  }

  private clearPendingState(): void {
    this.pendingTranscription = undefined;
    this.pendingTranscriptionEpoch = 0;
    this.pendingTranscriptionStable = false;
  }

  private recordDelta(itemId: string, contentIndex: number): void {
    let indexes = this.itemsWithDelta.get(itemId);
    if (!indexes) {
      indexes = new Set<number>();
      this.itemsWithDelta.set(itemId, indexes);
    }
    indexes.add(contentIndex);
  }

  private consumeDelta(itemId: string, contentIndex: number): boolean {
    const indexes = this.itemsWithDelta.get(itemId);
    if (!indexes) return false;
    const had = indexes.delete(contentIndex);
    if (indexes.size === 0) {
      this.itemsWithDelta.delete(itemId);
    }
    return had;
  }

  private advanceLatestInput(epoch: number): void {
    if (epoch > this.latestInputEpoch) {
      this.latestInputEpoch = epoch;
    }
  }

  private recomputeLatestInput(): void {
    let latest = this.pendingTranscriptionEpoch;
    for (const { epoch } of this.unclaimedCommitEpochs) {
      if (epoch > latest) latest = epoch;
    }
    for (const { epoch } of this.itemActiveEpochs.values()) {
      if (epoch > latest) latest = epoch;
    }
    this.latestInputEpoch = latest;
  }

  private isPendingFutureEpoch(epoch: number): boolean {
    if (this.unclaimedCommitEpochs.some((entry) => entry.epoch === epoch)) {
      return true;
    }
    for (const active of this.itemActiveEpochs.values()) {
      if (active.epoch === epoch) return true;
    }
    return false;
  }

  private claimManualCommitForItem(
    itemId: string,
    existing: ActiveItemEpoch | undefined,
    beforeCommittedAck: boolean,
  ): void {
    const claimed = this.unclaimedCommitEpochs.shift()?.epoch;
    if (claimed === undefined) return;
    if (beforeCommittedAck) {
      this.earlyClaimedCommitItems.add(itemId);
    }
    if (existing !== undefined) {
      this.discardedEpochs.delete(existing.epoch);
    }
    if (this.pendingTranscription?.item_id === itemId) {
      this.pendingTranscriptionStable = false;
    }
    this.itemActiveEpochs.set(itemId, { epoch: claimed, fromCommit: true });
    this.advanceLatestInput(claimed);
  }

  private ensureItemActiveEpoch(
    itemId: string,
    claimManualCommit: boolean,
    beforeCommittedAck = false,
  ): number {
    const existing = this.itemActiveEpochs.get(itemId);
    if (existing !== undefined) {
      return existing.epoch;
    }
    const claimed =
      claimManualCommit && !this.host.hasRemoteItem(itemId)
        ? this.unclaimedCommitEpochs.shift()?.epoch
        : undefined;
    if (claimed !== undefined) {
      if (beforeCommittedAck) {
        this.earlyClaimedCommitItems.add(itemId);
      }
      this.itemActiveEpochs.set(itemId, { epoch: claimed, fromCommit: true });
      return claimed;
    }
    const epoch = ++this.nextInputEpoch;
    this.itemActiveEpochs.set(itemId, { epoch, fromCommit: false });
    return epoch;
  }

  private refreshItemActiveEpoch(itemId: string): number {
    const existing = this.itemActiveEpochs.get(itemId);
    if (existing !== undefined) {
      this.discardedEpochs.delete(existing.epoch);
    }
    const epoch = ++this.nextInputEpoch;
    this.itemActiveEpochs.set(itemId, { epoch, fromCommit: false });
    return epoch;
  }

  private noteInterimTranscription(itemId: string): void {
    const isSamePendingItem = this.pendingTranscription?.item_id === itemId;
    if (isSamePendingItem) {
      this.pendingTranscriptionStable = false;
    }
    const epoch = this.ensureItemActiveEpoch(itemId, !isSamePendingItem);
    this.advanceLatestInput(epoch);
  }

  private dropRejectedCommitAt(index: number): void {
    const [removed] = this.unclaimedCommitEpochs.splice(index, 1);
    if (!removed) return;
    this.discardedEpochs.delete(removed.epoch);
    if (this.latestInputEpoch === removed.epoch) {
      this.recomputeLatestInput();
    }
  }

  private deleteActiveEpoch(itemId: string): void {
    const removed = this.itemActiveEpochs.get(itemId);
    if (removed === undefined) return;
    this.itemActiveEpochs.delete(itemId);
    this.discardedEpochs.delete(removed.epoch);
    if (this.latestInputEpoch === removed.epoch) {
      this.recomputeLatestInput();
    }
  }
}
