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

import { mockCredentials } from '@backstage/backend-test-utils';
import { stringifyEntityRef, type Entity } from '@backstage/catalog-model';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { sourceRef } from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import {
  at,
  sourceInstance,
  listingOwner,
  missing,
  repoRef,
  listingRef,
  owner,
  ownerRef,
  founderRef,
  founder,
  hostRef,
  host,
  fixture,
} from './testUtils/audience';
import {
  NotificationAudience,
  getSubscriptionTarget,
  createRosterVerifier,
} from './audience';
import type { Subscription } from './notificationStore';

const credentials = mockCredentials.service();
const follow = (
  targetKey: string,
  preference: Subscription['preference'] = 'follow',
): Subscription => ({ targetKey, userRef: hostRef, preference });
const load = (entities: Entity[]) =>
  NotificationAudience.load(catalogServiceMock({ entities }), credentials, [
    'ldap:corp',
  ]);

describe('notification audiences', () => {
  it('collects personal follows and owned membership once and enforces the repository mute', async () => {
    const catalog = catalogServiceMock({
      entities: [...Object.values(fixture()), host('alex')],
    });
    const audience = await NotificationAudience.forTarget(
      catalog,
      credentials,
      repoRef,
      ['ldap:corp'],
    );
    expect(audience.preferenceTargets(repoRef).sort()).toEqual(
      [repoRef, ownerRef, listingRef, sourceRef(listingOwner)].sort(),
    );
    const preferences = [follow(listingRef), follow(sourceRef(listingOwner))];
    const recipients = audience.gradeRecipients(repoRef, preferences);
    expect(
      recipients.filter(r => 'userRef' in r && r.userRef === hostRef),
    ).toHaveLength(1);
    const alex = recipients.find(r => 'userRef' in r)!;
    expect(alex.reasons).toEqual(
      expect.arrayContaining([
        `member|${ownerRef}|${founderRef}`,
        `follow|${listingRef}`,
        `follow|${sourceRef(listingOwner)}`,
      ]),
    );
    expect(
      audience.gradeEligibility(
        repoRef,
        [...preferences, follow(repoRef, 'mute')],
        hostRef,
        alex.reasons,
      ),
    ).toBe('suppress');
    expect(
      audience.gradeEligibility(
        repoRef,
        [follow(ownerRef, 'mute'), follow(listingRef)],
        hostRef,
        alex.reasons,
      ),
    ).toBe('include');
    const target = await getSubscriptionTarget(
      catalog,
      mockCredentials.user(),
      repoRef,
    );
    expect(audience.subscriptionStatus(target, hostRef, [])).toEqual({
      preference: 'default',
      enabled: true,
    });
    expect(
      audience.subscriptionStatus(target, hostRef, [follow(repoRef, 'mute')]),
    ).toEqual({ preference: 'mute', enabled: false });
  });

  it('defers ambiguous identities, remembers original mutes and never adds newly joined members to an existing item', async () => {
    const entities = Object.values(fixture());
    const first = await load([...entities, host('alex'), host('duplicate')]);
    expect(first.resolveMember(founderRef)).toBeUndefined();
    const [saved] = first
      .gradeRecipients(repoRef, [follow(repoRef, 'mute')])
      .filter(r => 'sourceMemberRef' in r && r.sourceMemberRef === founderRef);
    expect(saved.reasons).toContain(`excluded|${hostRef}`);
    const restored = await load([...entities, host('alex')]);
    expect(restored.resolveMember(founderRef)).toBe(hostRef);
    expect(restored.gradeEligibility(repoRef, [], hostRef, saved.reasons)).toBe(
      'suppress',
    );
    expect(
      restored.gradeEligibility(repoRef, [follow(repoRef)], hostRef, [
        `member|${ownerRef}|old-member`,
      ]),
    ).toBe('suppress');
    expect(
      restored.gradeEligibility(repoRef, [], hostRef, [
        `member|${ownerRef}|${founderRef}`,
      ]),
    ).toBe('include');
    const unrelated = host('impostor');
    unrelated.metadata.annotations = {
      'backstage.io/managed-by-origin-location': 'url:untrusted',
    };
    expect(
      (await load([...entities, unrelated])).resolveMember(founderRef),
    ).toBeUndefined();
  });

  it('captures a confirmed missing member before catalog publication and rechecks recovery, membership and freshness', async () => {
    const { repository, team, member, absent } = fixture();
    const base = [repository, team, member, host('alex')];
    const callback = {
      sourceInstance,
      userId: missing.id,
      observedAt: at,
      notFoundSince: at,
    };
    const scoped = await NotificationAudience.forMember(
      catalogServiceMock({ entities: base }),
      credentials,
      sourceInstance,
      missing.id,
    );
    const [notice] = scoped.missingMembers(new Date(at), callback);
    expect(notice).toMatchObject({
      teamRef: ownerRef,
      teamId: owner.id,
      userId: missing.id,
      weekStart: at,
    });
    const [recipient] = scoped.missingMemberRecipients(notice);
    expect(recipient).toMatchObject({ userRef: hostRef });
    const current = await load([...base, absent]);
    expect(
      current.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(at),
      ),
    ).toBe('include');
    expect(
      current.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date('2026-11-06'),
      ),
    ).toBe('hold');
    expect(current.missingMembers(new Date('2026-11-11T06:00Z'))).toEqual([]);
    const nextWeek = '2026-11-11T06:00:00.000Z';
    const [reminder] = current.missingMembers(new Date(nextWeek), {
      ...callback,
      observedAt: nextWeek,
    });
    expect(reminder.weekStart).toBe(nextWeek);
    const recovered = {
      ...absent,
      spec: { ...absent.spec, ldap: { email: 'back@example.test' } },
    };
    const afterRecovery = await load([...base, recovered]);
    expect(
      afterRecovery.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(at),
      ),
    ).toBe('suppress');
    expect(
      afterRecovery.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(nextWeek),
        true,
      ),
    ).toBe('include');
    expect(
      afterRecovery.missingMemberEligibility(
        notice,
        hostRef,
        [],
        new Date(nextWeek),
        true,
      ),
    ).toBe('suppress');
  });

  it('checks a source roster once for owner and LDAP delivery and lets an independent follow survive a removal', async () => {
    const directory = await load([...Object.values(fixture()), host('alex')]);
    const [notice] = directory.missingMembers(new Date(at));
    const [recipient] = directory.missingMemberRecipients(notice);
    const lookup = jest.fn(async () => ({
      state: 'found' as const,
      data: { _id: owner.id, members: [{ user_id: 'replaced' }] },
    }));
    const verify = createRosterVerifier(lookup);
    expect(
      await directory.gradeEligibility(
        repoRef,
        [],
        hostRef,
        recipient.reasons,
        verify,
      ),
    ).toBe('suppress');
    expect(
      await directory.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(at),
        false,
        verify,
      ),
    ).toBe('suppress');
    expect(
      await directory.gradeEligibility(
        repoRef,
        [follow(repoRef)],
        hostRef,
        [...recipient.reasons, `follow|${repoRef}`],
        verify,
      ),
    ).toBe('include');
    expect(lookup).toHaveBeenCalledTimes(1);
    const partial = createRosterVerifier(async () => ({
      state: 'found',
      data: { _id: owner.id, members: [null] },
    }));
    expect(
      await directory.gradeEligibility(
        repoRef,
        [],
        hostRef,
        recipient.reasons,
        partial,
      ),
    ).toBe('hold');
    const noLongerMissingMember = createRosterVerifier(async () => ({
      state: 'found',
      data: { _id: owner.id, members: [{ user_id: founder.id }] },
    }));
    expect(
      await directory.gradeEligibility(
        repoRef,
        [],
        hostRef,
        recipient.reasons,
        noLongerMissingMember,
      ),
    ).toBe('include');
    expect(
      await directory.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(at),
        false,
        noLongerMissingMember,
      ),
    ).toBe('suppress');
  });

  it('suppresses a previously eligible recipient once the host user is orphaned', async () => {
    const entities = Object.values(fixture());
    const active = await load([...entities, host('alex')]);
    const [notice] = active.missingMembers(new Date(at));
    const [recipient] = active.missingMemberRecipients(notice);
    const orphan = host('alex');
    orphan.metadata.annotations!['backstage.io/orphan'] = 'true';
    const current = await load([...entities, orphan]);
    expect(
      current.gradeEligibility(repoRef, [follow(repoRef)], hostRef, [
        `follow|${repoRef}`,
      ]),
    ).toBe('suppress');
    expect(
      current.missingMemberEligibility(
        notice,
        hostRef,
        recipient.reasons,
        new Date(at),
      ),
    ).toBe('suppress');
  });

  it('rejects unmanaged catalog targets', async () => {
    const { repository } = fixture();
    repository.metadata.annotations![
      'backstage.io/managed-by-origin-location'
    ] = 'url:unmanaged';
    await expect(
      getSubscriptionTarget(
        catalogServiceMock({ entities: [repository] }),
        credentials,
        stringifyEntityRef(repository),
      ),
    ).rejects.toThrow('managed Pyxis');
  });
});
