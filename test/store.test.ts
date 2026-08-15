import { describe, expect, it } from 'vitest';
import { SlotStore, defaultNormalizeValue, fingerprintLive, writeFrom } from '../src/index.js';
import { liveKeys, seed } from './helpers.js';

const S = 'person:9';
const P = 'employer';

describe('slots, reads and declarations', () => {
  it('refuses to read an undeclared slot rather than guessing its arity', () => {
    const store = new SlotStore();
    expect(() => store.readSlot(S, P)).toThrowError(/has not been declared/);
    expect(() => store.readSlot(S, P)).toThrowError(/declareSlot\("person:9", "employer", "single"\)/);
  });

  it('reports whether a slot is declared', () => {
    const store = new SlotStore();
    expect(store.isDeclared(S, P)).toBe(false);
    store.declareSlot(S, P, 'single');
    expect(store.isDeclared(S, P)).toBe(true);
  });

  it('treats a repeated declaration with the same arity as a no-op', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    store.declareSlot(S, P, 'single');
    expect(store.readSlot(S, P).version).toBe(0);
  });

  it('refuses to redeclare a slot with a different arity', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    expect(() => store.declareSlot(S, P, 'multi')).toThrowError(/already declared as single valued/);
  });

  it('rejects an arity that is neither single nor multi', () => {
    const store = new SlotStore();
    expect(() => store.declareSlot(S, P, 'many' as 'multi')).toThrowError(/must be either "single" or "multi"/);
  });

  it('rejects an empty subject or predicate', () => {
    const store = new SlotStore();
    expect(() => store.declareSlot('', P, 'single')).toThrowError(/slot subject must be a non empty string/);
    expect(() => store.declareSlot(S, '  ', 'single')).toThrowError(/slot predicate must be a non empty string/);
  });

  it('keeps subjects and predicates in separate slots', () => {
    const store = new SlotStore();
    seed(store, 'a', 'b', 'single', [{ value: 'one', confidence: 0.5 }]);
    seed(store, 'a', 'c', 'single', [{ value: 'two', confidence: 0.5 }]);
    expect(store.resolve('a', 'b')?.value).toBe('one');
    expect(store.resolve('a', 'c')?.value).toBe('two');
  });

  it('does not confuse slots whose keys concatenate to the same string', () => {
    const store = new SlotStore();
    seed(store, 'ab', 'c', 'single', [{ value: 'left', confidence: 0.5 }]);
    seed(store, 'a', 'bc', 'single', [{ value: 'right', confidence: 0.5 }]);
    expect(store.resolve('ab', 'c')?.value).toBe('left');
    expect(store.resolve('a', 'bc')?.value).toBe('right');
  });

  it('starts a fresh slot at version zero with the empty live set digest', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    const snapshot = store.readSlot(S, P);
    expect(snapshot.version).toBe(0);
    expect(snapshot.live).toEqual([]);
    expect(snapshot.fingerprint).toBe(fingerprintLive([]));
  });

  it('advances the version on every commit', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'French', confidence: 0.5 }]);
    expect(store.readSlot('person:1', 'language').version).toBe(1);
    store.commit(writeFrom(store.readSlot('person:1', 'language'), 'w').insert({ value: 'Welsh', confidence: 0.5 }).build());
    expect(store.readSlot('person:1', 'language').version).toBe(2);
  });

  it('changes the digest when the live set changes and only then', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'French', confidence: 0.5 }]);
    const first = store.readSlot('person:1', 'language').fingerprint;
    expect(store.readSlot('person:1', 'language').fingerprint).toBe(first);
    store.commit(writeFrom(store.readSlot('person:1', 'language'), 'w').insert({ value: 'Welsh', confidence: 0.5 }).build());
    expect(store.readSlot('person:1', 'language').fingerprint).not.toBe(first);
  });

  it('returns frozen snapshots so a caller cannot edit the store through a read', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.5 }]);
    const snapshot = store.readSlot(S, P);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.live)).toBe(true);
    expect(Object.isFrozen(snapshot.live[0])).toBe(true);
    expect(() => {
      (snapshot.live as { push?: unknown }[]).push({});
    }).toThrow();
    expect(store.readSlot(S, P).live).toHaveLength(1);
  });

  it('records a retraction with its version, writer and reason', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.5 }]);
    const acme = store.readSlot(S, P).live[0];
    if (acme === undefined) throw new Error('expected acme');
    store.commit(writeFrom(store.readSlot(S, P), 'auditor').retract(acme.rowId, 'the source was withdrawn').build());

    const snapshot = store.readSlot(S, P);
    expect(snapshot.live).toEqual([]);
    expect(snapshot.retracted).toHaveLength(1);
    expect(snapshot.retracted[0]).toMatchObject({
      state: 'retracted',
      retractedAtVersion: 2,
      retractedBy: 'auditor',
      retractionReason: 'the source was withdrawn',
    });
  });

  it('resolves an empty single valued slot to null', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    expect(store.resolve(S, P)).toBeNull();
  });

  it('refuses to resolve a multi valued slot to one answer', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [
      { value: 'French', confidence: 0.9 },
      { value: 'Welsh', confidence: 0.1 },
    ]);
    expect(() => store.resolve('person:1', 'language')).toThrowError(/multi valued/);
    expect(() => store.resolve('person:1', 'language')).toThrowError(/readSlot\(subject, predicate\)\.live/);
  });

  it('refuses to resolve a multi valued slot even when it holds a single value', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'French', confidence: 0.9 }]);
    expect(() => store.resolve('person:1', 'language')).toThrowError(/multi valued/);
  });

  it('exposes the journal with the writers and value changes of each commit', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.5 }], 'importer');
    const acme = store.readSlot(S, P).live[0];
    if (acme === undefined) throw new Error('expected acme');
    store.commit(
      writeFrom(store.readSlot(S, P), 'session-a')
        .supersede(acme.rowId, { value: 'Beta', confidence: 0.5 }, 'moved')
        .build(),
    );
    const history = store.history(S, P);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ version: 1, writerId: 'importer', addedKeys: ['acme'], removedKeys: [] });
    expect(history[1]).toMatchObject({ version: 2, writerId: 'session-a', addedKeys: ['beta'], removedKeys: ['acme'] });
  });

  it('truncates the journal to the configured limit', () => {
    const store = new SlotStore({ historyLimit: 2 });
    seed(store, 'person:1', 'language', 'multi', [{ value: 'a', confidence: 0.5 }]);
    for (const value of ['b', 'c', 'd']) {
      store.commit(writeFrom(store.readSlot('person:1', 'language'), 'w').insert({ value, confidence: 0.5 }).build());
    }
    const history = store.history('person:1', 'language');
    expect(history).toHaveLength(2);
    expect(history.map((e) => e.version)).toEqual([3, 4]);
  });

  it('rejects a history limit that is not a positive integer', () => {
    expect(() => new SlotStore({ historyLimit: 0 })).toThrowError(/at least 1/);
    expect(() => new SlotStore({ historyLimit: 1.5 })).toThrowError(/at least 1/);
  });

  it('normalizes by trimming, collapsing whitespace and casefolding', () => {
    expect(defaultNormalizeValue('  Acme   Widgets \n')).toBe('acme widgets');
  });

  it('supports many retractions and inserts in one commit', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [
      { value: 'French', confidence: 0.5 },
      { value: 'Welsh', confidence: 0.5 },
    ]);
    const snapshot = store.readSlot('person:1', 'language');
    const [french, welsh] = snapshot.live;
    if (french === undefined || welsh === undefined) throw new Error('expected two rows');
    const result = store.commit(
      writeFrom(snapshot, 'w')
        .retract(french.rowId, 'wrong person')
        .retract(welsh.rowId, 'wrong person')
        .insert({ value: 'Manx', confidence: 0.5 })
        .build(),
    );
    if (result.status === 'conflict') throw new Error(result.conflict.message);
    expect([...result.retracted].sort()).toEqual(['french', 'welsh']);
    expect(result.inserted).toEqual(['manx']);
    expect(liveKeys(store.readSlot('person:1', 'language').live)).toEqual(['manx']);
  });
});
