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

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import type { Config } from '@backstage/config';
import { Client, EqualityFilter, type Entry } from 'ldapts';
import { Pool } from 'tarn';
import { z } from 'zod';

const MAX_CONNECTIONS = 2;
const CONNECTION_IDLE_MS = 60_000;
const BIND_RETRY_MS = 30_000;

const distinguishedName = z.string().regex(/^[^=]+=/);
const ldapConfigSchema = z
  .object({
    sourceInstances: z.array(z.string()).nonempty(),
    url: z
      .string()
      .url()
      .pipe(
        z.string().refine(value => {
          const url = new URL(value);
          return (
            url.protocol === 'ldaps:' &&
            !!url.hostname &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            (url.pathname === '' || url.pathname === '/')
          );
        }),
      ),
    baseDn: distinguishedName,
    bindDn: distinguishedName,
    bindPassword: z.string().min(1),
    caFile: z.string().min(1).optional(),
  })
  .strict();

export const ldapLookupResultSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('found'),
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[^\p{Cc}\uFFFD]+$/u)
      .optional()
      .catch(undefined),
    email: z.string().trim().email().max(320).optional().catch(undefined),
  }),
  z.object({ state: z.literal('not-found') }),
]);

export type LdapLookupResult = z.infer<typeof ldapLookupResultSchema>;

export interface PyxisLdapLookup {
  sourceInstances: ReadonlySet<string>;
  cacheKey: string;
  close(): Promise<void>;
  lookup(
    userId: string,
    signal: AbortSignal,
  ): Promise<LdapLookupResult | undefined>;
}

function singleAttribute(entry: Entry, name: string): string | undefined {
  const key = name.toLowerCase();
  const values = Object.entries(entry).flatMap(([attribute, value]) => {
    if (attribute.toLowerCase() !== key) {
      return [];
    }
    return Array.isArray(value) ? value : [value];
  });
  const unique = [...new Set(values)];
  return unique.length === 1 && typeof unique[0] === 'string'
    ? unique[0]
    : undefined;
}

export async function createPyxisLdapLookup(
  config: Config,
  providerInstances: readonly string[],
): Promise<PyxisLdapLookup | undefined> {
  const ldapConfig = config.getOptionalConfig('catalog.pyxisLdap');
  if (!ldapConfig) {
    return undefined;
  }

  const parsed = ldapConfigSchema.safeParse(ldapConfig.get());
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join('.'));
    throw new Error(
      [
        'Invalid catalog.pyxisLdap configuration',
        ...fields.filter(Boolean),
      ].join(' '),
    );
  }

  const settings = parsed.data;
  if (
    settings.sourceInstances.some(
      instance => !providerInstances.includes(instance),
    )
  ) {
    throw new Error(
      'catalog.pyxisLdap.sourceInstances must name configured Pyxis providers',
    );
  }

  let secureContext;
  try {
    secureContext = createSecureContext({
      ca: settings.caFile ? await readFile(settings.caFile) : undefined,
      minVersion: 'TLSv1.2',
    });
  } catch {
    throw new Error('Could not initialize catalog.pyxisLdap TLS trust');
  }

  const url = new URL(settings.url);
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const directoryHash = createHash('sha256')
    .update(JSON.stringify([url.href, settings.baseDn, settings.bindDn]))
    .digest('hex');

  const pool = new Pool<Client>({
    min: 0,
    max: MAX_CONNECTIONS,
    acquireTimeoutMillis: 8000,
    idleTimeoutMillis: CONNECTION_IDLE_MS,
    create: async () =>
      new Client({
        url: url.href,
        autoRebind: true,
        connectTimeout: 3000,
        timeout: 5000,
        tlsOptions: {
          secureContext,
          rejectUnauthorized: true,
          servername: isIP(hostname) ? undefined : hostname,
        },
      }),
    destroy: client => client.unbind(),
  });
  let closing: Promise<void> | undefined;
  let retryBindAt = 0;

  const ensureBound = async (client: Client): Promise<boolean> => {
    if (client.isBound) {
      return true;
    }
    if (Date.now() < retryBindAt) {
      return false;
    }
    try {
      await client.bind(settings.bindDn, settings.bindPassword);
      return true;
    } catch (error) {
      retryBindAt = Date.now() + BIND_RETRY_MS;
      await client.unbind().catch(() => {});
      throw error;
    }
  };

  return {
    sourceInstances: new Set(settings.sourceInstances),
    cacheKey: `ldap-user-v1:${directoryHash}`,
    close() {
      closing ??= pool.destroy().then(() => {});
      return closing;
    },
    async lookup(userId, signal) {
      if (closing || signal.aborted) {
        return undefined;
      }

      // Lease a session exclusively so connections and reconnect binds are serialized per client.
      const acquisition = pool.acquire();
      const cancel = () => acquisition.abort();
      signal.addEventListener('abort', cancel, { once: true });
      let client: Client | undefined;
      try {
        client = await acquisition.promise;
        if (closing || signal.aborted || !(await ensureBound(client))) {
          return undefined;
        }
        if (closing || signal.aborted) {
          return undefined;
        }

        const { searchEntries, searchReferences } = await client.search(
          settings.baseDn,
          {
            scope: 'sub',
            timeLimit: 5,
            // ldapts can suppress size-limit errors when a client limit is set.
            filter: new EqualityFilter({
              attribute: 'rhatUUID',
              value: userId,
            }),
            attributes: ['rhatUUID', 'cn', 'rhatPrimaryMail'],
          },
        );

        if (
          closing ||
          signal.aborted ||
          searchReferences.length ||
          searchEntries.length > 1
        ) {
          return undefined;
        }

        const [entry] = searchEntries;
        if (!entry) {
          return { state: 'not-found' };
        }
        if (singleAttribute(entry, 'rhatUUID') !== userId) {
          return undefined;
        }

        return ldapLookupResultSchema.parse({
          state: 'found',
          displayName: singleAttribute(entry, 'cn'),
          email: singleAttribute(entry, 'rhatPrimaryMail'),
        });
      } catch (error) {
        if (closing || signal.aborted) {
          return undefined;
        }
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
        if (client) {
          pool.release(client);
        }
      }
    },
  };
}
