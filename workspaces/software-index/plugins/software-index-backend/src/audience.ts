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

import type { BackstageCredentials } from '@backstage/backend-plugin-api';
import {
  isUserEntity,
  stringifyEntityRef,
  type Entity,
} from '@backstage/catalog-model';
import { InputError, NotFoundError } from '@backstage/errors';
import type { CatalogService } from '@backstage/plugin-catalog-node';
import {
  parsePyxisEntity,
  PYXIS_ANNOTATIONS,
  PYXIS_NAMESPACE,
  PYXIS_RELATIONS,
  type PyxisProjection,
  type SourceTeam,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import {
  canonicalId,
  normalizeRoster,
  sourceRef,
  type Lookup,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-node';
import type { SourceKey } from '@red-hat-developer-hub/backstage-plugin-software-index-common';
import type {
  Eligibility,
  Preference,
  SavedRecipient,
  Subscription,
} from './notificationStore';

type TargetKind = 'repository' | 'listing' | 'team';
export interface SubscriptionTarget {
  ref: string;
  kind: TargetKind;
  source: SourceKey<TargetKind>;
}
export type MissingMemberObservation = {
  sourceInstance: string;
  userId: string;
  notFoundSince: string;
  observedAt: string;
};
export type MissingMemberNotice = MissingMemberObservation & {
  teamRef: string;
  teamId: string;
  teamName: string;
  weekStart: string;
};

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const origin = 'backstage.io/managed-by-origin-location';
const fields = [
  'kind',
  'metadata.name',
  'metadata.namespace',
  'metadata.title',
  'metadata.annotations',
  'spec.type',
  'spec.pyxis',
  'spec.ldap',
  'spec.profile.email',
];
type CatalogFilter = NonNullable<
  NonNullable<Parameters<CatalogService['streamEntities']>[0]>['filter']
>;

function owned(entity: Entity): PyxisProjection | undefined {
  const annotations = entity.metadata.annotations;
  if (
    annotations?.['backstage.io/orphan'] === 'true' ||
    entity.metadata.namespace !== PYXIS_NAMESPACE
  )
    return undefined;
  try {
    const p = parsePyxisEntity(entity);
    const { sourceInstance, kind, id } = p.source;
    if (
      stringifyEntityRef(entity) === sourceRef(p.source) &&
      annotations?.[PYXIS_ANNOTATIONS.providerId] ===
        `pyxis-provider:${sourceInstance}` &&
      annotations[PYXIS_ANNOTATIONS.sourceInstance] === sourceInstance &&
      annotations[origin] === `pyxis:${sourceInstance}` &&
      annotations['backstage.io/managed-by-location'] ===
        `pyxis:${sourceInstance}/${kind}/${encodeURIComponent(id)}` &&
      (!p.vendor || p.vendor.decision === 'admit')
    )
      return p;
  } catch {
    // An unrecognized or malformed projection cannot authorize a notification.
  }
  return undefined;
}

export async function getSubscriptionTarget(
  catalog: CatalogService,
  credentials: BackstageCredentials,
  targetRef: string,
): Promise<SubscriptionTarget> {
  const entity = await catalog.getEntityByRef(targetRef, { credentials });
  if (!entity) throw new NotFoundError('Subscription target was not found');
  const p = owned(entity);
  if (!p || p.source.kind === 'user')
    throw new InputError(
      'Expected a managed Pyxis repository, product listing or team',
    );
  return {
    ref: stringifyEntityRef(entity),
    kind: p.source.kind,
    source: { ...p.source, kind: p.source.kind },
  };
}

function owner(p: PyxisProjection): string | undefined {
  if (
    p.ownership !== 'resolved-id' ||
    !p.record ||
    !('team_id' in p.record) ||
    !p.record.team_id
  )
    return undefined;
  return sourceRef({
    sourceInstance: p.source.sourceInstance,
    kind: 'team',
    id: canonicalId(p.record.team_id),
  });
}

function address(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const mail = value.trim().toLowerCase();
  return mail.length <= 320 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)
    ? mail
    : undefined;
}

function negative(
  entity: Entity,
  sourceInstance: string,
  userId: string,
): MissingMemberObservation | undefined {
  const ldap = entity.spec?.ldap;
  if (
    !ldap ||
    typeof ldap !== 'object' ||
    Array.isArray(ldap) ||
    ldap.notFound !== true ||
    typeof ldap.observedAt !== 'string' ||
    typeof ldap.notFoundSince !== 'string'
  )
    return undefined;
  return {
    sourceInstance,
    userId,
    observedAt: ldap.observedAt,
    notFoundSince: ldap.notFoundSince,
  };
}

export function reminderWeek(
  observation: MissingMemberObservation,
  now: Date,
): string | undefined {
  const last = Date.parse(observation.observedAt);
  const since = Date.parse(observation.notFoundSince);
  if (
    !Number.isFinite(since) ||
    !Number.isFinite(last) ||
    since > last ||
    last > now.getTime() ||
    now.getTime() - last > DAY
  )
    return undefined;
  // Use a confirmed read in this interval. An outage cannot generate reminders.
  return new Date(
    since + Math.floor((last - since) / WEEK) * WEEK,
  ).toISOString();
}

function addReason(
  recipients: Map<string, Set<string>>,
  userRef: string,
  reason: string,
) {
  const reasons = recipients.get(userRef) ?? new Set();
  reasons.add(reason);
  recipients.set(userRef, reasons);
}

type Member = { ref: string; id: string };
type Team = {
  source: SourceKey;
  name: string;
  members: Member[];
  complete: boolean;
  rosterAt: string;
};
const memberReason = (teamRef: string, memberRef: string) =>
  `member|${teamRef}|${memberRef}`;
const followReason = (target: string) => `follow|${target}`;

/** One direct Pyxis read per team per dispatch run, including failures. */
export type RosterVerifier = (
  team: SourceKey,
) => Promise<ReadonlySet<string> | undefined>;

export function createRosterVerifier(
  readTeam: (
    instance: string,
    teamId: string,
  ) => Promise<Lookup<SourceTeam> | undefined>,
): RosterVerifier {
  const checked = new Map<string, ReturnType<RosterVerifier>>();
  async function read(team: SourceKey) {
    const result = await readTeam(team.sourceInstance, team.id);
    if (!result) return undefined;
    if (result.state === 'not-found') return new Set<string>();
    if (result.data._id !== team.id) return undefined;
    const roster = normalizeRoster(
      team.sourceInstance,
      result.data,
      new Date().toISOString(),
    );
    return roster.completeness === 'complete'
      ? new Set(roster.members.map(member => member.user.id))
      : undefined;
  }
  return team => {
    const ref = sourceRef({ ...team, kind: 'team' });
    let result = checked.get(ref);
    if (!result) {
      result = read(team).catch(() => undefined);
      checked.set(ref, result);
    }
    return result;
  };
}

export class NotificationAudience {
  private readonly owners = new Map<string, string>();
  private readonly repositories = new Set<string>();
  private readonly listings = new Map<string, Set<string>>();
  private readonly teams = new Map<string, Team>();
  private readonly sourceUsers = new Map<
    string,
    { email?: string; missing?: MissingMemberObservation; notFound: boolean }
  >();
  private readonly hostByEmail = new Map<string, string | null>();
  private readonly hostUsers = new Set<string>();
  private readonly orphanedHosts = new Set<string>();

  constructor(private readonly trustedUserOrigins?: readonly string[]) {}

  private add(entity: Entity) {
    const ref = stringifyEntityRef(entity);
    if (entity.metadata.namespace !== PYXIS_NAMESPACE) {
      if (!isUserEntity(entity)) return;
      if (entity.metadata.annotations?.['backstage.io/orphan'] === 'true') {
        this.orphanedHosts.add(ref);
        return;
      }
      const email = address(entity.spec.profile?.email);
      if (!email) return;
      this.hostUsers.add(ref);
      if (
        this.trustedUserOrigins &&
        !this.trustedUserOrigins.includes(
          entity.metadata.annotations?.[origin] ?? '',
        )
      )
        return;
      const previous = this.hostByEmail.get(email);
      this.hostByEmail.set(
        email,
        previous === undefined || previous === ref ? ref : null,
      );
      return;
    }
    const p = owned(entity);
    if (!p) return;
    const team = owner(p);
    if (team) this.owners.set(ref, team);
    switch (p.source.kind) {
      case 'repository':
        this.repositories.add(ref);
        break;
      case 'listing':
        for (const a of p.associations?.associations ?? []) {
          if (a.status !== 'projected' || a.entityRef !== sourceRef(a.target))
            continue;
          const refs = this.listings.get(a.entityRef) ?? new Set();
          refs.add(ref);
          this.listings.set(a.entityRef, refs);
        }
        break;
      case 'team':
        this.teams.set(ref, {
          source: p.source,
          name: entity.metadata.title ?? p.source.id,
          members: (p.roster?.members ?? []).map(m => ({
            ref: sourceRef(m.user),
            id: m.user.id,
          })),
          complete: p.roster?.completeness === 'complete',
          rosterAt: p.roster!.observedAt,
        });
        break;
      case 'user': {
        const ldap = entity.spec?.ldap;
        const attrs =
          ldap && typeof ldap === 'object' && !Array.isArray(ldap) ? ldap : {};
        this.sourceUsers.set(ref, {
          email: attrs.notFound === true ? undefined : address(attrs.email),
          notFound: attrs.notFound === true,
          missing: negative(entity, p.source.sourceInstance, p.source.id),
        });
        break;
      }
      default:
        break;
    }
  }

  private async query(
    catalog: CatalogService,
    credentials: BackstageCredentials,
    filter: CatalogFilter,
  ) {
    for await (const page of catalog.streamEntities(
      { filter, fields, pageSize: 200 },
      { credentials },
    )) {
      page.forEach(entity => this.add(entity));
    }
  }

  private async byRefs(
    catalog: CatalogService,
    credentials: BackstageCredentials,
    refs: string[],
  ) {
    for (let i = 0; i < refs.length; i += 100) {
      const result = await catalog.getEntitiesByRefs(
        { entityRefs: refs.slice(i, i + 100), fields },
        { credentials },
      );
      for (const entity of result.items) if (entity) this.add(entity);
    }
  }

  private async resolveMembers(
    catalog: CatalogService,
    credentials: BackstageCredentials,
  ) {
    const refs = new Set<string>();
    this.teams.forEach(team =>
      team.members.forEach(member => refs.add(member.ref)),
    );
    await this.byRefs(catalog, credentials, [...refs]);
    const emails = [
      ...new Set(
        [...this.sourceUsers.values()].flatMap(u => (u.email ? [u.email] : [])),
      ),
    ];
    for (let i = 0; i < emails.length; i += 40) {
      await this.query(catalog, credentials, {
        kind: 'User',
        'spec.profile.email': emails.slice(i, i + 40),
      });
    }
  }

  static async load(
    catalog: CatalogService,
    credentials: BackstageCredentials,
    trustedUserOrigins?: readonly string[],
  ) {
    const result = new NotificationAudience(trustedUserOrigins);
    await result.query(catalog, credentials, [
      { 'metadata.namespace': PYXIS_NAMESPACE },
      { kind: 'User' },
    ]);
    return result;
  }

  static async forTarget(
    catalog: CatalogService,
    credentials: BackstageCredentials,
    targetRef: string,
    trustedUserOrigins?: readonly string[],
  ) {
    const result = new NotificationAudience(trustedUserOrigins);
    await result.byRefs(catalog, credentials, [targetRef]);
    if (result.repositories.has(targetRef)) {
      await result.query(catalog, credentials, {
        'metadata.namespace': PYXIS_NAMESPACE,
        [`relations.${PYXIS_RELATIONS.hasRepository}`]: targetRef,
      });
      const team = result.owners.get(targetRef);
      if (team) {
        await result.byRefs(catalog, credentials, [team]);
        await result.resolveMembers(catalog, credentials);
      }
    }
    return result;
  }

  static async forMember(
    catalog: CatalogService,
    credentials: BackstageCredentials,
    sourceInstance: string,
    userId: string,
    trustedUserOrigins?: readonly string[],
  ) {
    const result = new NotificationAudience(trustedUserOrigins);
    const ref = sourceRef({ sourceInstance, kind: 'user', id: userId });
    await result.query(catalog, credentials, {
      kind: 'Group',
      'metadata.namespace': PYXIS_NAMESPACE,
      'spec.members': ref,
    });
    await result.resolveMembers(catalog, credentials);
    return result;
  }

  preferenceTargets(repositoryRef: string): string[] {
    const targets = new Set([
      repositoryRef,
      ...(this.listings.get(repositoryRef) ?? []),
    ]);
    for (const ref of [...targets]) {
      const team = this.owners.get(ref);
      if (team) targets.add(team);
    }
    return [...targets];
  }

  resolveMember(ref: string): string | undefined {
    const email = this.sourceUsers.get(ref)?.email;
    return email ? this.hostByEmail.get(email) ?? undefined : undefined;
  }

  private collectMembers(
    teamRef: string,
    recipients: Map<string, Set<string>>,
    excluded: ReadonlySet<string>,
    skipMemberId?: string,
  ): SavedRecipient[] {
    const team = this.teams.get(teamRef);
    if (!team) return [];
    const unresolved: SavedRecipient[] = [];
    for (const { ref, id } of team.members) {
      if (id === skipMemberId) continue;
      const hostRef = this.resolveMember(ref);
      const reasons = [
        memberReason(teamRef, ref),
        `roster|${team.rosterAt}|${team.complete ? 'complete' : 'partial'}`,
      ];
      if (!hostRef) {
        // A later identity match must still respect mutes in force at detection.
        reasons.push(...[...excluded].map(host => `excluded|${host}`));
        unresolved.push({ sourceMemberRef: ref, reasons });
      } else if (!excluded.has(hostRef)) {
        for (const reason of reasons) addReason(recipients, hostRef, reason);
      }
    }
    return unresolved;
  }

  gradeRecipients(
    repositoryRef: string,
    preferences: readonly Subscription[],
  ): SavedRecipient[] {
    if (!this.repositories.has(repositoryRef)) return [];
    const targets = new Set(this.preferenceTargets(repositoryRef));
    const recipients = new Map<string, Set<string>>();
    const mutes = new Map<string, Set<string>>();
    for (const { targetKey, userRef, preference } of preferences) {
      if (!targets.has(targetKey)) continue;
      if (preference === 'mute') addReason(mutes, userRef, targetKey);
      else addReason(recipients, userRef, followReason(targetKey));
    }
    const ownerRef = this.owners.get(repositoryRef);
    const excluded = new Set(
      [...mutes]
        .filter(
          ([, targetsMuted]) =>
            targetsMuted.has(repositoryRef) ||
            (ownerRef && targetsMuted.has(ownerRef)),
        )
        .map(([user]) => user),
    );
    const unresolved = ownerRef
      ? this.collectMembers(ownerRef, recipients, excluded)
      : [];
    const known = [...recipients]
      .filter(([user]) => !mutes.get(user)?.has(repositoryRef))
      .map(([userRef, reasons]) => ({ userRef, reasons: [...reasons] }));
    return [...known, ...unresolved];
  }

  subscriptionStatus(
    target: SubscriptionTarget,
    userRef: string,
    preferences: readonly Subscription[],
  ): { preference: Preference; enabled: boolean } {
    const personal = preferences.filter(p => p.userRef === userRef);
    const preference =
      personal.find(p => p.targetKey === target.ref)?.preference ?? 'default';
    const enabled =
      target.kind === 'repository'
        ? this.gradeRecipients(target.ref, personal).some(
            u => 'userRef' in u && u.userRef === userRef,
          )
        : preference === 'follow';
    return { preference, enabled };
  }

  private memberEligibility(
    teamRef: string,
    userRef: string,
    reasons: readonly string[],
    verify?: RosterVerifier,
    requiredMemberId?: string,
  ): Eligibility | Promise<Eligibility> {
    const team = this.teams.get(teamRef);
    if (reasons.includes(`excluded|${userRef}`)) return 'suppress';
    if (!team) return 'hold';
    let unresolved = !team.complete;
    const matched: string[] = [];
    for (const m of team.members) {
      if (!reasons.includes(memberReason(teamRef, m.ref))) continue;
      const host = this.resolveMember(m.ref);
      if (host === userRef) matched.push(m.id);
      if (!host && !this.sourceUsers.get(m.ref)?.notFound) unresolved = true;
    }
    if (!matched.length) return unresolved ? 'hold' : 'suppress';
    if (!verify) return 'include';
    return verify(team.source).then(members => {
      if (!members) return 'hold';
      if (requiredMemberId && !members.has(requiredMemberId)) return 'suppress';
      return matched.some(id => members.has(id)) ? 'include' : 'suppress';
    });
  }

  gradeEligibility(
    repositoryRef: string,
    preferences: readonly Subscription[],
    userRef: string,
    reasons: readonly string[],
    verify?: RosterVerifier,
  ): Eligibility | Promise<Eligibility> {
    if (!this.repositories.has(repositoryRef)) return 'suppress';
    const personal = preferences.filter(p => p.userRef === userRef);
    if (
      personal.some(
        p => p.targetKey === repositoryRef && p.preference === 'mute',
      )
    )
      return 'suppress';
    if (this.orphanedHosts.has(userRef)) return 'suppress';
    if (!this.hostUsers.has(userRef)) return 'hold';
    const targets = new Set(this.preferenceTargets(repositoryRef));
    if (
      personal.some(
        p =>
          p.preference === 'follow' &&
          targets.has(p.targetKey) &&
          reasons.includes(followReason(p.targetKey)),
      )
    )
      return 'include';
    const team = this.owners.get(repositoryRef);
    if (
      !team ||
      !reasons.some(r => r.startsWith(`member|${team}|`)) ||
      personal.some(p => p.targetKey === team && p.preference === 'mute')
    )
      return 'suppress';
    return this.memberEligibility(team, userRef, reasons, verify);
  }

  missingMembers(
    now: Date,
    observation?: MissingMemberObservation,
  ): MissingMemberNotice[] {
    const result: MissingMemberNotice[] = [];
    const overrideRef =
      observation &&
      sourceRef({
        sourceInstance: observation.sourceInstance,
        kind: 'user',
        id: observation.userId,
      });
    for (const [teamRef, team] of this.teams) {
      for (const { ref } of team.members) {
        if (overrideRef && overrideRef !== ref) continue;
        const missing = observation ?? this.sourceUsers.get(ref)?.missing;
        const weekStart = missing && reminderWeek(missing, now);
        if (missing && weekStart)
          result.push({
            ...missing,
            teamRef,
            teamId: team.source.id,
            teamName: team.name,
            weekStart,
          });
      }
    }
    return result;
  }

  missingMemberRecipients(notice: MissingMemberNotice): SavedRecipient[] {
    const recipients = new Map<string, Set<string>>();
    const unresolved = this.collectMembers(
      notice.teamRef,
      recipients,
      new Set(),
      notice.userId,
    );
    return [
      ...[...recipients].map(([userRef, reasons]) => ({
        userRef,
        reasons: [...reasons],
      })),
      ...unresolved,
    ];
  }

  missingMemberEligibility(
    notice: MissingMemberNotice,
    userRef: string,
    reasons: readonly string[],
    now: Date,
    historical = false,
    verify?: RosterVerifier,
  ): Eligibility | Promise<Eligibility> {
    if (this.orphanedHosts.has(userRef)) return 'suppress';
    const team = this.teams.get(notice.teamRef);
    if (!team || team.source.sourceInstance !== notice.sourceInstance)
      return 'suppress';
    if (historical) {
      return this.hostUsers.has(userRef)
        ? this.memberEligibility(notice.teamRef, userRef, reasons, verify)
        : 'hold';
    }
    const member = team.members.find(m => m.id === notice.userId);
    if (!member) return team.complete ? 'suppress' : 'hold';
    const user = this.sourceUsers.get(member.ref);
    if (!user) return 'hold';
    if (!user.notFound) return 'suppress';
    const week = user.missing && reminderWeek(user.missing, now);
    if (!week || !this.hostUsers.has(userRef)) return 'hold';
    if (week !== notice.weekStart) return 'suppress';
    return this.memberEligibility(
      notice.teamRef,
      userRef,
      reasons,
      verify,
      notice.userId,
    );
  }
}
