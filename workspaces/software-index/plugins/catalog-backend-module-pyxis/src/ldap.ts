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
import { z } from 'zod';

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
    certificateFile: z.string().min(1).optional(),
    keyFile: z.string().min(1).optional(),
  })
  .strict()
  .refine(value => Boolean(value.certificateFile) === Boolean(value.keyFile), {
    path: ['certificateFile'],
  });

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

  const [ca, cert, key] = await Promise.all(
    [settings.caFile, settings.certificateFile, settings.keyFile].map(path =>
      path ? readFile(path) : undefined,
    ),
  ).catch(() => {
    throw new Error('Could not read catalog.pyxisLdap TLS files');
  });
  let secureContext;
  try {
    secureContext = createSecureContext({
      ca,
      cert,
      key,
      minVersion: 'TLSv1.2',
    });
  } catch {
    throw new Error('Invalid catalog.pyxisLdap TLS material');
  }

  const url = new URL(settings.url);
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const directoryHash = createHash('sha256')
    .update(JSON.stringify([url.href, settings.baseDn, settings.bindDn]))
    .digest('hex');

  return {
    sourceInstances: new Set(settings.sourceInstances),
    cacheKey: `ldap-user-v1:${directoryHash}`,
    async lookup(userId, signal) {
      if (signal.aborted) {
        return undefined;
      }

      const client = new Client({
        url: url.href,
        autoRebind: true,
        connectTimeout: 3000,
        timeout: 5000,
        tlsOptions: {
          secureContext,
          rejectUnauthorized: true,
          servername: isIP(hostname) ? undefined : hostname,
        },
      });

      try {
        await client.bind(settings.bindDn, settings.bindPassword);
        if (signal.aborted) {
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

        if (searchReferences.length || searchEntries.length > 1) {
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
      } finally {
        await client.unbind().catch(() => {});
      }
    },
  };
}
