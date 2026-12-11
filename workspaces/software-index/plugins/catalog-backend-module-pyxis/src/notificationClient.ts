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

import type {
  AuthService,
  DiscoveryService,
} from '@backstage/backend-plugin-api';
import type {
  PyxisChiReadPort,
  RepositoryChiReadResult,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-node';

/** Delegate each fresh CHI read so display and notifications use the same observation. */
export class NotificationClient implements PyxisChiReadPort {
  constructor(
    private readonly auth: AuthService,
    private readonly discovery: DiscoveryService,
    private readonly shutdown: AbortSignal,
  ) {}

  private async post(path: string, body: object, signal?: AbortSignal) {
    const base = await this.discovery.getBaseUrl('software-index');
    const { token } = await this.auth.getPluginRequestToken({
      onBehalfOf: await this.auth.getOwnServiceCredentials(),
      targetPluginId: 'software-index',
    });
    const response = await fetch(`${base}/internal/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: signal ?? this.shutdown,
    });
    if (!response.ok)
      throw new Error(
        `Software Index ${path} failed (HTTP ${response.status})`,
      );
    return response;
  }

  async readRepository(
    ...[source, options]: Parameters<PyxisChiReadPort['readRepository']>
  ): Promise<RepositoryChiReadResult> {
    const started = Date.now();
    const signal = AbortSignal.any([
      options.signal ?? this.shutdown,
      AbortSignal.timeout(
        Math.max(1, (options.deadline ?? started + 60_000) - started) + 5_000,
      ),
    ]);
    try {
      const response = await this.post('grades', source, signal);
      return await response.json();
    } catch {
      // Let the processor retain its last successful snapshot and use the ordinary retry interval.
      const failure = signal.aborted ? 'timeout' : 'transport';
      return {
        state: 'unavailable',
        attemptedAt: new Date(started).toISOString(),
        code: this.shutdown.aborted ? 'cancelled' : failure,
      };
    }
  }

  async missingMember(observation: object) {
    await this.post(
      'missing-member',
      observation,
      AbortSignal.any([this.shutdown, AbortSignal.timeout(30_000)]),
    );
  }
}
