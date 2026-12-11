/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import type { RepositoryChiSnapshot } from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import { date, drop, image, period, read } from './testUtils/grade';
import {
  compareGradeObservation,
  gradeEventRelevance,
  suspendGradeCheckpoint,
  type GradeCheckpoint,
} from './gradeDetector';

function monitor() {
  let state: GradeCheckpoint | undefined;
  return (snapshot: RepositoryChiSnapshot) => {
    const result = compareGradeObservation(state, snapshot);
    // Exercise the SQL checkpoint's JSON roundtrip at every observation.
    state = JSON.parse(JSON.stringify(result.checkpoint));
    return result;
  };
}

describe('grade observation events', () => {
  it('baselines quietly and deduplicates schedules, reschedules, aliases and reinstated boundaries', () => {
    const sample = monitor();
    const withDrops = (at: number[]) =>
      image('B', { futureDrops: at.map(drop) });
    expect(sample(read(0, [withDrops([20])])).events).toEqual([]);
    const initial = sample(read(1, [withDrops([21, 21])]));
    expect(initial.events).toHaveLength(1);
    const [forecast] = initial.events;
    expect(forecast).toMatchObject({
      kind: 'scheduled-drop-observed',
      from: 'B',
      to: 'C',
      effectiveAt: date(21),
      streams: ['9.4', '9.4-extended'],
    });
    expect(
      gradeEventRelevance(forecast, initial.checkpoint, Date.parse(date(2))),
    ).toBe('include');
    expect(
      gradeEventRelevance(forecast, initial.checkpoint, Date.parse(date(21))),
    ).toBe('suppress');
    const revised = sample(read(2, [withDrops([22])]));
    expect(revised.events.map(e => e.effectiveAt)).toEqual([date(22)]);
    expect(
      gradeEventRelevance(forecast, revised.checkpoint, Date.parse(date(2))),
    ).toBe('suppress');
    expect(sample(read(3, [withDrops([])])).events).toEqual([]);
    const reinstated = sample(read(4, [withDrops([20, 21])]));
    expect(reinstated.events).toEqual([]);
    expect(
      gradeEventRelevance(forecast, reinstated.checkpoint, Date.parse(date(4))),
    ).toBe('suppress');
    expect(
      gradeEventRelevance(
        forecast,
        reinstated.checkpoint,
        Date.parse(date(30)),
        true,
      ),
    ).toBe('include');
    expect(sample(read(4, [withDrops([23])])).events).toEqual([]);
    expect(sample(read(3, [withDrops([23])])).events).toEqual([]);
  });

  it('uses evidence across a boundary even when the hash stays constant, with verified stream impact', () => {
    const sample = monitor();
    const other = image('D', { imageId: 'y', architecture: 's390x' });
    const periods = [period('B', -10, 1), period('B', 0, 2), period('C', 2)];
    sample(read(0, [image(), other]));
    const first = sample(
      read(1, [image('B', { futureDrops: [drop(2)], periods }), other]),
    );
    const expectedImpact = ['9.4', '9.4-extended'].map(tag => ({
      tag,
      before: 'D',
      after: 'D',
    }));
    expect(first.events[0].streamImpact).toEqual(expectedImpact);
    const confirmed = sample(read(2, [image('C', { periods }), other]));
    expect(confirmed.events).toHaveLength(1);
    expect(confirmed.events[0]).toMatchObject({
      kind: 'confirmed-drop',
      effectiveAt: date(2),
      previousObservedAt: date(1),
      streamImpact: expectedImpact,
    });
    expect(sample(read(3, [image('C'), other])).events).toEqual([]);
    sample(read(4, [image('B'), other]));
    const repeated = sample(read(5, [image('C'), other]));
    expect(repeated.events[0].key).not.toBe(confirmed.events[0].key);
  });

  it.each([
    [period('B', -3, 1), period('C', 2)],
    [period('B', -3, 1), period('C', 1, 2), period('B', 2, 3), period('C', 3)],
    [period('B', -3, 1), period('D', 1, 2), period('C', 2)],
    [period('C', -2)],
  ])(
    'omits the effective time when the periods cannot prove one contiguous change',
    (...periods) => {
      const sample = monitor();
      sample(read(0, [image()]));
      const result = sample(read(4, [image('C', { periods })]));
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({
        kind: 'confirmed-drop',
        from: 'B',
        to: 'C',
        previousObservedAt: date(0),
        observedAt: date(4),
        effectiveAt: null,
      });
    },
  );

  it('waits until a read starts on the new side of a scheduled boundary', () => {
    const sample = monitor();
    const periods = [period('B', -5, 2), period('C', 2)];
    sample(read(0, [image('B', { periods, futureDrops: [drop(2)] })]));
    expect(
      sample(read(3, [image('C', { periods })], { startedAt: date(1) })).events,
    ).toEqual([]);
    expect(sample(read(4, [image('C', { periods })])).events[0]).toMatchObject({
      effectiveAt: date(2),
    });
  });

  it('retains the last known grade across unusable grades on the same selected occurrence', () => {
    const sample = monitor();
    sample(read(0, [image(null, { futureDrops: [drop(8)] })]));
    expect(
      sample(read(1, [image('B', { futureDrops: [drop(8)] })])).events,
    ).toEqual([]);
    const moved = sample(read(2, [image('B', { futureDrops: [drop(9)] })]));
    expect(moved.events).toHaveLength(1);
    const unknown = sample(read(3, [image(null, { futureDrops: [drop(10)] })]));
    expect(unknown.events).toEqual([]);
    expect(
      gradeEventRelevance(
        moved.events[0],
        unknown.checkpoint,
        Date.parse(date(3)),
      ),
    ).toBe('hold');
    const restored = sample(read(4, [image('D')]));
    expect(restored.events[0]).toMatchObject({
      from: 'B',
      to: 'D',
      effectiveAt: null,
      previousObservedAt: date(2),
    });
  });

  it('baselines replacements and returning images, preserves surviving aliases and announces forecasts on new winners', () => {
    const sample = monitor();
    expect(sample(read(0, [])).events).toEqual([]);
    const first = sample(
      read(1, [
        image('C', { futureDrops: [{ at: date(12), from: 'C', to: 'D' }] }),
      ]),
    );
    expect(first.events.map(e => e.kind)).toEqual(['scheduled-drop-observed']);
    expect(
      sample(read(2, [image('D', { selectedIn: ['9.4'] })])).events[0],
    ).toMatchObject({ kind: 'confirmed-drop', streams: ['9.4'] });
    expect(
      sample(read(3, [image('F', { imageId: 'replacement' })])).events,
    ).toEqual([]);
    expect(sample(read(4, [image('F')])).events).toEqual([]);
  });

  it('announces the first forecast on a newly configured stream, while baselining previously unresolved slots quietly', () => {
    const sample = monitor();
    const existing = image('B', { selectedIn: ['9.4'] });
    const initial = read(0, [
      existing,
      image(null, { imageId: 'y', selectedIn: ['9.4-extended'] }),
    ]);
    expect(sample(initial).events).toEqual([]);
    const observed = read(
      1,
      [
        existing,
        image('B', {
          imageId: 'y',
          selectedIn: ['9.4-extended'],
          futureDrops: [drop(12)],
        }),
        image('B', {
          imageId: 'z',
          selectedIn: ['10'],
          futureDrops: [drop(12)],
        }),
      ],
      {
        streamPolicy: {
          ...initial.streamPolicy,
          tags: [...initial.streamPolicy.tags, '10'],
        },
      },
    );
    expect(sample(observed).events).toEqual([
      expect.objectContaining({
        imageId: 'z',
        kind: 'scheduled-drop-observed',
        streams: ['10'],
      }),
    ]);
    expect(
      sample({ ...observed, observedAt: date(2), startedAt: date(2) }).events,
    ).toEqual([]);
  });

  it('treats a tied winning slot as a break in continuity and preserves an unaffected architecture', () => {
    const sample = monitor();
    const other = image('A', { imageId: 'y', architecture: 's390x' });
    sample(read(0, [image(), other]));
    const partial = read(1, [image(), { ...other, currentGrade: 'B' }]);
    partial.streams = partial.streams.map(stream => ({
      ...stream,
      issues: ['tied-latest'],
      slots: stream.slots.map(s =>
        s.architecture === 'amd64'
          ? { ...s, state: 'uncertain', imageId: null, reason: 'tied-latest' }
          : s,
      ),
    }));
    const result = sample(partial);
    expect(result.events.map(e => e.imageId)).toEqual(['y']);
    expect(result.events[0].streamImpact[0]).toMatchObject({
      before: null,
      after: null,
    });
    expect(
      sample(read(2, [image('F'), { ...other, currentGrade: 'B' }])).events,
    ).toEqual([]);
  });

  it('holds a forecast through an ambiguous selection until a fresh winner resolves it', () => {
    const sample = monitor();
    sample(read(0, [image()]));
    const scheduled = image('B', { futureDrops: [drop(12)] });
    const {
      events: [forecast],
    } = sample(read(1, [scheduled]));
    const uncertain = read(2, [scheduled]);
    uncertain.streams = uncertain.streams.map(stream => ({
      ...stream,
      issues: ['tied-latest'],
      slots: stream.slots.map(slot => ({
        ...slot,
        state: 'uncertain',
        imageId: null,
        reason: 'tied-latest',
      })),
    }));
    uncertain.images = [];
    const held = sample(uncertain);
    expect(
      gradeEventRelevance(forecast, held.checkpoint, Date.parse(date(2))),
    ).toBe('hold');
    const restored = sample(read(3, [scheduled]));
    expect(restored.events).toEqual([]);
    expect(
      gradeEventRelevance(forecast, restored.checkpoint, Date.parse(date(3))),
    ).toBe('include');
    sample(read(4, [image('D', { imageId: 'replacement' })]));
    const returned = sample(read(5, [scheduled]));
    expect(returned.events).toEqual([]);
    expect(
      gradeEventRelevance(forecast, returned.checkpoint, Date.parse(date(5))),
    ).toBe('suppress');
  });

  it('baselines a newly resolved initial slot while continuing to compare the initialized one', () => {
    const sample = monitor();
    const other = image(null, {
      imageId: 'y',
      architecture: 's390x',
      futureDrops: [drop(20)],
    });
    sample(read(0, [image(), other]));
    const result = sample(
      read(1, [
        image('C'),
        image('B', {
          ...other,
          gradeQuality: 'known',
          periodEvidence: 'valid',
          currentGrade: 'B',
        }),
      ]),
    );
    expect(result.events.map(e => [e.imageId, e.kind])).toEqual([
      ['x', 'confirmed-drop'],
    ]);
    const recovery = sample(
      read(2, [
        image('B'),
        image('A', { imageId: 'y', architecture: 's390x' }),
      ]),
    );
    expect(recovery.events).toEqual([]);
  });

  it('invalidates queued grades across hiding and requires a quiet new baseline', () => {
    const sample = monitor();
    sample(read(0, [image()]));
    const before = sample(read(1, [image('C')]));
    const blocked = sample(read(2, [image()], { hiddenUntil: date(4) }));
    expect(blocked.checkpoint.suspended).toBe(true);
    expect(
      gradeEventRelevance(
        before.events[0],
        blocked.checkpoint,
        Date.parse(date(3)),
      ),
    ).toBe('suppress');
    const visible = sample(read(5, [image('D', { futureDrops: [drop(7)] })]));
    expect(visible.events).toEqual([]);
    expect(
      gradeEventRelevance(
        before.events[0],
        visible.checkpoint,
        Date.parse(date(5)),
      ),
    ).toBe('suppress');
    expect(suspendGradeCheckpoint(visible.checkpoint, date(3))).toBe(
      visible.checkpoint,
    );
    expect(suspendGradeCheckpoint(visible.checkpoint, date(5)).suspended).toBe(
      true,
    );
  });
});
