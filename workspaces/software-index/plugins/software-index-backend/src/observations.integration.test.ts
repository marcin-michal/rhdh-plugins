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

import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import express from 'express';
import {
  mockCredentials,
  mockErrorHandler,
  mockServices,
  TestDatabases,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import type { RepositoryChiSnapshot } from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import { sourceRef } from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import {
  fixture,
  host,
  hostRef,
  founder,
  managed,
  missing,
  repo,
  repoRef,
  sourceInstance,
} from './testUtils/audience';
import { date, image, read } from './testUtils/grade';
import { NotificationAudience, createRosterVerifier } from './audience';
import { dispatchDigests, type Digest } from './dispatch';
import { checkEntry } from './eligibility';
import { NotificationStore } from './notificationStore';
import { captureGrade, captureMissingMember } from './observations';
import { createRouter } from './router';

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

it('joins two source observations and weekly LDAP reminders into only the eligible personal editions', async () => {
  const db = await databases.init('SQLITE_3');
  await db.migrate.latest({ directory: resolve(__dirname, '../migrations') });
  const store = new NotificationStore(db);
  await store.syncDeliveryPolicy(true, new Date(date(-24)));
  const { repository, team, member, absent } = fixture();
  const second = { ...repo, sourceInstance: 'other' };
  const secondRef = sourceRef(second);
  const secondRepository = managed(second, {
    ...(repository.spec!.pyxis as object),
    source: second,
  });
  const entities = [
    repository,
    secondRepository,
    team,
    member,
    absent,
    host('alex'),
    host('sam', 'sam@example.test'),
  ];
  const catalog = catalogServiceMock({ entities });
  const credentials = mockCredentials.service();
  let hour = -2;
  const reader = {
    readRepository: async (source: typeof repo) => {
      const snapshot: RepositoryChiSnapshot = read(
        hour,
        [image(hour === -2 ? 'B' : 'C')],
        { source },
      );
      const entity =
        source.sourceInstance === sourceInstance
          ? repository
          : secondRepository;
      entity.spec!.pyxisChi = JSON.parse(
        JSON.stringify({
          schemaVersion: '2',
          enabled: true,
          state: 'ready',
          lastAttempt: { at: date(hour), outcome: 'complete' },
          suppression: null,
          staleAfterSeconds: 86400,
          snapshot,
        }),
      );
      return { state: 'complete' as const, snapshot };
    },
  };
  const app = express().use(
    createRouter({
      store,
      catalog,
      serviceCredentials: credentials,
      httpAuth: mockServices.httpAuth({ pluginId: 'software-index' }),
      grade: source =>
        captureGrade(
          store,
          source,
          reader,
          new AbortController().signal,
          target =>
            NotificationAudience.forTarget(catalog, credentials, target),
        ),
      missingMember: observation =>
        captureMissingMember(store, observation, () =>
          NotificationAudience.forMember(
            catalog,
            credentials,
            sourceInstance,
            missing.id,
          ),
        ),
    }),
    mockErrorHandler(),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const service = mockCredentials.service.token({
    onBehalfOf: mockCredentials.service('plugin:catalog'),
    targetPluginId: 'software-index',
  });
  async function request(
    path: string,
    method: string,
    body: unknown,
    token = service,
  ) {
    const response = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new Error(`${response.status} ${await response.text()}`);
  }
  const sam = 'user:default/sam';
  const preference = (user: string, targetRef: string, value: string) =>
    request(
      '/subscriptions',
      'PUT',
      { targetRef, preference: value },
      mockCredentials.user.token(user),
    );
  const negative = (observedAt: string) => {
    absent.spec!.ldap = { notFound: true, notFoundSince: date(-1), observedAt };
    return request('/internal/missing-member', 'POST', {
      userId: missing.id,
      sourceInstance,
      notFoundSince: date(-1),
      observedAt,
    });
  };
  const send = jest.fn(async (digest: Digest) => digest.id);
  async function dispatch(now: Date) {
    const directory = await NotificationAudience.load(catalog, credentials);
    const rosters = createRosterVerifier(async (_instance, id) => ({
      state: 'found',
      data: {
        _id: id,
        members: [{ user_id: founder.id }, { user_id: missing.id }],
      },
    }));
    return dispatchDigests({
      store,
      now,
      send,
      resolveMember: ref => directory.resolveMember(ref),
      check: (userRef, event, reasons) =>
        checkEntry({
          store,
          catalog,
          credentials,
          directory,
          rosters,
          now,
          userRef,
          event,
          reasons,
        }),
    });
  }
  try {
    await preference(hostRef, repoRef, 'mute');
    await preference(hostRef, secondRef, 'follow');
    await preference(sam, repoRef, 'follow');
    await preference(sam, secondRef, 'follow');
    for (const poll of [-2, -1, -1]) {
      hour = poll;
      for (const source of [repo, second])
        await request('/internal/grades', 'POST', source);
    }
    await negative(date(-1));
    await negative(date(-1));
    await dispatch(new Date(date(0)));
    await dispatch(new Date(date(0)));
    expect(send).toHaveBeenCalledTimes(2);
    const digests = send.mock.calls.map(([digest]) => digest);
    expect(
      digests
        .find(d => d.userRef === hostRef)
        ?.events.map(e => e.kind)
        .sort(),
    ).toEqual(['confirmed-drop', 'ldap-not-found']);
    expect(
      digests
        .find(d => d.userRef === sam)
        ?.events.map(e => e.targetKey)
        .sort(),
    ).toEqual([repoRef, secondRef].sort());
    await negative(date(7 * 24 - 1));
    await dispatch(new Date(date(7 * 24)));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0]).toMatchObject({
      userRef: hostRef,
      events: [{ kind: 'ldap-not-found' }],
    });
  } finally {
    await new Promise<void>((done, reject) =>
      server.close(error => (error ? reject(error) : done())),
    );
  }
});
