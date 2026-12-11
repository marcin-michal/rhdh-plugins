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

import { resolve } from 'node:path';
import { TestDatabases } from '@backstage/backend-test-utils';
import type { Knex } from 'knex';
import { dispatchDigests, type Digest } from './dispatch';
import {
  NotificationStore,
  type NotificationEvent,
  type SavedRecipient,
} from './notificationStore';

const databases = TestDatabases.create({ ids: ['SQLITE_3', 'POSTGRES_16'] });
const selected =
  process.env.PYXIS_DATABASE_MATRIX === 'required'
    ? (['SQLITE_3', 'POSTGRES_16'] as const)
    : (['SQLITE_3'] as const);
const start = '2026-12-08T08:00:00.000Z';
const noon = new Date('2026-12-08T12:00:00.000Z');
const midnight = new Date('2026-12-09T00:00:00.000Z');
const user = 'user:default/anne';
const audience = [{ userRef: user, reasons: ['owner'] }];
const check = async () => 'include' as const;

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>(resolveWait => {
    release = resolveWait;
  });
  return { waiting, release };
}

function event(key: string): NotificationEvent {
  return {
    key,
    kind: 'confirmed-drop',
    targetKey: 'test-repository',
    payload: { image: key },
  };
}

describe.each(selected)('the notification ledger on %s', databaseId => {
  let db: Knex;
  let store: NotificationStore;
  let policyVersion: number;
  let send: jest.Mock<Promise<string>, [Digest]>;
  function observe(
    key: string,
    options: {
      observedAt?: string;
      eventKey?: string;
      recipients?: SavedRecipient[] | (() => Promise<SavedRecipient[]>);
      version?: number;
    } = {},
  ) {
    return store.recordObservation({
      key,
      observedAt: options.observedAt ?? start,
      policyVersion: options.version ?? policyVersion,
      update: () => ({ state: key, events: [event(options.eventKey ?? key)] }),
      recipients: options.recipients ?? audience,
    });
  }

  beforeEach(async () => {
    db = await databases.init(databaseId);
    await db.migrate.latest({ directory: resolve(__dirname, '../migrations') });
    store = new NotificationStore(db);
    policyVersion = await store.syncDeliveryPolicy(
      true,
      new Date('2026-12-08T07:00:00Z'),
    );
    send = jest.fn(async (digest: Digest) => digest.id);
  });

  it('freezes one edition across sources, deduplicates reasons and fences concurrent delivery', async () => {
    const recipients = [
      ...audience,
      { userRef: user, reasons: ['listing', 'owner'] },
    ];
    await observe('first source', { recipients });
    await observe('second source');
    await observe('different checkpoint', {
      eventKey: 'first source',
      recipients: [{ userRef: 'late-subscriber', reasons: [] }],
    });
    const dispatch = () => dispatchDigests({ store, now: noon, check, send });
    await Promise.all([dispatch(), dispatch()]);
    expect(send).toHaveBeenCalledTimes(1);
    const [digest] = send.mock.calls[0];
    expect(digest.userRef).toBe(user);
    expect(digest.events.map(e => e.key)).toEqual([
      'first source',
      'second source',
    ]);
    const entries = await store.getEdition(digest.id, user);
    expect(entries?.[0].reasons).toEqual(['owner', 'listing']);
    expect(
      await store.getEdition(digest.id, 'late-subscriber'),
    ).toBeUndefined();
    await observe('late arrival');
    await dispatch();
    expect(send).toHaveBeenCalledTimes(1);
    await dispatchDigests({ store, now: midnight, check, send });
    expect(send.mock.calls[1][0].events.map(e => e.key)).toEqual([
      'late arrival',
    ]);
  });

  it('suppresses shadow events, obsolete reads and unsubmitted work across cutover', async () => {
    await observe('pending');
    await store.closeWindow(noon.toISOString());
    const shadow = await store.syncDeliveryPolicy(
      false,
      new Date('2026-12-08T13:00:00Z'),
    );
    const recipients = jest.fn(async () => audience);
    await observe('shadow', { version: shadow, recipients });
    policyVersion = await store.syncDeliveryPolicy(
      true,
      new Date('2026-12-08T14:00:00Z'),
    );
    await observe('late shadow read', { version: shadow, recipients });
    expect(recipients).not.toHaveBeenCalled();
    await observe('delayed LDAP observation', {
      observedAt: '2026-12-08T13:30:00Z',
      recipients,
    });
    expect(recipients).not.toHaveBeenCalled();
    await observe('live', { observedAt: '2026-12-08T15:00:00Z' });
    await dispatchDigests({ store, now: midnight, check, send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].events.map(e => e.key)).toEqual(['live']);
  });

  it('keeps checkpoint and event atomic and rejects late observations', async () => {
    const release = barrier();
    const resolving = barrier();
    const older = observe('target', {
      recipients: async () => {
        resolving.release();
        await release.waiting;
        return audience;
      },
    });
    await resolving.waiting;
    await observe('target', {
      observedAt: noon.toISOString(),
      eventKey: 'newer',
    });
    release.release();
    await older;
    const before = await db('notification_event').pluck('logical_key');
    expect(before).toEqual(['newer']);
    const broken = { ...event('bad'), kind: null as unknown as string };
    await expect(
      store.recordObservation({
        key: 'rollback',
        observedAt: start,
        policyVersion,
        update: () => ({ state: true, events: [event('first'), broken] }),
        recipients: audience,
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/not.null|null value/i),
    });
    expect(await store.readCheckpoint('rollback')).toBeUndefined();
    expect(await db('notification_event').pluck('logical_key')).toEqual(before);
  });

  it('checks preference changes and defers only unresolved items in a mixed edition', async () => {
    await store.setPreference(user, 'target', 'follow');
    await store.setPreference('user:default/other', 'target', 'mute');
    expect(await store.preferencesForTargets(['target'])).toHaveLength(2);
    await store.setPreference(user, 'target', 'default');
    expect(await store.getPreference(user, 'target')).toBe('default');
    expect(await store.getPreference('user:default/other', 'target')).toBe(
      'mute',
    );

    for (const id of ['hidden', 'hold', 'eligible']) await observe(id);
    await dispatchDigests({
      store,
      now: noon,
      send,
      check: async (_, e) => {
        if (e.key === 'hidden') return 'suppress';
        if (e.key === 'hold') throw new Error('identity directory unavailable');
        return 'include';
      },
    });
    expect(send.mock.calls[0][0].events.map(e => e.key)).toEqual(['eligible']);
    await dispatchDigests({ store, now: midnight, send, check });
    expect(send.mock.calls[1][0].events.map(e => e.key)).toEqual(['hold']);
  });

  it('resets only the grade baselines whose monitoring stopped', async () => {
    const state = {
      observedAt: start,
      generation: 1,
      episode: 3,
      suspended: false,
    };
    for (const source of ['stopped', 'active']) {
      await store.recordObservation({
        key: source,
        gradeSource: source,
        observedAt: start,
        policyVersion,
        update: () => ({ state, events: [] }),
        recipients: [],
      });
    }
    await observe('ldap');
    await store.suspendUnmonitoredGrades(['active'], noon);
    expect(await store.readCheckpoint('active')).toEqual(state);
    expect(await store.readCheckpoint('ldap')).toBe('ldap');
    const suspended = await store.readCheckpoint('stopped');
    expect(suspended).toMatchObject({
      generation: 2,
      episode: 3,
      suspended: true,
    });
    await store.suspendUnmonitoredGrades(['active'], midnight);
    expect(await store.readCheckpoint('stopped')).toEqual(suspended);
  });

  it('reconsiders held work with the next cutoff in a single catch-up edition', async () => {
    await observe('held');
    await dispatchDigests({
      store,
      now: noon,
      check: async () => 'hold',
      send,
    });
    expect(send).not.toHaveBeenCalled();
    await observe('new', { observedAt: '2026-12-08T13:00:00Z' });
    await dispatchDigests({ store, now: midnight, check, send });
    expect(
      send.mock.calls.map(([digest]) => digest.events.map(e => e.key)),
    ).toEqual([['held', 'new']]);
  });

  it('resolves only saved members and never repeats a previously delivered item', async () => {
    const missing = {
      sourceMemberRef: 'user:pyxis/uid-x',
      reasons: ['member'],
    };
    await observe('followed', {
      recipients: [{ userRef: user, reasons: ['follow'] }, missing],
    });
    await observe('member-only', { recipients: [missing] });
    const resolveMember = jest.fn((): string | undefined => undefined);
    await dispatchDigests({ store, now: noon, check, send, resolveMember });
    expect(send.mock.calls[0][0].events.map(e => e.key)).toEqual(['followed']);
    await dispatchDigests({
      store,
      now: new Date(noon.getTime() + 600_000),
      check,
      send,
      resolveMember,
    });
    expect(resolveMember).toHaveBeenCalledTimes(1);
    resolveMember.mockReturnValue(user);
    await dispatchDigests({ store, now: midnight, check, send, resolveMember });
    expect(send.mock.calls[1][0].events.map(e => e.key)).toEqual([
      'member-only',
    ]);
    expect(
      (await store.getEdition(send.mock.calls[0][0].id, user))?.[0].reasons,
    ).toEqual(['follow', 'member']);
    expect(resolveMember.mock.calls).toEqual([
      [missing.sourceMemberRef],
      [missing.sourceMemberRef],
    ]);
  });

  it('recovers pre-submission claims and holds ambiguous submissions after a restart', async () => {
    await observe('first');
    await store.closeWindow(noon.toISOString());
    const [{ id }] = await store.claimableEditions(noon);
    expect(await store.getEdition(id, user, true)).toBeUndefined();
    const expired = await store.claimEdition(id, noon);
    const later = new Date(noon.getTime() + 30 * 60_000);
    const current = (await store.claimEdition(id, later))!;
    const decisions = (await store.getEdition(id, user))!.map(
      ({ event: e }) => ({ event: e, eligibility: 'include' as const }),
    );
    expect(await store.startSubmission(id, expired!, later, decisions)).toBe(
      false,
    );
    expect(await store.startSubmission(id, current, later, decisions)).toBe(
      true,
    );
    await dispatchDigests({
      store: new NotificationStore(db),
      now: midnight,
      check,
      send,
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      await db('notification_edition').where({ id }).first('status'),
    ).toEqual({ status: 'outcome_unknown' });
  });

  it('never retries a send after a disconnect, and skips an empty authorized edition', async () => {
    await observe('first');
    send.mockRejectedValue(
      new Error('connection closed while waiting for RHDH'),
    );
    expect(
      await dispatchDigests({ store, now: noon, check, send }),
    ).toMatchObject({ outcomeUnknown: 1 });
    await observe('ineligible');
    await dispatchDigests({
      store,
      now: midnight,
      check: async () => 'suppress',
      send,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
