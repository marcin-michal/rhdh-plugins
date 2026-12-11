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

import type {
  Eligibility,
  NotificationStore,
  ResolveMember,
  StoredEvent,
} from './notificationStore';

export type Digest = { id: string; userRef: string; events: StoredEvent[] };

type DispatchOptions = {
  store: NotificationStore;
  resolveMember?: ResolveMember;
  now: Date;
  check(
    userRef: string,
    event: StoredEvent,
    reasons: string[],
  ): Promise<Eligibility>;
  send(digest: Digest): Promise<string | void>;
  onError?(error: unknown, editionId: string): void;
};

export async function dispatchDigests({
  store,
  resolveMember,
  now,
  check,
  send,
  onError,
}: DispatchOptions) {
  const interval = 12 * 60 * 60_000;
  const cutoff = new Date(Math.floor(now.getTime() / interval) * interval);
  await store.closeWindow(cutoff.toISOString(), resolveMember);
  const totals = { accepted: 0, outcomeUnknown: 0, heldItems: 0 };
  for (const { id, userRef } of await store.claimableEditions(now)) {
    const claim = await store.claimEdition(id, now);
    if (!claim) continue;
    const decisions = [];
    const events = [];
    for (const { event, reasons } of (await store.getEdition(id, userRef)) ??
      []) {
      let eligibility: Eligibility;
      try {
        eligibility = await check(userRef, event, reasons);
      } catch (error) {
        onError?.(error, id);
        eligibility = 'hold';
      }
      if (eligibility === 'include') events.push(event);
      if (eligibility === 'hold') totals.heldItems++;
      decisions.push({ event, eligibility });
    }
    if (!(await store.startSubmission(id, claim, now, decisions))) continue;
    let remoteId: string | void;
    try {
      remoteId = await send({ id, userRef, events });
    } catch (error) {
      await store.finishSubmission(id, claim);
      totals.outcomeUnknown++;
      onError?.(error, id);
      continue;
    }
    await store.finishSubmission(id, claim, now, remoteId || undefined);
    totals.accepted++;
  }
  return totals;
}
