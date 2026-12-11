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
  ChiGrade,
  ChiImageObservation,
  ChiPeriod,
  RepositoryChiSnapshot,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-common';

interface Occurrence {
  architecture: string;
  streams: string[];
  valid: boolean;
  lastKnown: { grade: ChiGrade; observedAt: string; episode: number } | null;
  schedules: string[];
}

export interface GradeCheckpoint {
  observedAt: string;
  suspended: boolean;
  generation: number;
  episode: number;
  // Includes unresolved tags present at enrollment. A later, newly configured
  // tag can report its first usable forecast even if its first read was partial.
  enrollmentStreams: readonly string[] | null;
  initializedSlots: string[];
  surveyedStreams: string[];
  verifiedSelection: Record<string, string>;
  occurrences: Record<string, Occurrence>;
  // Retain withdrawn and quiet-baseline boundaries until they can no longer recur.
  seenSchedules: Record<string, string>;
}

export type GradeEvent = {
  key: string;
  kind: 'scheduled-drop-observed' | 'confirmed-drop';
  generation: number;
  sourceInstance: string;
  repositoryId: string;
  imageId: string;
  architecture: string;
  streams: string[];
  from: ChiGrade;
  to: ChiGrade;
  observedAt: string;
  previousObservedAt: string | null;
  effectiveAt: string | null;
  streamImpact: {
    tag: string;
    before: ChiGrade | null;
    after: ChiGrade | null;
  }[];
};

export function suspendGradeCheckpoint(
  previous: GradeCheckpoint | undefined,
  observedAt: string,
): GradeCheckpoint {
  if (previous && previous.observedAt > observedAt) return previous;
  return {
    observedAt,
    generation: (previous?.generation ?? 0) + (previous?.suspended ? 0 : 1),
    episode: previous?.episode ?? 0,
    suspended: true,
    enrollmentStreams: null,
    initializedSlots: [],
    surveyedStreams: [],
    verifiedSelection: {},
    occurrences: {},
    seenSchedules: {},
  };
}

const tuple = (...parts: (string | number)[]) => JSON.stringify(parts);

function usable(image: ChiImageObservation) {
  return (
    image.periodEvidence === 'valid' &&
    image.gradeQuality === 'known' &&
    image.currentGrade !== null
  );
}

// Normalized periods are ordered, and different grades never overlap. Coalesce
// same-grade spans when checking for exactly one change with no intervening gap.
function effectiveBoundary(
  periods: readonly ChiPeriod[],
  from: ChiGrade,
  to: ChiGrade,
  previousAt: string,
  observedAt: string,
): string | null {
  const spans: { startAt: string; endAt: string | null; grade: ChiGrade }[] =
    [];
  for (const period of periods) {
    if (
      period.startAt > observedAt ||
      (period.endAt && period.endAt <= previousAt)
    )
      continue;
    const last = spans.at(-1);
    if (
      last?.grade === period.grade &&
      (!last.endAt || period.startAt <= last.endAt)
    ) {
      if (last.endAt && (!period.endAt || last.endAt < period.endAt))
        last.endAt = period.endAt;
    } else {
      spans.push({
        grade: period.grade,
        startAt: period.startAt,
        endAt: period.endAt,
      });
    }
  }
  const [before, after] = spans;
  return spans.length === 2 &&
    before.grade === from &&
    before.startAt <= previousAt &&
    after.grade === to &&
    before.endAt === after.startAt &&
    (!after.endAt || observedAt < after.endAt)
    ? after.startAt
    : null;
}

/** Apply one freshly acquired, validated observation for this repository. */
export function compareGradeObservation(
  previous: GradeCheckpoint | undefined,
  snapshot: RepositoryChiSnapshot,
): { checkpoint: GradeCheckpoint; events: GradeEvent[] } {
  const { observedAt, source } = snapshot;
  if (previous && previous.observedAt > observedAt)
    return { checkpoint: previous, events: [] };
  if (
    snapshot.published !== true ||
    snapshot.coverage.grades === 'hidden' ||
    (snapshot.hiddenUntil && snapshot.hiddenUntil > observedAt)
  ) {
    return {
      checkpoint: suspendGradeCheckpoint(previous, observedAt),
      events: [],
    };
  }
  if (
    previous &&
    (previous.observedAt === observedAt ||
      previous.observedAt > snapshot.startedAt)
  ) {
    return { checkpoint: previous, events: [] };
  }
  const checkpoint: GradeCheckpoint = {
    observedAt,
    generation: previous?.generation ?? 0,
    episode: previous?.episode ?? 0,
    suspended: false,
    enrollmentStreams: previous?.enrollmentStreams ?? null,
    initializedSlots: [],
    surveyedStreams: [],
    verifiedSelection: {},
    occurrences: {},
    seenSchedules: Object.fromEntries(
      Object.entries(previous?.seenSchedules ?? {}).filter(
        ([, at]) => at > observedAt,
      ),
    ),
  };
  const events: GradeEvent[] = [];
  const initialized = new Set(previous?.initializedSlots);
  const surveyed = new Set(previous?.surveyedStreams);
  const enrollmentStreams =
    checkpoint.enrollmentStreams && new Set(checkpoint.enrollmentStreams);
  const selection = inspectSelection(snapshot);
  for (const image of snapshot.images) {
    const { imageId, architecture } = image;
    const id = tuple(imageId, architecture);
    const streams = selection.winners.get(id);
    if (!streams?.length) continue;
    const old = previous?.occurrences[id];
    const continuous = old && streams.some(tag => old.streams.includes(tag));
    const occurrence: Occurrence = {
      architecture,
      streams,
      valid: usable(image),
      lastKnown: continuous ? old.lastKnown : null,
      schedules: continuous ? old.schedules : [],
    };
    checkpoint.occurrences[id] = occurrence;
    if (!occurrence.valid || !image.currentGrade) continue;
    const common = {
      sourceInstance: source.sourceInstance,
      repositoryId: source.id,
      imageId,
      architecture,
      streams,
      observedAt,
      generation: checkpoint.generation,
      streamImpact: [],
    };
    const slots = streams.map(tag => tuple(tag, architecture));
    const initializedWinner =
      streams.some(
        tag =>
          surveyed.has(tag) ||
          (enrollmentStreams && !enrollmentStreams.has(tag)),
      ) || slots.some(slot => initialized.has(slot));
    const active = new Set<string>();
    for (const drop of image.futureDrops) {
      if (drop.at <= observedAt || drop.to <= drop.from) continue;
      const key = tuple(
        'scheduled-drop-observed',
        source.sourceInstance,
        source.id,
        imageId,
        architecture,
        drop.at,
        drop.from,
        drop.to,
      );
      if (initializedWinner && !checkpoint.seenSchedules[key]) {
        active.add(key);
        events.push({
          ...common,
          key,
          kind: 'scheduled-drop-observed',
          from: drop.from,
          to: drop.to,
          effectiveAt: drop.at,
          previousObservedAt: null,
        });
      } else if (occurrence.schedules.includes(key)) {
        active.add(key);
      }
      checkpoint.seenSchedules[key] = drop.at;
    }
    occurrence.schedules = [...active];
    const prior = occurrence.lastKnown;
    if (prior && image.currentGrade > prior.grade) {
      const effectiveAt = effectiveBoundary(
        image.periods,
        prior.grade,
        image.currentGrade,
        prior.observedAt,
        observedAt,
      );
      // A read that began before a known boundary cannot confirm the new selection.
      // Preserve the old grade so a read starting after the boundary can confirm it.
      if (effectiveAt && effectiveAt > snapshot.startedAt) continue;
      events.push({
        ...common,
        kind: 'confirmed-drop',
        key: tuple(
          'confirmed-drop',
          source.sourceInstance,
          source.id,
          imageId,
          architecture,
          prior.episode,
          prior.grade,
          image.currentGrade,
        ),
        from: prior.grade,
        to: image.currentGrade,
        effectiveAt,
        previousObservedAt: prior.observedAt,
      });
    }
    const episode =
      prior?.grade === image.currentGrade
        ? prior.episode
        : ++checkpoint.episode;
    occurrence.lastKnown = { grade: image.currentGrade, observedAt, episode };
  }
  // Uncertain selection breaks grade continuity. Hold a pending forecast until
  // trustworthy evidence either validates its schedule or retires it.
  for (const [id, old] of Object.entries(previous?.occurrences ?? {})) {
    if (checkpoint.occurrences[id] || !old.schedules.length) continue;
    if (
      old.streams.some(
        tag =>
          selection.uncertainStreams.has(tag) ||
          selection.uncertainSlots.has(tuple(tag, old.architecture)),
      )
    ) {
      checkpoint.occurrences[id] = { ...old, valid: false, lastKnown: null };
    }
  }
  checkpoint.surveyedStreams = [
    ...new Set([...surveyed, ...selection.surveyedStreams]),
  ];
  checkpoint.initializedSlots = [
    ...new Set([...initialized, ...selection.initializedSlots]),
  ];
  if (
    !enrollmentStreams &&
    snapshot.streamPolicy.origin !== 'unconfigured' &&
    (checkpoint.initializedSlots.length || checkpoint.surveyedStreams.length)
  ) {
    checkpoint.enrollmentStreams = snapshot.streamPolicy.tags;
  }
  checkpoint.verifiedSelection = selection.verified;
  addStreamImpact(
    events,
    snapshot.streams,
    selection.images,
    previous,
    checkpoint,
  );
  return { checkpoint, events };
}

function inspectSelection(snapshot: RepositoryChiSnapshot) {
  const images = new Map(
    snapshot.images.map(image => [
      tuple(image.imageId, image.architecture),
      image,
    ]),
  );
  const winners = new Map<string, string[]>();
  const initializedSlots = new Set<string>();
  const surveyedStreams = new Set<string>();
  const uncertainSlots = new Set<string>();
  const uncertainStreams = new Set<string>();
  const verified: Record<string, string> = {};
  for (const stream of snapshot.streams) {
    let surveyed = stream.issues.every(
      issue => issue === 'no-published-candidate',
    );
    if (stream.issues.includes('invalid-architecture'))
      uncertainStreams.add(stream.tag);
    for (const slot of stream.slots) {
      const slotId = tuple(stream.tag, slot.architecture);
      const id = slot.imageId && tuple(slot.imageId, slot.architecture);
      const image = id && images.get(id);
      if (
        slot.state !== 'selected' ||
        !id ||
        !image ||
        !image.selectedIn.includes(stream.tag)
      ) {
        uncertainSlots.add(slotId);
        surveyed = false;
        continue;
      }
      const streams = winners.get(id) ?? [];
      streams.push(stream.tag);
      winners.set(id, streams);
      if (usable(image)) initializedSlots.add(slotId);
      else surveyed = false;
    }
    // A conclusive empty selection lets the first later winner announce its schedule.
    if (surveyed) {
      surveyedStreams.add(stream.tag);
      if (stream.architectures.basis === 'configured' && stream.slots.length) {
        verified[tuple(stream.tag)] = JSON.stringify(
          stream.slots.map(slot => [slot.architecture, slot.imageId]),
        );
      }
    }
  }
  return {
    images,
    winners,
    initializedSlots,
    surveyedStreams,
    uncertainSlots,
    uncertainStreams,
    verified,
  };
}

function addStreamImpact(
  events: GradeEvent[],
  streams: RepositoryChiSnapshot['streams'],
  images: ReadonlyMap<string, ChiImageObservation>,
  previous: GradeCheckpoint | undefined,
  checkpoint: GradeCheckpoint,
) {
  if (!events.length) return;
  const streamsByTag = new Map(streams.map(stream => [stream.tag, stream]));
  for (const event of events) {
    event.streamImpact = event.streams.map(tag => {
      const unknown = { tag, before: null, after: null };
      const selection = checkpoint.verifiedSelection[tuple(tag)];
      if (!selection) return unknown;
      const stream = streamsByTag.get(tag)!;
      const before: ChiGrade[] = [];
      const after: ChiGrade[] = [];
      for (const slot of stream.slots) {
        const id = tuple(slot.imageId!, slot.architecture);
        const image = images.get(id)!;
        if (event.kind === 'scheduled-drop-observed') {
          const at = event.effectiveAt!;
          const from = image.periods.find(
            p => p.startAt < at && (!p.endAt || p.endAt >= at),
          );
          const to = image.periods.find(
            p => p.startAt <= at && (!p.endAt || p.endAt > at),
          );
          if (!from || !to) return unknown;
          before.push(from.grade);
          after.push(to.grade);
        } else {
          const last = previous?.occurrences[id]?.lastKnown;
          if (
            !last ||
            last.observedAt !== event.previousObservedAt ||
            previous?.verifiedSelection[tuple(tag)] !== selection
          )
            return unknown;
          before.push(last.grade);
          after.push(image.currentGrade!);
        }
      }
      return {
        tag,
        before: before.sort().at(-1)!,
        after: after.sort().at(-1)!,
      };
    });
  }
}

export function gradeEventRelevance(
  event: GradeEvent,
  checkpoint: GradeCheckpoint | undefined,
  now: number,
  historical = false,
): 'include' | 'hold' | 'suppress' {
  if (!checkpoint) return 'hold';
  if (checkpoint.suspended || event.generation !== checkpoint.generation)
    return 'suppress';
  if (historical || event.kind === 'confirmed-drop') return 'include';
  if (!event.effectiveAt || Date.parse(event.effectiveAt) <= now)
    return 'suppress';
  const occurrence =
    checkpoint.occurrences[tuple(event.imageId, event.architecture)];
  if (!occurrence?.schedules.includes(event.key)) return 'suppress';
  return occurrence.valid ? 'include' : 'hold';
}
