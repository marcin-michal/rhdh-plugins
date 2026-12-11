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

import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  isUserEntity,
  type Entity,
  type UserEntity,
} from '@backstage/catalog-model';
import type {
  CatalogProcessor,
  CatalogProcessorCache,
  CatalogProcessorEmit,
} from '@backstage/plugin-catalog-node';
import type { JsonObject } from '@backstage/types';
import { PYXIS_ANNOTATIONS } from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import { z } from 'zod';
import {
  ldapLookupResultSchema,
  type LdapLookupResult,
  type PyxisLdapLookup,
} from './ldap';
import { ownedProjection } from './projection';

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;
const cacheSchema = z.object({
  nextLookupAt: z.number().int().nonnegative(),
  result: ldapLookupResultSchema.nullable(),
  notFoundSince: z.number().nonnegative().optional(),
  observedAt: z.number().nonnegative().optional(),
  pending: z
    .array(z.object({ observedAt: z.number(), notFoundSince: z.number() }))
    .optional(),
  retryAt: z.number().optional(),
});

function applyResult(
  entity: UserEntity,
  result: LdapLookupResult | null,
  evidence?: { notFoundSince?: number; observedAt?: number },
): Entity {
  if (!result) {
    return entity;
  }

  // Every catalog pass starts with the provider's unprocessed entity.
  const spec: JsonObject = { ...entity.spec };
  if (result.state === 'not-found') {
    spec.ldap = { notFound: true };
    if (
      evidence?.observedAt !== undefined &&
      evidence.notFoundSince !== undefined
    ) {
      spec.ldap.observedAt = new Date(evidence.observedAt).toISOString();
      spec.ldap.notFoundSince = new Date(evidence.notFoundSince).toISOString();
    }
    return { ...entity, spec };
  }

  const { displayName, email } = result;
  if (email) {
    spec.ldap = { email };
  } else {
    delete spec.ldap;
  }
  if (!displayName) {
    return { ...entity, spec };
  }

  spec.profile = { ...entity.spec.profile, displayName };
  return {
    ...entity,
    metadata: { ...entity.metadata, title: displayName },
    spec,
  };
}

export class PyxisLdapUserProcessor implements CatalogProcessor {
  constructor(
    private readonly ldap: PyxisLdapLookup,
    private readonly shutdown: AbortSignal,
    private readonly logger: LoggerService,
    private readonly now: () => number = Date.now,
    private readonly onMissing?: (observation: {
      sourceInstance: string;
      userId: string;
      notFoundSince: string;
      observedAt: string;
    }) => Promise<void>,
  ) {}

  getProcessorName(): string {
    return 'PyxisLdapUserProcessor';
  }

  async postProcessEntity(
    entity: Entity,
    _location: unknown,
    _emit: CatalogProcessorEmit,
    cache: CatalogProcessorCache,
  ): Promise<Entity> {
    const instance =
      entity.metadata.annotations?.[PYXIS_ANNOTATIONS.sourceInstance];
    if (
      !isUserEntity(entity) ||
      !instance ||
      !this.ldap.sourceInstances.has(instance)
    ) {
      return entity;
    }

    let userId: string;
    try {
      userId = ownedProjection(entity, instance).source.id;
    } catch {
      return entity;
    }

    const parsed = cacheSchema.safeParse(await cache.get(this.ldap.cacheKey));
    const cached = parsed.success ? parsed.data : undefined;
    const previous = cached?.result ?? null;
    const now = this.now();
    const lookupDue = !cached || now >= cached.nextLookupAt;
    const pending = cached?.pending ?? [];
    const retryDue = pending.length > 0 && now >= (cached?.retryAt ?? 0);
    if (this.shutdown.aborted || (!lookupDue && !retryDue)) {
      return applyResult(entity, previous, this.onMissing ? cached : undefined);
    }

    let lookup: LdapLookupResult | undefined;
    if (lookupDue) {
      try {
        lookup = await this.ldap.lookup(userId, this.shutdown);
      } catch {
        this.logger.debug('Pyxis LDAP user lookup failed');
      }
    }
    if (this.shutdown.aborted)
      return applyResult(entity, previous, this.onMissing ? cached : undefined);

    const result = lookup ?? previous;
    const observedAt = lookup ? this.now() : cached?.observedAt;
    const notFoundSince =
      previous?.state === 'not-found'
        ? cached?.notFoundSince ?? observedAt
        : observedAt;
    if (
      this.onMissing &&
      lookup?.state === 'not-found' &&
      observedAt !== undefined &&
      notFoundSince !== undefined
    ) {
      // Refresh the same undelivered absence through an outage. Keep separate
      // episodes if the user recovers and goes missing again before capture.
      const last = pending[pending.length - 1];
      if (last?.notFoundSince === notFoundSince) last.observedAt = observedAt;
      else pending.push({ observedAt, notFoundSince });
    }
    if (this.onMissing && (retryDue || lookupDue)) {
      while (pending.length) {
        const [event] = pending;
        try {
          await this.onMissing({
            sourceInstance: instance,
            userId,
            observedAt: new Date(event.observedAt).toISOString(),
            notFoundSince: new Date(event.notFoundSince).toISOString(),
          });
          pending.shift();
        } catch {
          this.logger.warn(
            'Pyxis missing-member notification capture will be retried',
          );
          break;
        }
      }
    }

    const next = {
      result,
      nextLookupAt: lookupDue
        ? now + (lookup ? REFRESH_INTERVAL_MS : RETRY_INTERVAL_MS)
        : cached.nextLookupAt,
      ...(this.onMissing &&
      result?.state === 'not-found' &&
      observedAt !== undefined &&
      notFoundSince !== undefined
        ? { observedAt, notFoundSince }
        : {}),
      ...(this.onMissing && pending.length
        ? { pending, retryAt: now + RETRY_INTERVAL_MS }
        : {}),
    };
    await cache.set(this.ldap.cacheKey, next);
    return applyResult(entity, result, next);
  }
}
