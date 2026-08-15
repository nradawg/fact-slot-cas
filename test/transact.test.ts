import { describe, expect, it } from 'vitest';
import {
  RetryExhaustedError,
  SlotStore,
  StaleDerivationError,
  abstain,
  writeFrom,
} from '../src/index.js';
import type { SlotSnapshot, SlotWrite } from '../src/index.js';
import { liveKeys, seed } from './helpers.js';

const S = 'person:42';
const P = 'employer';

/** Commits A's correction, simulating it landing between B's read and B's commit. */
function acmeMovesToBeta(store: SlotStore): void {
  const snapshot = store.readSlot(S, P);
  const acme = snapshot.live.find((r) => r.valueKey === 'acme');
  if (acme === undefined) throw new Error('expected acme to be live');
  const result = store.commit(
    writeFrom(snapshot, 'session-a')
      .supersede(acme.rowId, { value: 'Beta', confidence: 0.75, sources: ['filing'] }, 'subject changed employers')
      .build(),
  );
  if (result.status === 'conflict') throw new Error(result.conflict.message);
}

describe('the retry loop', () => {
  it('catches a deriver that replays the write it computed on the first read', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75, sources: ['hr-export'] }]);

    let cached: SlotWrite | null = null;
    const replayingDeriver = (snapshot: SlotSnapshot): SlotWrite => {
      if (cached === null) {
        const acme = snapshot.live.find((r) => r.valueKey === 'acme');
        if (acme === undefined) throw new Error('expected acme on the first read');
        cached = writeFrom(snapshot, 'session-b')
          .supersede(acme.rowId, { value: 'Acme', confidence: 0.9, sources: ['press-release'] }, 'promotion')
          .build();
        // A lands between this read and this write's commit.
        acmeMovesToBeta(store);
      }
      return cached;
    };

    expect(() => store.transact(S, P, replayingDeriver)).toThrowError(StaleDerivationError);
    expect(() => store.transact(S, P, () => cached as SlotWrite)).toThrowError(/replays a decision/);
    expect(store.resolve(S, P)?.value).toBe('Beta');
  });

  it('reports the versions involved on the stale derivation error', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    let cached: SlotWrite | null = null;
    let thrown: unknown;
    try {
      store.transact(S, P, (snapshot) => {
        if (cached === null) {
          const acme = snapshot.live[0];
          if (acme === undefined) throw new Error('expected acme');
          cached = writeFrom(snapshot, 'b').supersede(acme.rowId, { value: 'Acme', confidence: 0.9 }, 'promotion').build();
          acmeMovesToBeta(store);
        }
        return cached;
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StaleDerivationError);
    const error = thrown as StaleDerivationError;
    expect(error.code).toBe('STALE_DERIVATION');
    expect(error.writeVersion).toBe(1);
    expect(error.handedVersion).toBe(2);
    expect(error.attempt).toBe(2);
  });

  it('lets a re-deriving deriver abstain once its premise is gone', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75, sources: ['hr-export'] }]);
    let interleaved = false;

    const result = store.transact(S, P, (snapshot, context) => {
      const acme = snapshot.live.find((r) => r.valueKey === 'acme');
      if (acme === undefined) {
        return abstain(
          `the promotion refreshes the Acme assertion, and Acme is no longer live in this slot as of version ${snapshot.version}`,
        );
      }
      if (!interleaved) {
        interleaved = true;
        acmeMovesToBeta(store);
      }
      void context;
      return writeFrom(snapshot, 'session-b')
        .supersede(acme.rowId, { value: 'Acme', confidence: 0.9, sources: ['press-release'] }, 'promotion')
        .build();
    });

    expect(result.status).toBe('abstained');
    if (result.status !== 'abstained') throw new Error('expected an abstention');
    expect(result.reason).toContain('no longer live');
    expect(result.attempts).toBe(2);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.blocked[0]?.reason).toBe('target-row-changed');
    expect(liveKeys(store.readSlot(S, P).live)).toEqual(['beta']);
    expect(store.resolve(S, P)?.confidence).toBe(0.75);
  });

  it('commits on the second attempt when the fresh read still supports the change', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'French', confidence: 0.6 }]);
    let interleaved = false;

    const result = store.transact('person:1', 'language', (snapshot) => {
      if (!interleaved) {
        interleaved = true;
        // Another writer retracts French, which blocks a stale insert of it.
        const french = snapshot.live[0];
        if (french === undefined) throw new Error('expected french');
        store.commit(
          writeFrom(store.readSlot('person:1', 'language'), 'other')
            .retract(french.rowId, 'the source was a transcription error')
            .build(),
        );
        return writeFrom(snapshot, 'b').insert({ value: 'French', confidence: 0.8 }).build();
      }
      return writeFrom(snapshot, 'b').insert({ value: 'Welsh', confidence: 0.8 }).build();
    });

    expect(result.status).toBe('applied');
    if (result.status === 'abstained') throw new Error('expected a commit');
    expect(result.attempts).toBe(2);
    expect(result.conflicts).toHaveLength(1);
    expect(liveKeys(store.readSlot('person:1', 'language').live)).toEqual(['welsh']);
  });

  it('hands the deriver the conflict that caused the re-read', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const seenAttempts: number[] = [];
    let interleaved = false;

    store.transact(S, P, (snapshot, context) => {
      seenAttempts.push(context.attempt);
      if (context.attempt === 1) {
        expect(context.previousConflict).toBeNull();
        expect(context.conflicts).toHaveLength(0);
      } else {
        expect(context.previousConflict).not.toBeNull();
        expect(context.previousConflict?.currentVersion).toBe(2);
        expect(context.conflicts).toHaveLength(1);
      }
      const acme = snapshot.live.find((r) => r.valueKey === 'acme');
      if (acme === undefined) return abstain('acme is gone');
      if (!interleaved) {
        interleaved = true;
        acmeMovesToBeta(store);
      }
      return writeFrom(snapshot, 'b').supersede(acme.rowId, { value: 'Acme', confidence: 0.9 }, 'promotion').build();
    });

    expect(seenAttempts).toEqual([1, 2]);
  });

  it('throws once attempts are exhausted and carries every conflict', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    let filler = 0;

    let thrown: unknown;
    try {
      store.transact(
        S,
        P,
        (snapshot) => {
          // A stubborn deriver: it keeps inserting a fresh value into a single
          // valued slot while somebody else keeps occupying it.
          const write = writeFrom(snapshot, 'stubborn')
            .insert({ value: `Candidate ${filler}`, confidence: 0.5 })
            .build();
          filler += 1;
          const current = store.readSlot(S, P);
          const incumbent = current.live[0];
          if (incumbent !== undefined) {
            store.commit(
              writeFrom(current, 'interloper')
                .supersede(incumbent.rowId, { value: `Interloper ${filler}`, confidence: 0.5 }, 'churn')
                .build(),
            );
          }
          return write;
        },
        { maxAttempts: 3 },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(RetryExhaustedError);
    const error = thrown as RetryExhaustedError;
    expect(error.attempts).toBe(3);
    expect(error.conflicts).toHaveLength(3);
    expect(error.message).toContain('all 3 attempts');
  });

  it('commits on the first attempt without re-reading', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    let calls = 0;
    const result = store.transact(S, P, (snapshot) => {
      calls += 1;
      return writeFrom(snapshot, 'w').insert({ value: 'Acme', confidence: 0.7 }).build();
    });
    expect(calls).toBe(1);
    expect(result.status).toBe('applied');
    if (result.status === 'abstained') throw new Error('expected a commit');
    expect(result.attempts).toBe(1);
    expect(result.conflicts).toHaveLength(0);
  });

  it('abstains on the first attempt without writing', () => {
    const store = new SlotStore();
    seed(store, S, P, 'single', [{ value: 'Acme', confidence: 0.75 }]);
    const before = store.readSlot(S, P).version;
    const result = store.transact(S, P, () => abstain('nothing in the source changed since the last sync'));
    expect(result.status).toBe('abstained');
    expect(store.readSlot(S, P).version).toBe(before);
  });

  it('reports a merged rebase through transact', () => {
    const store = new SlotStore();
    seed(store, 'person:1', 'language', 'multi', [{ value: 'French', confidence: 0.6 }]);
    let interleaved = false;
    const result = store.transact('person:1', 'language', (snapshot) => {
      if (!interleaved) {
        interleaved = true;
        store.commit(
          writeFrom(store.readSlot('person:1', 'language'), 'other')
            .insert({ value: 'Welsh', confidence: 0.4 })
            .build(),
        );
      }
      return writeFrom(snapshot, 'b').insert({ value: 'Manx', confidence: 0.3 }).build();
    });
    // The rebase succeeds inside commit(), so the loop never has to retry.
    expect(result.status).toBe('merged');
    if (result.status === 'abstained') throw new Error('expected a commit');
    expect(result.attempts).toBe(1);
    expect(result.rebasedFrom).toBe(1);
  });

  it('rejects a deriver that returns a write for a different slot', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    store.declareSlot(S, 'title', 'single');
    expect(() =>
      store.transact(S, P, () =>
        writeFrom(store.readSlot(S, 'title'), 'w').insert({ value: 'Director', confidence: 0.6 }).build(),
      ),
    ).toThrowError(/addressed to slot "person:42" \/ "title"/);
  });

  it('rejects a deriver that returns nothing', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    expect(() =>
      store.transact(S, P, (() => undefined) as unknown as () => SlotWrite),
    ).toThrowError(/neither a write nor an abstention/);
  });

  it('rejects a non function deriver', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    expect(() => store.transact(S, P, null as unknown as () => SlotWrite)).toThrowError(
      /where a deriver function was expected/,
    );
  });

  it('rejects a maxAttempts that is not a positive integer', () => {
    const store = new SlotStore();
    store.declareSlot(S, P, 'single');
    const derive = (snapshot: SlotSnapshot) =>
      writeFrom(snapshot, 'w').insert({ value: 'Acme', confidence: 0.5 }).build();
    expect(() => store.transact(S, P, derive, { maxAttempts: 0 })).toThrowError(/at least 1/);
    expect(() => store.transact(S, P, derive, { maxAttempts: 2.5 })).toThrowError(/at least 1/);
  });

  it('requires an abstention to carry a reason', () => {
    expect(() => abstain('')).toThrowError(/non empty reason/);
    expect(() => abstain('   ')).toThrowError(/non empty reason/);
  });
});
