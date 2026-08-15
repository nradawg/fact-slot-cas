import { describe, expect, it } from 'vitest';
import { SlotError, SlotStore, writeFrom } from '../src/index.js';
import type { Assertion, SlotWrite } from '../src/index.js';
import { seed } from './helpers.js';

const S = 'person:5';
const P = 'language';

function store(): SlotStore {
  const s = new SlotStore();
  seed(s, S, P, 'multi', [{ value: 'French', confidence: 0.5, sources: ['cv'] }]);
  return s;
}

function commitInsert(s: SlotStore, assertion: Assertion): void {
  s.commit(writeFrom(s.readSlot(S, P), 'w').insert(assertion).build());
}

describe('refusing ambiguous input', () => {
  it('rejects a value that is not a string', () => {
    expect(() => commitInsert(store(), { value: 42 as unknown as string, confidence: 0.5 })).toThrowError(
      /asserts a value of type number/,
    );
  });

  it('rejects a value that normalizes to nothing', () => {
    expect(() => commitInsert(store(), { value: '   ', confidence: 0.5 })).toThrowError(
      /normalizes to the empty string/,
    );
  });

  it('explains what to do instead of storing an empty value', () => {
    expect(() => commitInsert(store(), { value: '', confidence: 0.5 })).toThrowError(/sentinel/);
  });

  it('rejects a NaN confidence rather than letting every comparison quietly fail', () => {
    expect(() => commitInsert(store(), { value: 'Welsh', confidence: Number.NaN })).toThrowError(
      /NaN in particular is dangerous/,
    );
  });

  it('rejects a confidence outside zero to one', () => {
    expect(() => commitInsert(store(), { value: 'Welsh', confidence: 1.5 })).toThrowError(/outside the range 0 to 1/);
    expect(() => commitInsert(store(), { value: 'Welsh', confidence: -0.1 })).toThrowError(/outside the range 0 to 1/);
  });

  it('accepts the endpoints of the confidence range', () => {
    const s = store();
    commitInsert(s, { value: 'Welsh', confidence: 0 });
    commitInsert(s, { value: 'Manx', confidence: 1 });
    expect(s.readSlot(S, P).live).toHaveLength(3);
  });

  it('rejects a confidence that is not a number', () => {
    expect(() =>
      commitInsert(store(), { value: 'Welsh', confidence: '0.5' as unknown as number }),
    ).toThrowError(/is not a number this store can compare/);
  });

  it('rejects sources that are not an array', () => {
    expect(() =>
      commitInsert(store(), { value: 'Welsh', confidence: 0.5, sources: 'cv' as unknown as string[] }),
    ).toThrowError(/sources of type string rather than an array/);
  });

  it('rejects a blank source', () => {
    expect(() => commitInsert(store(), { value: 'Welsh', confidence: 0.5, sources: ['cv', ' '] })).toThrowError(
      /among its sources/,
    );
  });

  it('accepts an omitted sources array', () => {
    const s = store();
    commitInsert(s, { value: 'Welsh', confidence: 0.5 });
    expect(s.readSlot(S, P).live.find((r) => r.valueKey === 'welsh')?.sources).toEqual([]);
  });

  it('rejects an assertion that is not an object', () => {
    expect(() =>
      store().commit(writeFrom(store().readSlot(S, P), 'w').insert(null as unknown as Assertion).build()),
    ).toThrowError(/has no assertion object/);
  });

  it('rejects the same value asserted twice in one write', () => {
    const s = store();
    expect(() =>
      s.commit(
        writeFrom(s.readSlot(S, P), 'w')
          .insert({ value: 'Welsh', confidence: 0.5 })
          .insert({ value: ' welsh ', confidence: 0.9 })
          .build(),
      ),
    ).toThrowError(/asserts the value " welsh " twice \(operation 1 normalizes to "welsh"/);
  });

  it('rejects retracting the same row twice in one write', () => {
    const s = store();
    const row = s.readSlot(S, P).live[0];
    if (row === undefined) throw new Error('expected a row');
    expect(() =>
      s.commit(writeFrom(s.readSlot(S, P), 'w').retract(row.rowId, 'a').retract(row.rowId, 'b').build()),
    ).toThrowError(/retracts row r1 twice/);
  });

  it('rejects a retraction with no reason', () => {
    const s = store();
    const row = s.readSlot(S, P).live[0];
    if (row === undefined) throw new Error('expected a row');
    expect(() => s.commit(writeFrom(s.readSlot(S, P), 'w').retract(row.rowId, '').build())).toThrowError(
      /without a reason/,
    );
  });

  it('rejects a row id that is not a string', () => {
    const s = store();
    expect(() =>
      s.commit(writeFrom(s.readSlot(S, P), 'w').retract(7 as unknown as string, 'why').build()),
    ).toThrowError(/is not a usable row id/);
  });

  it('rejects a row id that has never existed in this slot', () => {
    const s = store();
    expect(() => s.commit(writeFrom(s.readSlot(S, P), 'w').retract('r999', 'why').build())).toThrowError(
      /has never existed in this slot/,
    );
  });

  it('rejects retracting a row that the writer could already see was retracted', () => {
    const s = store();
    const row = s.readSlot(S, P).live[0];
    if (row === undefined) throw new Error('expected a row');
    s.commit(writeFrom(s.readSlot(S, P), 'first').retract(row.rowId, 'the source was withdrawn').build());
    expect(() =>
      s.commit(writeFrom(s.readSlot(S, P), 'second').retract(row.rowId, 'again').build()),
    ).toThrowError(/was already retracted at version 2/);
  });

  it('rejects a write with no operations', () => {
    const s = store();
    expect(() => writeFrom(s.readSlot(S, P), 'w').build()).toThrowError(/built with no operations/);
  });

  it('rejects a write with no writer id', () => {
    const s = store();
    expect(() => writeFrom(s.readSlot(S, P), '')).toThrowError(/non empty writerId/);
    expect(() => writeFrom(s.readSlot(S, P), '  ')).toThrowError(/non empty writerId/);
  });

  it('rejects a hand assembled write with an unknown operation kind', () => {
    const s = store();
    const snapshot = s.readSlot(S, P);
    const write = {
      subject: S,
      predicate: P,
      writerId: 'w',
      basis: { version: snapshot.version, fingerprint: snapshot.fingerprint },
      ops: [{ kind: 'upsert', assertion: { value: 'Welsh', confidence: 0.5 } }],
    } as unknown as SlotWrite;
    expect(() => s.commit(write)).toThrowError(/operation of kind "upsert"/);
  });

  it('rejects a hand assembled write with no basis', () => {
    const s = store();
    const write = { subject: S, predicate: P, writerId: 'w', ops: [] } as unknown as SlotWrite;
    expect(() => s.commit(write)).toThrowError(/has no usable basis/);
  });

  it('rejects a hand assembled write with an empty ops array', () => {
    const s = store();
    const snapshot = s.readSlot(S, P);
    const write = {
      subject: S,
      predicate: P,
      writerId: 'w',
      basis: { version: snapshot.version, fingerprint: snapshot.fingerprint },
      ops: [],
    } as unknown as SlotWrite;
    expect(() => s.commit(write)).toThrowError(/carries no operations/);
  });

  it('rejects a hand assembled write with a blank writer id', () => {
    const s = store();
    const snapshot = s.readSlot(S, P);
    const write = {
      subject: S,
      predicate: P,
      writerId: '  ',
      basis: { version: snapshot.version, fingerprint: snapshot.fingerprint },
      ops: [{ kind: 'insert', assertion: { value: 'Welsh', confidence: 0.5 } }],
    } as unknown as SlotWrite;
    expect(() => s.commit(write)).toThrowError(/has no writerId/);
  });

  it('rejects committing something that is not a write at all', () => {
    expect(() => store().commit(null as unknown as SlotWrite)).toThrowError(/not a write object/);
  });

  it('refuses to write to an undeclared slot', () => {
    const s = store();
    const snapshot = s.readSlot(S, P);
    const write = { ...snapshot, subject: 'person:unknown' } as unknown as SlotWrite;
    expect(() =>
      s.commit(writeFrom({ ...snapshot, subject: 'person:unknown' }, 'w').insert({ value: 'x', confidence: 0.5 }).build()),
    ).toThrowError(/has not been declared/);
    void write;
  });

  it('tags every refusal with a code', () => {
    try {
      store().resolve(S, P);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(SlotError);
      expect((error as SlotError).code).toBe('AMBIGUOUS_RESOLVE');
    }
  });

  it('writes error messages as full sentences that say what to do', () => {
    try {
      new SlotStore().readSlot('a', 'b');
      throw new Error('expected a refusal');
    } catch (error) {
      const message = (error as Error).message;
      expect(message.length).toBeGreaterThan(200);
      expect(message).toMatch(/\.$/);
      expect(message).toContain('declareSlot');
    }
  });
});
