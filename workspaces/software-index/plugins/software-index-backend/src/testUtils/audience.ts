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

import type { Entity } from '@backstage/catalog-model';
import {
  PYXIS_ANNOTATIONS,
  PYXIS_ENTITY_TYPES,
  PYXIS_RELATIONS,
  type PyxisKind,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import {
  sourceName,
  sourceRef,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-node';

export const at = '2026-11-04T06:00:00.000Z';
export const sourceInstance = 'test';
function key<K extends PyxisKind>(kind: K, id: number) {
  return { sourceInstance, kind, id: id.toString().padStart(24, '0') };
}
export const repo = key('repository', 1);
const listing = key('listing', 2);
export const owner = key('team', 3);
export const listingOwner = key('team', 4);
export const founder = key('user', 5);
export const missing = key('user', 6);
export const repoRef = sourceRef(repo);
export const listingRef = sourceRef(listing);
export const ownerRef = sourceRef(owner);
export const founderRef = sourceRef(founder);
export const hostRef = 'user:default/alex';

export function managed(
  source: ReturnType<typeof key>,
  projection: object,
  spec: Entity['spec'] = {},
): Entity {
  const instance = source.sourceInstance;
  return {
    apiVersion: 'backstage.io/v1alpha1',
    kind: {
      team: 'Group',
      repository: 'Resource',
      listing: 'Resource',
      user: 'User',
    }[source.kind],
    metadata: {
      namespace: 'pyxis',
      name: sourceName(source),
      title: source.id,
      annotations: {
        'backstage.io/managed-by-origin-location': `pyxis:${instance}`,
        'backstage.io/managed-by-location': `pyxis:${instance}/${source.kind}/${source.id}`,
        [PYXIS_ANNOTATIONS.sourceInstance]: instance,
        [PYXIS_ANNOTATIONS.sourceKind]: source.kind,
        [PYXIS_ANNOTATIONS.sourceId]: source.id,
        [PYXIS_ANNOTATIONS.providerId]: `pyxis-provider:${instance}`,
        [PYXIS_ANNOTATIONS.projectionVersion]: '1',
      },
    },
    spec: {
      ...(source.kind === 'user'
        ? {}
        : { type: PYXIS_ENTITY_TYPES[source.kind] }),
      ...spec,
      pyxis: JSON.parse(
        JSON.stringify({
          version: '1',
          source,
          observation: {
            contractVersion: '1',
            startedAt: at,
            observedAt: at,
            traversal: { complete: true, atomic: false, pages: 1, records: 1 },
          },
          ...projection,
        }),
      ),
    },
  };
}

export function host(name: string, email = 'Person@Example.test'): Entity {
  return {
    kind: 'User',
    apiVersion: 'backstage.io/v1alpha1',
    metadata: {
      name,
      annotations: { 'backstage.io/managed-by-origin-location': 'ldap:corp' },
    },
    spec: { profile: { email }, memberOf: [] },
  };
}

export function fixture() {
  const admission = {
    ownership: 'resolved-id',
    vendor: {
      wirePresence: 'present',
      wireValue: 'redhat',
      classification: 'redhat',
      decision: 'admit',
      policy: 'redhat-only',
    },
  };
  const repository = managed(repo, {
    record: { _id: repo.id, team_id: owner.id },
    ...admission,
  });
  const product = managed(listing, {
    record: { _id: listing.id, team_id: listingOwner.id },
    ...admission,
    associations: {
      subject: listing,
      authority: 'pyxis:listing.repositories',
      complete: true,
      diagnostics: [],
      associations: [
        {
          target: repo,
          entityRef: repoRef,
          provenance: 'direct-listing',
          status: 'projected',
        },
      ],
    },
  });
  product.relations = [
    { type: PYXIS_RELATIONS.hasRepository, targetRef: repoRef },
  ];
  const members = [founder, missing];
  const team = managed(
    owner,
    {
      record: { _id: owner.id, members: [] },
      roster: {
        team: owner,
        members: members.map(user => ({ user })),
        observedAt: at,
        completeness: 'complete',
        organizationalCurrency: 'unverified',
      },
    },
    { members: members.map(sourceRef) },
  );
  const member = managed(
    founder,
    { memberships: [{ team: owner }] },
    { ldap: { email: 'person@example.test' } },
  );
  const absent = managed(
    missing,
    { memberships: [{ team: owner }] },
    { ldap: { notFound: true, observedAt: at, notFoundSince: at } },
  );
  return { repository, product, team, member, absent };
}
