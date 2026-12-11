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
import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { notificationService } from '@backstage/plugin-notifications-node';
import { InputError } from '@backstage/errors';
import {
  PyxisClient,
  readPyxisConfig,
  RepositoryChiReader,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import { createRosterVerifier, NotificationAudience } from './audience';
import { NotificationStore } from './notificationStore';
import { dispatchDigests } from './dispatch';
import { sendDigest } from './message';
import { checkEntry } from './eligibility';
import { captureGrade, captureMissingMember } from './observations';
import { createRouter } from './router';

/** Software Index notification capture and delivery. @public */
export const softwareIndexNotifications = createBackendPlugin({
  pluginId: 'software-index',
  register(reg) {
    reg.registerInit({
      deps: {
        auth: coreServices.auth,
        catalog: catalogServiceRef,
        config: coreServices.rootConfig,
        database: coreServices.database,
        httpAuth: coreServices.httpAuth,
        httpRouter: coreServices.httpRouter,
        lifecycle: coreServices.lifecycle,
        logger: coreServices.logger,
        notifications: notificationService,
        scheduler: coreServices.scheduler,
      },
      async init({
        auth,
        catalog,
        config,
        database,
        httpAuth,
        httpRouter,
        lifecycle,
        logger,
        notifications,
        scheduler,
      }) {
        const db = await database.getClient();
        if (!database.migrations?.skip)
          await db.migrate.latest({
            // RHDH renames the exported package. Both src/ and dist/ are siblings of migrations/.
            // eslint-disable-next-line no-restricted-syntax
            directory: resolve(__dirname, '../migrations'),
          });
        const store = new NotificationStore(db);
        const enabled =
          config.getOptionalBoolean('softwareIndex.notifications.enabled') ===
          true;
        const deliver =
          enabled &&
          config.getOptionalBoolean(
            'softwareIndex.notifications.deliveryEnabled',
          ) === true;
        await store.syncDeliveryPolicy(deliver);
        if (!enabled) {
          await store.suspendUnmonitoredGrades([]);
          return;
        }
        const trustedUserOrigins = config.getOptionalStringArray(
          'softwareIndex.notifications.trustedUserOrigins',
        );
        const serviceCredentials = await auth.getOwnServiceCredentials();
        const settings = readPyxisConfig(config);
        const clients = new Map<string, PyxisClient>();
        const readers = new Map<string, RepositoryChiReader>();
        const shutdown = new AbortController();
        lifecycle.addShutdownHook(async () => {
          shutdown.abort();
          await Promise.all(
            [...clients.values()].map(client => client.close()),
          );
        });
        for (const [instance, provider] of Object.entries(settings.providers)) {
          const source = settings.sources[instance];
          const client = await PyxisClient.create(source, instance);
          clients.set(instance, client);
          if (!provider.chi.enabled) continue;
          readers.set(
            instance,
            new RepositoryChiReader(
              instance,
              client,
              source,
              provider.chi,
              provider.vendorPolicy,
            ),
          );
        }
        await store.suspendUnmonitoredGrades([...readers.keys()]);
        const loadTarget = (ref: string) =>
          NotificationAudience.forTarget(
            catalog,
            serviceCredentials,
            ref,
            trustedUserOrigins,
          );
        httpRouter.use(
          createRouter({
            httpAuth,
            catalog,
            store,
            serviceCredentials,
            trustedUserOrigins,
            grade: source => {
              if (!Object.hasOwn(settings.providers, source.sourceInstance))
                throw new InputError('Unknown Pyxis source');
              return captureGrade(
                store,
                source,
                readers.get(source.sourceInstance),
                shutdown.signal,
                loadTarget,
              );
            },
            missingMember: observation => {
              if (
                !Object.hasOwn(settings.providers, observation.sourceInstance)
              )
                throw new InputError('Unknown Pyxis source');
              return captureMissingMember(store, observation, () =>
                NotificationAudience.forMember(
                  catalog,
                  serviceCredentials,
                  observation.sourceInstance,
                  observation.userId,
                  trustedUserOrigins,
                ),
              );
            },
          }),
        );
        if (deliver)
          await scheduler.scheduleTask({
            id: 'software-index-notification-digests',
            // A short retry tick recovers interrupted work. The database closes only at UTC 00:00 and 12:00.
            frequency: { minutes: 10 },
            timeout: { minutes: 9 },
            scope: 'global',
            fn: async () => {
              const rosters = createRosterVerifier(async (instance, teamId) =>
                clients
                  .get(instance)
                  ?.getTeam(teamId, { signal: shutdown.signal }),
              );
              let directory: Promise<NotificationAudience> | undefined;
              const current = () =>
                (directory ??= NotificationAudience.load(
                  catalog,
                  serviceCredentials,
                  trustedUserOrigins,
                ));
              const totals = await dispatchDigests({
                store,
                now: new Date(),
                resolveMember: async ref =>
                  (await current()).resolveMember(ref),
                check: async (userRef, event, reasons) =>
                  checkEntry({
                    catalog,
                    credentials: serviceCredentials,
                    store,
                    directory: await current(),
                    rosters,
                    userRef,
                    event,
                    reasons,
                    now: new Date(),
                  }),
                send: digest => sendDigest(notifications, digest),
                onError: (error, edition) =>
                  logger.warn('Software Index digest requires attention', {
                    edition,
                    error: String(error),
                  }),
              });
              if (totals.accepted || totals.outcomeUnknown || totals.heldItems)
                logger.info('Software Index digest results', totals);
            },
          });
      },
    });
  },
});
