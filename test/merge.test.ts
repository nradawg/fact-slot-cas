import { describe, expect, it } from 'vitest';
import { SlotStore, writeFrom } from '../src/index.js';
import type { Assertion } from '../src/index.js';
import { content, liveKeys, seed } from './helpers.js';

const S = 'person:7';
const P = 'language';

/** Runs two concurrent writers in the given order and returns the live content. */
function race(order: 'ab' | 'ba', a: Assertion, b: Assertion, extra?: readonly Assertion[]): unknown[] {
  const store = new SlotStore();
  if (extra !== undefined && extra.length > 0) {
    seed(store, S, P, 'multi', extra);
  } else {
    store.declareSlot(S, P, 'multi');
  }
  const shared = store.readSlot(S, P);
  const first = order === 'ab' ? ['writer-a', a] : ['writer-b', b];
  const second = order === 'ab' ? ['writer-b', b] : ['writer-a', a];
  for (const [writer, assertion] of [first, second] as [string, Assertion][]) {
    const result = store.commit(writeFrom(shared, writer).insert(assertion).build());
    if (result.status === 'conflict') throw new Error(`unexpected conflict: ${result.conflict.message}`);
  }
  return content(store.readSlot(S, P).live);
}

describe('deterministic merge of concurrent inserts', () => {
  it('merges two distinct values into one live set regardless of order', () => {
    const a: Assertion = { value: 'French', confidence: 0.6, sources: ['cv'] };
    const b: Assertion = { value: 'Welsh', confidence: 0.4, sources: ['profile'] };
    expect(race('ab', a, b)).toEqual(race('ba', a, b));
    expect(race('ab', a, b)).toHaveLength(2);
  });

  it('folds two assertions of the same value into one row', () => {
    const a: Assertion = { value: 'French', confidence: 0.6, sources: ['cv'] };
    const b: Assertion = { value: 'french', confidence: 0.8, sources: ['interview'] };
    const forward = race('ab', a, b);
    expect(forward).toHaveLength(1);
    expect(forward).toEqual(race('ba', a, b));
    expect(forward[0]).toEqual({
      valueKey: 'french',
      value: 'french',
      confidence: 0.8,
      sources: ['cv', 'interview'],
    });
  });

  it('takes the maximum confidence rather than the last writer', () => {
    const result = race('ab', { value: 'French', confidence: 0.9 }, { value: 'French', confidence: 0.2 });
    expect(result[0]).toMatchObject({ confidence: 0.9 });
  });

  it('unions sources and keeps them sorted and deduplicated', () => {
    const result = race(
      'ab',
      { value: 'French', confidence: 0.5, sources: ['cv', 'cv', 'profile'] },
      { value: 'French', confidence: 0.5, sources: ['profile', 'audit'] },
    );
    expect(result[0]).toMatchObject({ sources: ['audit', 'cv', 'profile'] });
  });

  it('picks the display spelling by confidence, not by arrival', () => {
    const a: Assertion = { value: 'FRENCH', confidence: 0.9 };
    const b: Assertion = { value: 'french', confidence: 0.3 };
    expect(race('ab', a, b)[0]).toMatchObject({ value: 'FRENCH' });
    expect(race('ba', a, b)[0]).toMatchObject({ value: 'FRENCH' });
  });

  it('breaks a spelling tie lexicographically so the result does not depend on order', () => {
    const a: Assertion = { value: 'French', confidence: 0.5 };
    const b: Assertion = { value: 'FRENCH', confidence: 0.5 };
    expect(race('ab', a, b)[0]).toEqual(race('ba', a, b)[0]);
    expect(race('ab', a, b)[0]).toMatchObject({ value: 'FRENCH' });
  });

  it('merges a stale insert onto values that landed after the basis', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [{ value: 'French', confidence: 0.6 }]);
    const stale = store.readSlot(S, P);
    store.commit(writeFrom(store.readSlot(S, P), 'other').insert({ value: 'Welsh', confidence: 0.4 }).build());

    const result = store.commit(writeFrom(stale, 'late').insert({ value: 'Manx', confidence: 0.3 }).build());
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    expect(result.status).toBe('merged');
    expect(result.rebasedFrom).toBe(1);
    expect(liveKeys(store.readSlot(S, P).live)).toEqual(['french', 'manx', 'welsh']);
  });

  it('reports a direct commit as applied with a null rebase basis', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'multi');
    const result = store.commit(
      writeFrom(store.readSlot(S, P), 'w').insert({ value: 'French', confidence: 0.6 }).build(),
    );
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    expect(result.status).toBe('applied');
    expect(result.rebasedFrom).toBeNull();
    expect(result.inserted).toEqual(['french']);
  });

  it('reinforcing an already live value folds instead of creating a second row', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [{ value: 'French', confidence: 0.4, sources: ['cv'] }]);
    const result = store.commit(
      writeFrom(store.readSlot(S, P), 'w').insert({ value: ' FRENCH ', confidence: 0.7, sources: ['audit'] }).build(),
    );
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    expect(result.merged).toEqual(['french']);
    expect(result.inserted).toEqual([]);
    const live = store.readSlot(S, P).live;
    expect(live).toHaveLength(1);
    expect(live[0]?.confidence).toBe(0.7);
    expect(live[0]?.sources).toEqual(['audit', 'cv']);
  });

  it('keeps the original row id when folding a reinforcement', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [{ value: 'French', confidence: 0.4 }]);
    const before = store.readSlot(S, P).live[0]?.rowId;
    store.commit(writeFrom(store.readSlot(S, P), 'w').insert({ value: 'French', confidence: 0.9 }).build());
    expect(store.readSlot(S, P).live[0]?.rowId).toBe(before);
  });

  it('keeps the earliest assertion version when folding', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [{ value: 'French', confidence: 0.4 }]);
    store.commit(writeFrom(store.readSlot(S, P), 'w').insert({ value: 'French', confidence: 0.9 }).build());
    expect(store.readSlot(S, P).live[0]?.assertedAtVersion).toBe(1);
  });

  it('orders live rows by value key, never by confidence', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [
      { value: 'Zulu', confidence: 0.99 },
      { value: 'Akan', confidence: 0.01 },
    ]);
    expect(liveKeys(store.readSlot(S, P).live)).toEqual(['akan', 'zulu']);
  });

  it('normalizes unicode composition so one value does not occupy two rows', () => {
    const store = new SlotStore();
    // The same visible string composed and decomposed, written as escapes
    // so no editor can silently normalize the fixture out of existence.
    const composed = 'Caf\u00e9';
    const decomposed = 'Cafe\u0301';
    expect(composed === decomposed).toBe(false);
    seed(store, 'org:1', 'name', 'multi', [{ value: composed, confidence: 0.5 }]);
    store.commit(writeFrom(store.readSlot('org:1', 'name'), 'w').insert({ value: decomposed, confidence: 0.6 }).build());
    expect(store.readSlot('org:1', 'name').live).toHaveLength(1);
  });

  it('honours a custom normalizer for value identity', () => {
    const store = new SlotStore({ normalizeValue: (raw) => raw.toLowerCase().replace(/,? (inc|llc)\.?$/u, '') });
    seed(store, 'org:1', 'name', 'multi', [{ value: 'Acme, Inc.', confidence: 0.5 }]);
    const result = store.commit(
      writeFrom(store.readSlot('org:1', 'name'), 'w').insert({ value: 'Acme LLC', confidence: 0.6 }).build(),
    );
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    expect(result.merged).toEqual(['acme']);
    expect(store.readSlot('org:1', 'name').live).toHaveLength(1);
  });

  it('a supersede that replaces a value with itself refreshes the row and its id', () => {
    const store = new SlotStore();
    seed(store, S, P, 'multi', [{ value: 'French', confidence: 0.4, sources: ['cv'] }]);
    const row = store.readSlot(S, P).live[0];
    if (row === undefined) throw new Error('expected a row');
    const result = store.commit(
      writeFrom(store.readSlot(S, P), 'w')
        .supersede(row.rowId, { value: 'French', confidence: 0.2, sources: ['audit'] }, 'downgraded after review')
        .build(),
    );
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    const live = store.readSlot(S, P).live[0];
    expect(live?.rowId).not.toBe(row.rowId);
    // A supersede is a replacement, not a fold, so the lower confidence sticks.
    expect(live?.confidence).toBe(0.2);
    expect(live?.sources).toEqual(['audit']);
  });
});
