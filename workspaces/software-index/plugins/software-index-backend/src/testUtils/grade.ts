/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import type {
  ChiCounts,
  ChiGrade,
  ChiImageObservation,
  ChiPeriod,
  RepositoryChiSnapshot,
} from '@red-hat-developer-hub/backstage-plugin-pyxis-common';

export const date = (hour: number) =>
  new Date(Date.UTC(2026, 9, 13, 12 + hour)).toISOString();
export const period = (
  grade: ChiGrade,
  start: number,
  end: number | null = null,
): ChiPeriod => ({
  grade,
  startAt: date(start),
  endAt: end === null ? null : date(end),
  createdAt: null,
});
export const drop = (at: number) => ({
  from: 'B' as const,
  to: 'C' as const,
  at: date(at),
});
const counts: ChiCounts = {
  total: 0,
  byGrade: { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, unknown: 0 },
  aWithScheduledDrop: 0,
  byAttention: { ok: 0, warning: 0, problem: 0, unknown: 0 },
};
export const image = (
  currentGrade: ChiGrade | null = 'B',
  changes: Partial<ChiImageObservation> = {},
): ChiImageObservation => ({
  imageId: 'x',
  architecture: 'amd64',
  currentGrade,
  selectedIn: ['9.4', '9.4-extended'],
  activeTags: [],
  pushDates: {},
  publishedAt: null,
  manifestDigest: null,
  manifestListDigest: null,
  gradeOrigin: 'normalized-source-periods',
  gradeQuality: currentGrade ? 'known' : 'unknown',
  periodEvidence: currentGrade ? 'valid' : 'absent',
  attention: 'unknown',
  periods: currentGrade ? [period(currentGrade, -10)] : [],
  futureDrops: [],
  ...changes,
});
export function read(
  hour: number,
  images: ChiImageObservation[],
  overrides: Partial<RepositoryChiSnapshot> = {},
): RepositoryChiSnapshot {
  const tags = overrides.streamPolicy?.tags ?? ['9.4', '9.4-extended'];
  return {
    schemaVersion: '2',
    normalizationVersion: 'pyxis-chi-v2',
    population: 'latest-published-per-stream-architecture',
    source: { sourceInstance: 'internal', kind: 'repository', id: 'r' },
    locator: {
      registry: 'registry.redhat.io',
      repository: 'example/component',
    },
    streamPolicy: {
      tags,
      origin: 'configured',
      includesMultipleContentStreams: true,
    },
    startedAt: date(hour),
    selectionAt: date(hour),
    observedAt: date(hour),
    contextCheckedAt: date(hour),
    sourceUpdatedAt: null,
    sourceCalculationFreshness: 'unknown',
    hiddenUntil: null,
    published: true,
    coverage: {
      fetch: 'complete',
      atomic: false,
      allRepositoryImages: false,
      selection: 'complete',
      architectureExpectations: 'verified',
      grades: 'complete',
      candidatePages: 1,
      candidateRecords: images.length,
    },
    contentHash: 'unchanged',
    issues: [],
    counts,
    images,
    streams: tags.map(tag => {
      const winners = images.filter(i => i.selectedIn.includes(tag));
      const architectures = winners.map(i => i.architecture);
      return {
        tag,
        architectures: {
          basis: 'configured',
          observed: architectures,
          expected: architectures,
          missing: [],
        },
        issues: winners.length ? [] : ['no-published-candidate'],
        counts,
        worstKnownGrade: null,
        earliestDrop: null,
        slots: winners.map(i => ({
          architecture: i.architecture,
          imageId: i.imageId,
          state: 'selected',
          reason: null,
          pushDate: date(-1),
        })),
      };
    }),
    ...overrides,
  };
}
