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

import { z } from 'zod';
import { json } from 'express';
import Router from 'express-promise-router';
import type {
  HttpAuthService,
  BackstageCredentials,
} from '@backstage/backend-plugin-api';
import type { CatalogService } from '@backstage/plugin-catalog-node';
import { InputError, NotAllowedError, NotFoundError } from '@backstage/errors';
import type { SourceKey } from '@red-hat-developer-hub/backstage-plugin-software-index-common';
import type { RepositoryChiReadResult } from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import {
  NotificationAudience,
  getSubscriptionTarget,
  type MissingMemberObservation,
} from './audience';
import type { NotificationStore } from './notificationStore';
import { checkEntry } from './eligibility';
import { describeEvent } from './message';

const id = z.string().min(1).max(512);
const source = z
  .object({ sourceInstance: id, id, kind: z.literal('repository') })
  .strict();
const observation = z
  .object({
    sourceInstance: id,
    userId: id,
    observedAt: z.string().datetime(),
    notFoundSince: z.string().datetime(),
  })
  .strict()
  .refine(
    value => Date.parse(value.notFoundSince) <= Date.parse(value.observedAt),
  );
const preference = z
  .object({ targetRef: id, preference: z.enum(['default', 'mute', 'follow']) })
  .strict();

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new InputError('Invalid Software Index notification request');
  return result.data;
}

export function createRouter(options: {
  httpAuth: HttpAuthService;
  catalog: CatalogService;
  store: NotificationStore;
  serviceCredentials: BackstageCredentials;
  trustedUserOrigins?: string[];
  grade(source: SourceKey<'repository'>): Promise<RepositoryChiReadResult>;
  missingMember(observation: MissingMemberObservation): Promise<void>;
}) {
  const { httpAuth, catalog, store, serviceCredentials, trustedUserOrigins } =
    options;
  const router = Router();
  router.use('/internal', async (req, _res, next) => {
    const credentials = await httpAuth.credentials(req, { allow: ['service'] });
    if (credentials.principal.subject !== 'plugin:catalog')
      throw new NotAllowedError('Catalog credentials required');
    next();
  });
  router.use(json({ limit: '16kb' }));
  router.post('/internal/grades', async (req, res) => {
    res.json(await options.grade(parse(source, req.body)));
  });
  router.post('/internal/missing-member', async (req, res) => {
    await options.missingMember(parse(observation, req.body));
    res.status(204).end();
  });

  router.route('/subscriptions').all(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'PUT') {
      next();
      return;
    }
    const credentials = await httpAuth.credentials(req, { allow: ['user'] });
    const userRef = credentials.principal.userEntityRef;
    const change =
      req.method === 'PUT' ? parse(preference, req.body) : undefined;
    const ref = change?.targetRef ?? parse(id, req.query.targetRef);
    const target = await getSubscriptionTarget(catalog, credentials, ref);
    const directory = await NotificationAudience.forTarget(
      catalog,
      serviceCredentials,
      target.ref,
      trustedUserOrigins,
    );
    if (change)
      await store.setPreference(userRef, target.ref, change.preference);
    res.json(
      directory.subscriptionStatus(
        target,
        userRef,
        await store.preferencesForTargets(
          directory.preferenceTargets(target.ref),
          userRef,
        ),
      ),
    );
  });
  router.get('/editions/:id', async (req, res) => {
    const credentials = await httpAuth.credentials(req, { allow: ['user'] });
    const userRef = credentials.principal.userEntityRef;
    const entries = await store.getEdition(
      parse(z.string().uuid(), req.params.id),
      userRef,
      true,
    );
    if (!entries) throw new NotFoundError('Notification edition was not found');
    const directory = await NotificationAudience.load(
      catalog,
      serviceCredentials,
      trustedUserOrigins,
    );
    const visible = [];
    const now = new Date();
    for (const { event, reasons } of entries) {
      if (
        (await checkEntry({
          catalog,
          credentials,
          store,
          directory,
          userRef,
          event,
          historical: true,
          reasons,
          now,
        })) === 'include'
      )
        visible.push(describeEvent(event));
    }
    res.json({ entries: visible });
  });
  return router;
}
