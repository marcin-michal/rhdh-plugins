/*
 * Copyright Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *    http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { ConfigReader } from '@backstage/config';
import type { Entity } from '@backstage/catalog-model';
import type { CatalogProcessorCache } from '@backstage/plugin-catalog-node';
import { mockServices } from '@backstage/backend-test-utils';
import type { JsonObject, JsonValue } from '@backstage/types';
import {
  Client,
  EqualityFilter,
  SizeLimitExceededError,
  type SearchResult,
} from 'ldapts';
import { createPyxisLdapLookup, type PyxisLdapLookup } from './ldap';
import { PyxisLdapUserProcessor } from './ldapUserProcessor';
import { projectEntity } from './projection';
import { planMutation } from './reconciliation';
import { ldapSettings, scanFixture, settings } from './testSupport';

function config(overrides: JsonObject = {}) {
  return new ConfigReader({
    catalog: { pyxisLdap: { ...ldapSettings, ...overrides } },
  });
}

describe('Pyxis LDAP lookup', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    jest.spyOn(Client.prototype, 'bind').mockResolvedValue();
    jest.spyOn(Client.prototype, 'unbind').mockResolvedValue();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('leaves LDAP disabled when its configuration is absent', async () => {
    await expect(
      createPyxisLdapLookup(new ConfigReader({}), ['internal']),
    ).resolves.toBeUndefined();
  });

  it.each([
    { url: 'ldap://directory.example.test' },
    { url: 'not a URL' },
    { bindDn: 'EXTERNAL' },
    { certificateFile: '/unused/cert' },
    { sourceInstances: ['unconfigured'] },
  ])('rejects an invalid configuration %j', async overrides => {
    await expect(
      createPyxisLdapLookup(config(overrides), ['internal']),
    ).rejects.toThrow('catalog.pyxisLdap');
    expect(Client.prototype.bind).not.toHaveBeenCalled();
  });

  it('searches by the literal Pyxis ID and uses only the selected LDAP attributes', async () => {
    const id = 'person-A+(test)';
    const search = jest.spyOn(Client.prototype, 'search').mockResolvedValue({
      searchEntries: [
        {
          dn: ldapSettings.baseDn,
          rhatuuid: id,
          CN: ' Sample Person ',
          RHATPRIMARYMAIL: 'sample@example.test',
        },
      ],
      searchReferences: [],
    });
    const ldap = (await createPyxisLdapLookup(config(), ['internal']))!;
    await expect(ldap.lookup(id, signal)).resolves.toEqual({
      state: 'found',
      displayName: 'Sample Person',
      email: 'sample@example.test',
    });
    expect(Client.prototype.bind).toHaveBeenCalledWith(
      ldapSettings.bindDn,
      ldapSettings.bindPassword,
    );
    expect(search).toHaveBeenCalledWith(
      ldapSettings.baseDn,
      expect.objectContaining({
        scope: 'sub',
        timeLimit: 5,
        attributes: ['rhatUUID', 'cn', 'rhatPrimaryMail'],
        filter: expect.objectContaining({ attribute: 'rhatUUID', value: id }),
      }),
    );
    expect(search.mock.calls[0][1]?.filter).toBeInstanceOf(EqualityFilter);
    expect(search.mock.calls[0][1]?.sizeLimit).toBeUndefined();
    expect(Client.prototype.unbind).toHaveBeenCalledTimes(1);
  });

  it('returns a unique match with just its usable attributes', async () => {
    jest.spyOn(Client.prototype, 'search').mockResolvedValue({
      searchEntries: [
        {
          dn: ldapSettings.baseDn,
          rhatUUID: 'person-A',
          cn: 'Sample Person',
          rhatPrimaryMail: 'invalid address',
        },
      ],
      searchReferences: [],
    });
    const ldap = (await createPyxisLdapLookup(config(), ['internal']))!;
    await expect(ldap.lookup('person-A', signal)).resolves.toEqual({
      state: 'found',
      displayName: 'Sample Person',
    });
  });

  it('confirms a miss only for a successful empty search without referrals', async () => {
    const user = { dn: ldapSettings.baseDn, rhatUUID: 'person-A' };
    const search = jest
      .spyOn(Client.prototype, 'search')
      .mockResolvedValueOnce({ searchEntries: [], searchReferences: [] })
      .mockRejectedValueOnce(new SizeLimitExceededError());
    const inconclusive: SearchResult[] = [
      { searchEntries: [user, user], searchReferences: [] },
      { searchEntries: [], searchReferences: ['ldaps://another.example.test'] },
      {
        searchEntries: [{ ...user, rhatUUID: 'PERSON-A' }],
        searchReferences: [],
      },
    ];
    inconclusive.forEach(result => search.mockResolvedValueOnce(result));

    const ldap = (await createPyxisLdapLookup(config(), ['internal']))!;
    await expect(ldap.lookup('person-A', signal)).resolves.toEqual({
      state: 'not-found',
    });
    await expect(ldap.lookup('person-A', signal)).rejects.toBeInstanceOf(
      SizeLimitExceededError,
    );
    for (const _ of inconclusive) {
      await expect(ldap.lookup('person-A', signal)).resolves.toBeUndefined();
    }
    expect(Client.prototype.unbind).toHaveBeenCalledTimes(5);
  });

  it('uses different cache keys for different directory or bind identities', async () => {
    const [original, differentBind, differentBase, rotatedPassword] =
      await Promise.all(
        [
          {},
          { bindDn: 'cn=another-reader,dc=example,dc=test' },
          { baseDn: 'ou=another,dc=example,dc=test' },
          { bindPassword: 'rotated-password' },
        ].map(overrides =>
          createPyxisLdapLookup(config(overrides), ['internal']),
        ),
      );
    expect(differentBind!.cacheKey).not.toBe(original!.cacheKey);
    expect(differentBase!.cacheKey).not.toBe(original!.cacheKey);
    expect(rotatedPassword!.cacheKey).toBe(original!.cacheKey);
  });
});

describe('Pyxis LDAP user processor', () => {
  const oneHour = 60 * 60 * 1000;
  const fiveMinutes = 5 * 60 * 1000;
  let user: Entity;

  beforeAll(async () => {
    const plan = planMutation(
      'internal',
      [],
      await scanFixture(),
      settings.providers.internal,
    );
    user = projectEntity(
      plan.projections.find(projection => projection.source.id === 'person-A')!,
    );
  });

  function setup() {
    const values = new Map<string, JsonValue>();
    const cache: CatalogProcessorCache = {
      async get<Item extends JsonValue>(key: string) {
        return values.get(key) as Item | undefined;
      },
      async set(key, value) {
        values.set(key, value);
      },
    };
    let now = 0;
    const lookup = jest.fn<
      ReturnType<PyxisLdapLookup['lookup']>,
      Parameters<PyxisLdapLookup['lookup']>
    >();
    const processor = new PyxisLdapUserProcessor(
      { sourceInstances: new Set(['internal']), cacheKey: 'ldap', lookup },
      new AbortController().signal,
      mockServices.logger.mock(),
      () => now,
    );
    return {
      lookup,
      advance(ms: number) {
        now += ms;
      },
      process(entity = user) {
        return processor.postProcessEntity(entity, undefined, jest.fn(), cache);
      },
    };
  }

  it('only looks up owned users for a configured Pyxis instance', async () => {
    const { lookup, process } = setup();
    const unrelated = [
      { ...user, kind: 'Group' },
      { ...user, metadata: { ...user.metadata, namespace: 'default' } },
      { ...user, metadata: { ...user.metadata, name: 'wrong-ref' } },
      {
        ...user,
        metadata: {
          ...user.metadata,
          annotations: {
            ...user.metadata.annotations,
            'pyxis.redhat.com/source-instance': 'unconfigured',
          },
        },
      },
    ];
    for (const entity of unrelated) {
      await expect(process(entity)).resolves.toBe(entity);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('keeps the last confirmed result on failure and replaces it on recovery', async () => {
    const { lookup, process, advance } = setup();
    lookup
      .mockResolvedValueOnce({
        state: 'found',
        displayName: 'Sample Person',
        email: 'sample@example.test',
      })
      .mockRejectedValueOnce(new Error('LDAP unavailable'))
      .mockResolvedValueOnce({ state: 'not-found' })
      .mockResolvedValueOnce({
        state: 'found',
        displayName: 'Recovered Person',
      });

    const found = await process();
    expect(found).toMatchObject({
      metadata: { ...user.metadata, title: 'Sample Person' },
      spec: {
        ...user.spec,
        profile: { displayName: 'Sample Person' },
        ldap: { email: 'sample@example.test' },
      },
    });
    expect(found.spec?.profile).not.toHaveProperty('email');
    expect(lookup).toHaveBeenCalledWith('person-A', expect.any(AbortSignal));

    advance(oneHour - 1);
    await expect(process()).resolves.toEqual(found);
    expect(lookup).toHaveBeenCalledTimes(1);
    advance(1);
    await expect(process()).resolves.toEqual(found);
    advance(fiveMinutes - 1);
    await expect(process()).resolves.toEqual(found);
    expect(lookup).toHaveBeenCalledTimes(2);

    advance(1);
    const missing = await process();
    expect(missing).toEqual({
      ...user,
      spec: { ...user.spec, ldap: { notFound: true } },
    });
    advance(oneHour - 1);
    await expect(process()).resolves.toEqual(missing);
    expect(lookup).toHaveBeenCalledTimes(3);

    advance(1);
    const recovered = await process();
    expect(recovered.metadata.title).toBe('Recovered Person');
    expect(recovered.spec).not.toHaveProperty('ldap');
    expect(recovered.spec?.memberOf).toEqual(user.spec?.memberOf);
  });

  it('leaves a user unflagged when the first lookup is inconclusive', async () => {
    const { lookup, process, advance } = setup();
    lookup
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ state: 'not-found' });

    await expect(process()).resolves.toBe(user);
    await expect(process()).resolves.toBe(user);
    expect(lookup).toHaveBeenCalledTimes(1);
    advance(fiveMinutes);
    await expect(process()).resolves.toMatchObject({
      spec: { ldap: { notFound: true } },
    });
  });
});
