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

import type { BackstageCredentials } from '@backstage/backend-plugin-api';
import type { CatalogService } from '@backstage/plugin-catalog-node';
import {
  parseRepositoryChiProjection,
  getRepositoryChiQuality,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import { sourceRef } from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import type {
  MissingMemberNotice,
  NotificationAudience,
  RosterVerifier,
} from './audience';
import {
  gradeEventRelevance,
  type GradeCheckpoint,
  type GradeEvent,
} from './gradeDetector';
import type {
  Eligibility,
  NotificationStore,
  StoredEvent,
} from './notificationStore';

export async function checkEntry(options: {
  catalog: CatalogService;
  credentials: BackstageCredentials;
  store: NotificationStore;
  directory: NotificationAudience;
  userRef: string;
  event: StoredEvent;
  reasons: string[];
  now: Date;
  historical?: boolean;
  rosters?: RosterVerifier;
}): Promise<Eligibility> {
  const {
    catalog,
    credentials,
    directory,
    store,
    userRef,
    event,
    reasons,
    now,
    historical = false,
    rosters,
  } = options;
  // Every signed-in user in this host can read the managed repositories. Use
  // the actual user's catalog credentials as well when opening an edition.
  const target = await catalog.getEntityByRef(event.targetKey, { credentials });
  if (!target) return 'suppress';
  if (event.kind === 'ldap-not-found')
    return directory.missingMemberEligibility(
      event.payload as MissingMemberNotice,
      userRef,
      reasons,
      now,
      historical,
      rosters,
    );
  if (!historical) {
    const prefs = await store.preferencesForTargets(
      directory.preferenceTargets(event.targetKey),
      userRef,
    );
    const allowed = await directory.gradeEligibility(
      event.targetKey,
      prefs,
      userRef,
      reasons,
      rosters,
    );
    if (allowed !== 'include') return allowed;
  }
  const grade = event.payload as GradeEvent;
  const state = await store.readCheckpoint<GradeCheckpoint>(event.targetKey);
  const relevance = gradeEventRelevance(
    grade,
    state,
    now.getTime(),
    historical,
  );
  if (relevance !== 'include') return relevance;
  const projection = parseRepositoryChiProjection(target.spec?.pyxisChi);
  if (
    projection.state === 'disabled' ||
    projection.state === 'hidden' ||
    projection.suppression ||
    projection.snapshot?.coverage.grades === 'hidden'
  )
    return 'suppress';
  const quality = getRepositoryChiQuality(projection, now.getTime());
  if (
    !projection.snapshot ||
    sourceRef(projection.snapshot.source) !== event.targetKey ||
    quality.refreshFailed ||
    quality.stale
  )
    return 'hold';
  return 'include';
}
