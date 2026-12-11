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

import type { AddressInfo } from 'node:net';
import { createBackendModule } from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import notifications from '@backstage/plugin-notifications-backend';
import email, {
  notificationsEmailTemplateExtensionPoint,
} from '@backstage/plugin-notifications-backend-module-email';
import {
  notificationService,
  type NotificationService,
} from '@backstage/plugin-notifications-node';
import backend from './index';
import { sendDigest } from './message';

it('submits one edition to the host inbox and renders it once for the email transport', async () => {
  let sender: NotificationService;
  let recordRender!: (user: string) => void;
  const renderedOnce = new Promise<string>(done => {
    recordRender = done;
  });
  const rendered = jest.fn(async (notification: { user: string | null }) => {
    recordRender(notification.user ?? '');
    return 'Software Index test edition';
  });
  const capture = createBackendModule({
    pluginId: 'notifications',
    moduleId: 'test-mail',
    register(reg) {
      reg.registerInit({
        deps: { renderer: notificationsEmailTemplateExtensionPoint },
        async init({ renderer }) {
          renderer.setTemplateRenderer({ getText: rendered });
        },
      });
    },
  });
  const probe = createBackendModule({
    pluginId: 'software-index',
    moduleId: 'test-digest',
    register(reg) {
      reg.registerInit({
        deps: { service: notificationService },
        async init({ service }) {
          sender = service;
        },
      });
    },
  });
  const test = await startTestBackend({
    features: [
      backend,
      notifications,
      email,
      capture,
      probe,
      catalogServiceMock.factory({
        entities: [
          {
            apiVersion: 'backstage.io/v1alpha1',
            kind: 'User',
            metadata: { name: 'alex' },
            spec: { memberOf: [], profile: { email: 'alex@example.test' } },
          },
        ],
      }),
      mockServices.rootConfig.factory({
        data: {
          app: { baseUrl: 'https://hub.example.test' },
          notifications: {
            processors: {
              email: {
                sender: 'index@example.test',
                transportConfig: { transport: 'stream' },
              },
            },
          },
        },
      }),
    ],
  });
  try {
    const userRef = 'user:default/alex';
    const edition = '39c91c45-2412-4440-a268-e2fce4cdff14';
    await sendDigest(sender!, {
      id: edition,
      userRef,
      events: ['a', 'b'].map(team => ({
        key: team,
        kind: 'ldap-not-found',
        detectedAt: '2026-12-01T10:00:00Z',
        targetKey: `group:pyxis/${team}`,
        payload: {
          teamName: team,
          userId: 'missing-person',
          observedAt: '2026-12-01T10:00:00Z',
        },
      })),
    });
    const api = `http://localhost:${
      (test.server.address() as AddressInfo).port
    }/api/notifications`;
    const inbox = await fetch(api, {
      headers: {
        authorization: `Bearer ${mockCredentials.user.token(userRef)}`,
      },
    });
    expect(inbox.status).toBe(200);
    expect(await inbox.json()).toMatchObject({
      totalCount: 1,
      notifications: [
        {
          user: userRef,
          payload: {
            scope: edition,
            link: `/software-index?edition=${edition}`,
            description: expect.stringContaining('missing-person'),
          },
        },
      ],
    });
    // The processor runs asynchronously after Backstage accepts the submission.
    await expect(renderedOnce).resolves.toBe(userRef);
    expect(rendered).toHaveBeenCalledTimes(1);
  } finally {
    await test.stop();
  }
});
