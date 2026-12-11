/*
 * Copyright Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { suspendGradeCheckpoint, type GradeCheckpoint } from './gradeDetector';

export type Preference = 'follow' | 'mute' | 'default';
export type Subscription = {
  userRef: string;
  targetKey: string;
  preference: Exclude<Preference, 'default'>;
};
export type SavedRecipient = { reasons: string[] } & (
  | { userRef: string; sourceMemberRef?: never }
  | { sourceMemberRef: string; userRef?: never }
);
export type ResolveMember = (
  sourceMemberRef: string,
) => string | undefined | Promise<string | undefined>;

export interface NotificationEvent {
  /** Fixed logical identity, independent of the observation time or display text. */
  key: string;
  kind: string;
  targetKey: string;
  payload: Record<string, unknown>;
}
export interface StoredEvent extends NotificationEvent {
  detectedAt: string;
}
export type EditionEntry = { event: StoredEvent; reasons: string[] };
export type Eligibility = 'include' | 'suppress' | 'hold';

type Observation<T> = {
  key: string;
  gradeSource?: string;
  observedAt: string;
  policyVersion: number;
  update(previous: T | undefined): { state: T; events: NotificationEvent[] };
  recipients:
    | SavedRecipient[]
    | ((event: NotificationEvent) => Promise<SavedRecipient[]>);
};

const policyTable = 'notification_policy';
const checkpointTable = 'notification_checkpoint';
const preferenceTable = 'notification_preference';
const eventTable = 'notification_event';
const itemTable = 'notification_item';
const unresolvedTable = 'notification_unresolved_member';
const editionTable = 'notification_edition';
const leaseMs = 10 * 60_000;

const eventId = (key: string) => createHash('sha256').update(key).digest('hex');

export class NotificationStore {
  constructor(private readonly db: Knex) {}

  async getPreference(userRef: string, targetKey: string): Promise<Preference> {
    const row = await this.db(preferenceTable)
      .where({ user_ref: userRef, target_key: targetKey })
      .first('preference');
    return row?.preference ?? 'default';
  }

  async setPreference(
    userRef: string,
    targetKey: string,
    preference: Preference,
  ) {
    const key = { user_ref: userRef, target_key: targetKey };
    if (preference === 'default') {
      await this.db(preferenceTable).where(key).delete();
    } else {
      await this.db(preferenceTable)
        .insert({ ...key, preference })
        .onConflict(['user_ref', 'target_key'])
        .merge({ preference });
    }
  }

  async preferencesForTargets(
    targetKeys: readonly string[],
    userRef?: string,
  ): Promise<Subscription[]> {
    const query = this.db(preferenceTable).whereIn('target_key', [
      ...targetKeys,
    ]);
    if (userRef) query.andWhere('user_ref', userRef);
    return query.select(
      'user_ref as userRef',
      'target_key as targetKey',
      'preference',
    );
  }

  async deliveryPolicy(): Promise<{
    enabled: boolean;
    version: number;
    effectiveFrom: string | null;
  }> {
    const row = await this.db(policyTable).where({ id: 1 }).first();
    return {
      enabled: Boolean(row.enabled),
      version: row.version,
      effectiveFrom: row.effective_from,
    };
  }

  async syncDeliveryPolicy(
    enabled: boolean,
    now: Date = new Date(),
  ): Promise<number> {
    return this.db.transaction(async trx => {
      const row = await trx(policyTable).where({ id: 1 }).forUpdate().first();
      if (Boolean(row.enabled) === enabled) {
        return row.version;
      }
      const version = row.version + 1;
      await trx(policyTable)
        .where({ id: 1 })
        .update({ enabled, version, effective_from: now.toISOString() });
      await trx(unresolvedTable).delete();
      const unsubmitted = trx(editionTable)
        .whereIn('status', ['ready', 'claimed'])
        .select('id');
      await trx(itemTable)
        .where('status', 'pending')
        .orWhereIn('edition_id', unsubmitted)
        .update({ status: 'suppressed', suppression: 'cutover_disabled' });
      await trx(editionTable)
        .whereIn('status', ['ready', 'claimed'])
        .update({ status: 'suppressed', claim: null, due_at: null });
      return version;
    });
  }

  async readCheckpoint<T>(key: string): Promise<T | undefined> {
    const row = await this.db(checkpointTable).where({ key }).first('state');
    return row ? JSON.parse(row.state) : undefined;
  }

  /**
   * Compare and resolve outside the transaction. The conditional write makes
   * the new checkpoint, first-seen events and detection-time audience atomic.
   * An older read can never replace a newer committed checkpoint.
   */
  async recordObservation<T>(input: Observation<T>): Promise<void> {
    const observedAt = new Date(input.observedAt).toISOString();
    for (;;) {
      const previous = await this.db(checkpointTable)
        .where({ key: input.key })
        .first();
      if (previous && previous.observed_at >= observedAt) return;
      const { state, events } = input.update(
        previous ? JSON.parse(previous.state) : undefined,
      );
      const audiences = new Map<string, SavedRecipient[]>();
      if (events.length) {
        const policy = await this.deliveryPolicy();
        if (
          policy.enabled &&
          policy.version === input.policyVersion &&
          (!policy.effectiveFrom || observedAt >= policy.effectiveFrom)
        ) {
          for (const event of events) {
            audiences.set(
              event.key,
              typeof input.recipients === 'function'
                ? await input.recipients(event)
                : input.recipients,
            );
          }
        }
      }
      const committed = await this.db.transaction(async trx => {
        const policy = await trx(policyTable)
          .where({ id: 1 })
          .forShare()
          .first();
        const row = {
          state: JSON.stringify(state),
          grade_source: input.gradeSource ?? null,
          observed_at: observedAt,
          revision: (previous?.revision ?? 0) + 1,
        };
        const saved = previous
          ? await trx(checkpointTable)
              .where({ key: input.key, revision: previous.revision })
              .update(row)
          : (
              await trx(checkpointTable)
                .insert({ ...row, key: input.key })
                .onConflict('key')
                .ignore()
                .returning('key')
            ).length;
        if (!saved) return false;
        const eligible =
          Boolean(policy.enabled) &&
          policy.version === input.policyVersion &&
          (!policy.effective_from || observedAt >= policy.effective_from);
        for (const event of events) {
          const id = eventId(event.key);
          const created = await trx(eventTable)
            .insert({
              id,
              logical_key: event.key,
              kind: event.kind,
              target_key: event.targetKey,
              payload: JSON.stringify(event.payload),
              detected_at: observedAt,
              policy_version: input.policyVersion,
              suppression: eligible ? null : 'cutover_disabled',
            })
            .onConflict('id')
            .ignore()
            .returning('id');
          // A replay must not expand the original audience.
          if (!created.length) {
            const existing = await trx(eventTable)
              .where({ id })
              .first('logical_key');
            if (existing.logical_key !== event.key)
              throw new Error('Notification event identity hash collision');
            continue;
          }
          if (!eligible) continue;
          const resolved = new Map<string, Set<string>>();
          const unresolved = new Map<string, Set<string>>();
          for (const recipient of audiences.get(event.key) ?? []) {
            const members =
              recipient.userRef !== undefined ? resolved : unresolved;
            const ref = recipient.userRef ?? recipient.sourceMemberRef;
            const reasons = members.get(ref) ?? new Set<string>();
            for (const reason of recipient.reasons) reasons.add(reason);
            members.set(ref, reasons);
          }
          const items = Array.from(resolved, ([userRef, reasons]) => ({
            event_id: id,
            user_ref: userRef,
            reasons: JSON.stringify([...reasons]),
            status: 'pending',
          }));
          if (items.length) await trx.batchInsert(itemTable, items, 100);
          const missing = Array.from(
            unresolved,
            ([sourceMemberRef, reasons]) => ({
              event_id: id,
              source_member_ref: sourceMemberRef,
              reasons: JSON.stringify([...reasons]),
            }),
          );
          if (missing.length)
            await trx.batchInsert(unresolvedTable, missing, 100);
        }
        return true;
      });
      if (committed) return;
    }
  }

  /** Forget the grade baseline for sources whose collector has stopped. */
  async suspendUnmonitoredGrades(
    activeSources: readonly string[],
    now: Date = new Date(),
  ) {
    const keys = await this.db(checkpointTable)
      .whereNotNull('grade_source')
      .whereNotIn('grade_source', [...activeSources])
      .pluck('key');
    for (const key of keys) {
      await this.db.transaction(async trx => {
        const row = await trx(checkpointTable)
          .where({ key })
          .forUpdate()
          .first();
        const current: GradeCheckpoint = JSON.parse(row.state);
        if (current.suspended) return;
        const observedAt =
          now.toISOString() > row.observed_at
            ? now.toISOString()
            : row.observed_at;
        const suspended = suspendGradeCheckpoint(current, observedAt);
        await trx(checkpointTable)
          .where({ key })
          .update({
            observed_at: observedAt,
            state: JSON.stringify(suspended),
            revision: row.revision + 1,
          });
      });
    }
  }

  /** Resolve only identities captured on the original roster. Sending still rechecks eligibility. */
  private async resolvePendingMembers(resolve: ResolveMember) {
    const members = await this.db(unresolvedTable).distinct(
      'source_member_ref',
    );
    for (const { source_member_ref: sourceMemberRef } of members) {
      const userRef = await resolve(sourceMemberRef);
      if (!userRef) continue;
      await this.db.transaction(async trx => {
        const policy = await trx(policyTable)
          .where({ id: 1 })
          .forShare()
          .first();
        if (!policy.enabled) return;
        const missing = await trx(unresolvedTable)
          .where({ source_member_ref: sourceMemberRef })
          .orderBy('event_id');
        for (const row of missing) {
          // Serialize two different source IDs mapping to the same user/event.
          await trx(eventTable)
            .where({ id: row.event_id })
            .forUpdate()
            .first('id');
          const key = { event_id: row.event_id, user_ref: userRef };
          const removed = await trx(unresolvedTable)
            .where({
              event_id: row.event_id,
              source_member_ref: sourceMemberRef,
            })
            .delete();
          if (!removed) continue;
          const existing = await trx(itemTable).where(key).first('reasons');
          if (existing) {
            const reasons = new Set<string>([
              ...JSON.parse(existing.reasons),
              ...JSON.parse(row.reasons),
            ]);
            await trx(itemTable)
              .where(key)
              .update({ reasons: JSON.stringify([...reasons]) });
          } else {
            await trx(itemTable).insert({
              ...key,
              reasons: row.reasons,
              status: 'pending',
            });
          }
        }
      });
    }
  }

  /** A persistent global cutoff freezes one edition per user across all sources. */
  async closeWindow(cutoff: string, resolveMember?: ResolveMember) {
    if (resolveMember) {
      // A closed window cannot admit late mappings. Revisit unresolved roster
      // members at the next cutoff without querying the directory on retry ticks.
      const policy = await this.db(policyTable)
        .where({ id: 1 })
        .first('enabled', 'last_cutoff');
      if (
        !policy.enabled ||
        (policy.last_cutoff && policy.last_cutoff >= cutoff)
      )
        return;
      await this.resolvePendingMembers(resolveMember);
    }
    await this.db.transaction(async trx => {
      const policy = await trx(policyTable)
        .where({ id: 1 })
        .forUpdate()
        .first();
      if (
        !policy.enabled ||
        (policy.last_cutoff && policy.last_cutoff >= cutoff)
      )
        return;
      // Recover items from an unsent prior cutoff together with newly due work.
      // This gives a held recipient one catch-up digest. An in-flight or
      // previously submitted edition must never be reopened.
      const unsent = () =>
        trx(editionTable)
          .whereIn('status', ['ready', 'claimed'])
          .where('cutoff', '<', cutoff);
      await trx(itemTable)
        .where('status', 'assigned')
        .whereIn('edition_id', unsent().select('id'))
        .update({ status: 'pending', edition_id: null });
      await unsent().update({
        status: 'superseded',
        claim: null,
        due_at: null,
      });
      const due = () =>
        trx(itemTable)
          .where('status', 'pending')
          .whereIn(
            'event_id',
            trx(eventTable)
              .select('id')
              .where('detected_at', '<', cutoff)
              .andWhere('policy_version', policy.version)
              .whereNull('suppression'),
          );
      const users = await due().distinct('user_ref');
      for (const { user_ref } of users) {
        const id = randomUUID();
        await trx(editionTable).insert({
          id,
          user_ref,
          cutoff,
          policy_version: policy.version,
          status: 'ready',
          due_at: cutoff,
        });
        await due()
          .andWhere('user_ref', user_ref)
          .update({ status: 'assigned', edition_id: id });
      }
      await trx(policyTable).where({ id: 1 }).update({ last_cutoff: cutoff });
    });
  }

  async getEdition(
    id: string,
    userRef: string,
    submittedOnly = false,
  ): Promise<EditionEntry[] | undefined> {
    const query = this.db(editionTable).where({ id, user_ref: userRef });
    if (submittedOnly)
      query.whereIn('status', ['submitting', 'accepted', 'outcome_unknown']);
    const edition = await query.first('id');
    if (!edition) return undefined;
    const rows = await this.db(itemTable)
      .join(eventTable, 'notification_event.id', 'notification_item.event_id')
      .where({ edition_id: id, user_ref: userRef, status: 'assigned' })
      .select(
        'logical_key',
        'kind',
        'target_key',
        'payload',
        'detected_at',
        'reasons',
      )
      .orderBy(['target_key', 'detected_at', 'logical_key']);
    return rows.map(row => ({
      event: {
        key: row.logical_key,
        kind: row.kind,
        targetKey: row.target_key,
        payload: JSON.parse(row.payload),
        detectedAt: row.detected_at,
      },
      reasons: JSON.parse(row.reasons),
    }));
  }

  async claimableEditions(
    now: Date,
  ): Promise<{ id: string; userRef: string }[]> {
    // A worker that died after entering the remote call may already have sent
    // the email. Only an operator or a provider acknowledgment can resolve it.
    await this.db(editionTable)
      .where({ status: 'submitting' })
      .where('due_at', '<=', now.toISOString())
      .update({ status: 'outcome_unknown', due_at: null });
    return this.db(editionTable)
      .whereIn('status', ['claimed', 'ready'])
      .where('due_at', '<=', now.toISOString())
      .orderBy(['cutoff', 'user_ref'])
      .select('id', 'user_ref as userRef');
  }

  async claimEdition(id: string, now: Date): Promise<string | undefined> {
    const claim = randomUUID();
    const updated = await this.db(editionTable)
      .where({ id })
      .whereIn('status', ['claimed', 'ready'])
      .where('due_at', '<=', now.toISOString())
      .update({
        status: 'claimed',
        claim,
        due_at: new Date(now.getTime() + leaseMs).toISOString(),
      });
    return updated ? claim : undefined;
  }

  async startSubmission(
    id: string,
    claim: string,
    now: Date,
    decisions: { event: StoredEvent; eligibility: Eligibility }[],
  ): Promise<boolean> {
    return this.db.transaction(async trx => {
      const policy = await trx(policyTable).where({ id: 1 }).forShare().first();
      const edition = await trx(editionTable)
        .where({ id, claim, status: 'claimed' })
        .forUpdate()
        .first();
      if (
        !edition ||
        !policy.enabled ||
        edition.policy_version !== policy.version
      )
        return false;
      const included = decisions.some(item => item.eligibility === 'include');
      const held = decisions.some(item => item.eligibility === 'hold');
      for (const { event, eligibility } of decisions) {
        if (eligibility === 'include') continue;
        const item = trx(itemTable).where({
          edition_id: id,
          event_id: eventId(event.key),
        });
        if (eligibility === 'suppress') {
          await item.update({
            status: 'suppressed',
            suppression: 'ineligible',
          });
        } else if (included) {
          // Another entry can be delivered now. Unresolved items may enter a later edition.
          await item.update({ status: 'pending', edition_id: null });
        }
      }
      if (!included) {
        await trx(editionTable)
          .where({ id })
          .update({
            status: held ? 'ready' : 'suppressed',
            due_at: held
              ? new Date(now.getTime() + leaseMs).toISOString()
              : null,
            claim: null,
          });
        return false;
      }
      await trx(editionTable)
        .where({ id })
        .update({
          status: 'submitting',
          submitted_at: now.toISOString(),
          due_at: new Date(now.getTime() + leaseMs).toISOString(),
        });
      return true;
    });
  }

  async finishSubmission(
    id: string,
    claim: string,
    acceptedAt?: Date,
    remoteId?: string,
  ) {
    await this.db(editionTable)
      .where({ id, claim })
      .whereIn('status', ['submitting', 'outcome_unknown'])
      .update({
        status: acceptedAt ? 'accepted' : 'outcome_unknown',
        accepted_at: acceptedAt?.toISOString() ?? null,
        remote_id: remoteId ?? null,
        due_at: null,
      });
  }
}
