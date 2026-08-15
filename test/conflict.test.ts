import { describe, expect, it } from 'vitest';
import { SlotStore, writeFrom } from '../src/index.js';
import { RowVersionStore, liveKeys, seed } from './helpers.js';

const S = 'person:42';
const P = 'employer';

describe('the conflict that lives on the slot', () => {
  it('row level versioning lets both writers land and retrieval picks the wrong one', () => {
    const naive = new RowVersionStore();
    const acme = naive.insert(S, P, 'Acme', 0.75);

    // Both sessions read the same live set, holding rowId acme at version 1.
    const readByA = naive.live(S, P).map((r) => ({ rowId: r.rowId, version: r.version }));
    const readByB = naive.live(S, P).map((r) => ({ rowId: r.rowId, version: r.version }));
    expect(readByA).toEqual(readByB);

    // A learns the subject moved and supersedes: tombstone plus a new row.
    expect(naive.tombstone(acme, 1)).toBe(true);
    naive.insert(S, P, 'Beta', 0.75);

    // B learns of a promotion and inserts a refreshed Acme. It never mutates
    // the row it read, so the compare-and-set it would have run never runs.
    naive.insert(S, P, 'Acme', 0.9);

    expect(naive.live(S, P).map((r) => r.value).sort()).toEqual(['Acme', 'Beta']);
    expect(naive.resolveByConfidence(S, P)?.value).toBe('Acme');
  });

  it('slot versioning refuses the second writer and keeps one live value', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75, sources: ['hr-export'] }]);

    const snapA = store.readSlot(S, P);
    const snapB = store.readSlot(S, P);
    expect(snapA.version).toBe(snapB.version);
    expect(snapA.fingerprint).toBe(snapB.fingerprint);
    const acme = snapA.live[0];
    if (acme === undefined) throw new Error('expected a seeded row');

    const byA = writeFrom(snapA, 'session-a')
      .supersede(acme.rowId, { value: 'Beta', confidence: 0.75, sources: ['filing'] }, 'subject changed employers')
      .build();
    expect(store.commit(byA).status).toBe('applied');

    // Exactly the write the naive store accepted: a bare insert of a new row.
    const byB = writeFrom(snapB, 'session-b')
      .insert({ value: 'Acme', confidence: 0.9, sources: ['press-release'] })
      .build();
    const result = store.commit(byB);

    expect(result.status).toBe('conflict');
    expect(store.resolve(S, P)?.value).toBe('Beta');
    expect(store.readSlot(S, P).live).toHaveLength(1);
  });

  it('names the retraction that invalidates the second writer', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const snapB = store.readSlot(S, P);
    const acme = snapB.live[0];
    if (acme === undefined) throw new Error('expected a seeded row');

    store.commit(
      writeFrom(store.readSlot(S, P), 'session-a')
        .supersede(acme.rowId, { value: 'Beta', confidence: 0.75 }, 'subject changed employers')
        .build(),
    );

    const result = store.commit(
      writeFrom(snapB, 'session-b').insert({ value: 'Acme', confidence: 0.9 }).build(),
    );
    if (result.status !== 'conflict') throw new Error('expected a conflict');

    expect(result.conflict.blocked[0]?.reason).toBe('value-retracted-concurrently');
    expect(result.conflict.concurrentWriters).toEqual(['session-a']);
    expect(result.conflict.removedValues).toEqual(['acme']);
    expect(result.conflict.addedValues).toEqual(['beta']);
    expect(result.conflict.basisVersion).toBe(1);
    expect(result.conflict.currentVersion).toBe(2);
    expect(result.conflict.message).toContain('resurrect');
  });

  it('refuses a supersede whose target somebody else already retracted', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const stale = store.readSlot(S, P);
    const acme = stale.live[0];
    if (acme === undefined) throw new Error('expected a seeded row');

    store.commit(
      writeFrom(store.readSlot(S, P), 'session-a')
        .supersede(acme.rowId, { value: 'Beta', confidence: 0.75 }, 'subject changed employers')
        .build(),
    );

    const result = store.commit(
      writeFrom(stale, 'session-b')
        .supersede(acme.rowId, { value: 'Acme', confidence: 0.9 }, 'promotion, refreshing confidence')
        .build(),
    );
    if (result.status !== 'conflict') throw new Error('expected a conflict');

    const reasons = result.conflict.blocked.map((b) => b.reason);
    expect(reasons).toContain('target-row-changed');
    expect(result.conflict.blocked[0]?.detail).toContain('subject changed employers');
    expect(liveKeys(store.readSlot(S, P).live)).toEqual(['beta']);
  });

  it('refuses two concurrent inserts of different values into a single valued slot', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    const empty = store.readSlot(S, P);

    expect(
      store.commit(writeFrom(empty, 'session-a').insert({ value: 'Acme', confidence: 0.8 }).build()).status,
    ).toBe('applied');

    const result = store.commit(
      writeFrom(empty, 'session-b').insert({ value: 'Beta', confidence: 0.9 }).build(),
    );
    if (result.status !== 'conflict') throw new Error('expected a conflict');
    expect(result.conflict.blocked[0]?.reason).toBe('arity-would-break');
    expect(result.conflict.message).toContain('single valued');
    expect(store.resolve(S, P)?.value).toBe('Acme');
  });

  it('never lets confidence decide which of two live values wins', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    const empty = store.readSlot(S, P);
    store.commit(writeFrom(empty, 'a').insert({ value: 'Beta', confidence: 0.1 }).build());
    // The higher confidence loser does not sneak in behind the low confidence
    // incumbent, because the store never ranks two live values against each other.
    expect(store.commit(writeFrom(empty, 'b').insert({ value: 'Acme', confidence: 0.99 }).build()).status).toBe(
      'conflict',
    );
    expect(store.resolve(S, P)?.value).toBe('Beta');
  });

  it('refuses a bare insert into an occupied single valued slot even with a current basis', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    expect(() =>
      store.commit(writeFrom(store.readSlot(S, P), 'w').insert({ value: 'Beta', confidence: 0.9 }).build()),
    ).toThrowError(/declared single valued/);
    expect(() =>
      store.commit(writeFrom(store.readSlot(S, P), 'w').insert({ value: 'Beta', confidence: 0.9 }).build()),
    ).toThrowError(/supersede\(/);
  });

  it('allows a stale retraction when it targets a row nobody else touched', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [
      { value: 'French', confidence: 0.6 },
      { value: 'Welsh', confidence: 0.4 },
    ]);
    const stale = store.readSlot('person:1', 'language');
    const welsh = stale.live.find((r) => r.valueKey === 'welsh');
    if (welsh === undefined) throw new Error('expected welsh');

    store.commit(
      writeFrom(store.readSlot('person:1', 'language'), 'other')
        .insert({ value: 'Basque', confidence: 0.5 })
        .build(),
    );

    const result = store.commit(
      writeFrom(stale, 'session-b').retract(welsh.rowId, 'source retracted the claim').build(),
    );
    expect(result.status).toBe('merged');
    expect(liveKeys(store.readSlot('person:1', 'language').live)).toEqual(['basque', 'french']);
  });

  it('refuses a stale insert of a value another writer just retracted, even in a multi slot', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'Welsh', confidence: 0.4 }]);
    const stale = store.readSlot('person:1', 'language');
    const welsh = stale.live[0];
    if (welsh === undefined) throw new Error('expected welsh');

    store.commit(
      writeFrom(store.readSlot('person:1', 'language'), 'other')
        .retract(welsh.rowId, 'the source was a transcription error')
        .build(),
    );

    const result = store.commit(
      writeFrom(stale, 'late').insert({ value: 'welsh', confidence: 0.9 }).build(),
    );
    if (result.status !== 'conflict') throw new Error('expected a conflict');
    expect(result.conflict.blocked[0]?.reason).toBe('value-retracted-concurrently');
    expect(store.readSlot('person:1', 'language').live).toHaveLength(0);
  });

  it('re-asserting a value that was retracted and re-added since the basis is not a resurrection', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'Welsh', confidence: 0.4 }]);
    const stale = store.readSlot('person:1', 'language');
    const welsh = stale.live[0];
    if (welsh === undefined) throw new Error('expected welsh');

    // One commit that removes and re-adds the same key nets out to present.
    store.commit(
      writeFrom(store.readSlot('person:1', 'language'), 'other')
        .supersede(welsh.rowId, { value: 'Welsh', confidence: 0.7 }, 'refreshed from a better source')
        .build(),
    );

    const result = store.commit(
      writeFrom(stale, 'late').insert({ value: 'Welsh', confidence: 0.9 }).build(),
    );
    expect(result.status).toBe('merged');
    expect(store.readSlot('person:1', 'language').live[0]?.confidence).toBe(0.9);
  });

  it('refuses to rebase when the basis predates retained history', () => {
    const store = new SlotStore({ historyLimit: 1 });
    seed(store, 'person:1', 'language', 'multi', [{ value: 'Welsh', confidence: 0.4 }]);
    const stale = store.readSlot('person:1', 'language');

    store.commit(writeFrom(store.readSlot('person:1', 'language'), 'x').insert({ value: 'Basque', confidence: 0.5 }).build());
    store.commit(writeFrom(store.readSlot('person:1', 'language'), 'y').insert({ value: 'Manx', confidence: 0.5 }).build());

    const result = store.commit(writeFrom(stale, 'z').insert({ value: 'Cornish', confidence: 0.5 }).build());
    if (result.status !== 'conflict') throw new Error('expected a conflict');
    expect(result.conflict.blocked[0]?.reason).toBe('history-truncated');
    expect(result.conflict.message).toContain('retains only the last 1 commits');
  });

  it('rejects a snapshot that did not come from this store', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const real = store.readSlot(S, P);
    const forged = { ...real, fingerprint: 'deadbeefdeadbeefdeadbeefdeadbeef' };
    expect(() =>
      store.commit(writeFrom(forged, 'w').insert({ value: 'Acme', confidence: 0.9 }).build()),
    ).toThrowError(/did not come from this store/);
  });

  it('rejects a forged snapshot even after other writes have landed', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'Welsh', confidence: 0.4 }]);
    const stale = store.readSlot('person:1', 'language');
    store.commit(writeFrom(store.readSlot('person:1', 'language'), 'x').insert({ value: 'Manx', confidence: 0.5 }).build());
    const forged = { ...stale, fingerprint: '00000000000000000000000000000000' };
    expect(() =>
      store.commit(writeFrom(forged, 'w').insert({ value: 'Cornish', confidence: 0.5 }).build()),
    ).toThrowError(/did not come from this store/);
  });

  it('rejects a basis from the future', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const real = store.readSlot(S, P);
    const ahead = { ...real, version: real.version + 5 };
    expect(() =>
      store.commit(writeFrom(ahead, 'w').insert({ value: 'Acme', confidence: 0.9 }).build()),
    ).toThrowError(/basis from the future/);
  });

  it('reports every blocked operation, not just the first', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [
      { value: 'Welsh', confidence: 0.4 },
      { value: 'Manx', confidence: 0.4 },
    ]);
    const stale = store.readSlot('person:1', 'language');
    const welsh = stale.live.find((r) => r.valueKey === 'welsh');
    const manx = stale.live.find((r) => r.valueKey === 'manx');
    if (welsh === undefined || manx === undefined) throw new Error('expected both rows');

    store.commit(
      writeFrom(store.readSlot('person:1', 'language'), 'other')
        .retract(welsh.rowId, 'transcription error')
        .retract(manx.rowId, 'transcription error')
        .build(),
    );

    const result = store.commit(
      writeFrom(stale, 'late')
        .retract(welsh.rowId, 'duplicate')
        .retract(manx.rowId, 'duplicate')
        .build(),
    );
    if (result.status !== 'conflict') throw new Error('expected a conflict');
    expect(result.conflict.blocked).toHaveLength(2);
    expect(result.conflict.blocked.map((b) => b.opIndex)).toEqual([0, 1]);
  });

  it('leaves the slot untouched when a write conflicts', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const stale = store.readSlot(S, P);
    const acme = stale.live[0];
    if (acme === undefined) throw new Error('expected a seeded row');
    store.commit(
      writeFrom(store.readSlot(S, P), 'a').supersede(acme.rowId, { value: 'Beta', confidence: 0.75 }, 'moved').build(),
    );
    const before = store.readSlot(S, P);
    store.commit(writeFrom(stale, 'b').insert({ value: 'Acme', confidence: 0.9 }).build());
    const after = store.readSlot(S, P);
    expect(after.version).toBe(before.version);
    expect(after.fingerprint).toBe(before.fingerprint);
  });
});
