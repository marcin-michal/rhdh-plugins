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

import type { NotificationService } from '@backstage/plugin-notifications-node';
import type { StoredEvent } from './notificationStore';
import type { Digest } from './dispatch';
import type { GradeEvent } from './gradeDetector';
import type { MissingMemberNotice } from './audience';

export function describeEvent(event: StoredEvent) {
  const { targetKey: targetRef, detectedAt: observedAt } = event;
  if (event.kind === 'ldap-not-found') {
    const notice = event.payload as MissingMemberNotice;
    return {
      targetRef,
      observedAt,
      title: notice.teamName,
      description: `Team member ${notice.userId} was not found in LDAP on ${notice.observedAt}.`,
    };
  }
  const grade = event.payload as GradeEvent & {
    repository: { registry: string; repository: string };
  };
  const title = `${grade.repository.registry}/${grade.repository.repository}`;
  const forecast = grade.kind === 'scheduled-drop-observed';
  const timing = forecast
    ? `scheduled at the ${grade.observedAt} observation to change on ${grade.effectiveAt}`
    : `observed ${grade.observedAt}${
        grade.effectiveAt ? `, effective ${grade.effectiveAt}` : ''
      }`;
  const impact = grade.streamImpact
    .map(({ tag, before, after }) =>
      before && after ? `${tag}: ${before} → ${after}` : `${tag}: unknown`,
    )
    .join(', ');
  return {
    targetRef,
    title,
    observedAt,
    description: `Image ${grade.imageId} (${grade.architecture}): ${grade.from} → ${grade.to}, ${timing}. Stream impact: ${impact}.`,
  };
}

export function sendDigest(service: NotificationService, digest: Digest) {
  const lines: string[] = [];
  let previous: string | undefined;
  for (const event of digest.events.slice(0, 12)) {
    const item = describeEvent(event);
    if (item.targetRef !== previous) lines.push(item.title);
    lines.push(item.description);
    previous = item.targetRef;
  }
  // The host email processor inserts descriptions into both text and HTML bodies.
  const preview = lines
    .join('\n')
    .slice(0, 3500)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return service.send({
    recipients: { type: 'entity', entityRef: digest.userRef },
    payload: {
      title: 'Your Software Index digest',
      description: `${digest.events.length} ${
        digest.events.length === 1 ? 'update' : 'updates'
      }\n\n${preview}`,
      topic: 'software-index-digest',
      scope: digest.id,
      link: `/software-index?edition=${encodeURIComponent(digest.id)}`,
    },
  });
}
