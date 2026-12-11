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
  PyxisChiReadPort,
  RepositoryChiReadResult,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import { sourceRef } from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import type { SourceKey } from '@red-hat-developer-hub/backstage-plugin-software-index-common';
import {
  compareGradeObservation,
  suspendGradeCheckpoint,
  type GradeCheckpoint,
} from './gradeDetector';
import { NotificationStore, type SavedRecipient } from './notificationStore';
import {
  reminderWeek,
  type NotificationAudience,
  type MissingMemberObservation,
} from './audience';

export async function captureGrade(
  store: NotificationStore,
  source: SourceKey<'repository'>,
  reader: PyxisChiReadPort | undefined,
  signal: AbortSignal,
  loadAudience: (ref: string) => Promise<NotificationAudience>,
): Promise<RepositoryChiReadResult> {
  const policy = await store.deliveryPolicy();
  const ref = sourceRef(source);
  const result: RepositoryChiReadResult = reader
    ? await reader.readRepository(source, { signal })
    : {
        state: 'unavailable',
        code: 'source-ineligible',
        attemptedAt: new Date().toISOString(),
      };
  const snapshot = result.state === 'complete' ? result.snapshot : undefined;
  if (
    result.state !== 'complete' &&
    !result.suppression &&
    result.code !== 'source-ineligible'
  )
    return result;

  let recipients: Promise<SavedRecipient[]> | undefined;
  const resolveRecipients = async () => {
    const audience = await loadAudience(ref);
    const preferences = await store.preferencesForTargets(
      audience.preferenceTargets(ref),
    );
    return audience.gradeRecipients(ref, preferences);
  };
  const observedAt =
    result.state === 'complete'
      ? result.snapshot.contextCheckedAt
      : result.suppression?.observedAt ?? result.attemptedAt;
  await store.recordObservation<GradeCheckpoint>({
    key: ref,
    gradeSource: source.sourceInstance,
    observedAt,
    policyVersion: policy.version,
    update(previous) {
      if (!snapshot)
        return {
          state: suspendGradeCheckpoint(previous, observedAt),
          events: [],
        };
      const { checkpoint, events } = compareGradeObservation(
        previous,
        snapshot,
      );
      return {
        state: checkpoint,
        events: events.map(event => ({
          key: event.key,
          kind: event.kind,
          targetKey: ref,
          payload: { ...event, repository: snapshot.locator },
        })),
      };
    },
    recipients: () => (recipients ??= resolveRecipients()),
  });
  return result;
}

export async function captureMissingMember(
  store: NotificationStore,
  observation: MissingMemberObservation,
  loadAudience: () => Promise<NotificationAudience>,
) {
  const { sourceInstance, userId, observedAt } = observation;
  const weekStart = reminderWeek(observation, new Date(observedAt));
  if (!weekStart) return;
  const key = JSON.stringify(['missing-member', sourceInstance, userId]);
  const policy = await store.deliveryPolicy();
  if ((await store.readCheckpoint<string>(key)) === weekStart) return;

  const directory = await loadAudience();
  const notices = directory.missingMembers(new Date(observedAt), observation);
  // A newly projected User can finish LDAP processing before its Group is published.
  if (!notices.length) return;
  await store.recordObservation<string>({
    key,
    observedAt,
    policyVersion: policy.version,
    update: previous => ({
      state: weekStart,
      events:
        previous === weekStart
          ? []
          : notices.map(notice => ({
              key: JSON.stringify([
                'ldap-not-found',
                notice.teamRef,
                userId,
                weekStart,
              ]),
              kind: 'ldap-not-found',
              targetKey: notice.teamRef,
              payload: { ...notice },
            })),
    }),
    recipients: async event => {
      const notice = notices.find(item => item.teamRef === event.targetKey)!;
      return directory.missingMemberRecipients(notice);
    },
  });
}
