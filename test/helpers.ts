import { SlotStore, writeFrom } from '../src/index.js';
import type { Assertion, CommitSuccess, FactRow, SlotArity } from '../src/index.js';

export function seed(
  store: SlotStore,
  subject: string,
  predicate: string,
  arity: SlotArity,
  assertions: readonly Assertion[],
  writerId = 'seed',
): CommitSuccess {
  store.declareSlot(subject, predicate, arity);
  const builder = writeFrom(store.readSlot(subject, predicate), writerId);
  for (const assertion of assertions) builder.insert(assertion);
  const result = store.commit(builder.build());
  if (result.status === 'conflict') {
    throw new Error(`seed unexpectedly conflicted: ${result.conflict.message}`);
  }
  return result;
}

/**
 * The parts of a row whose value is claimed to be independent of commit order.
 * Row ids and assertion versions are allocation records, not content, and the
 * determinism tests compare this projection rather than the whole row.
 */
export function content(rows: readonly FactRow[]): unknown[] {
  return rows.map((row) => ({
    valueKey: row.valueKey,
    value: row.value,
    confidence: row.confidence,
    sources: [...row.sources],
  }));
}

export function liveKeys(rows: readonly FactRow[]): string[] {
  return rows.map((row) => row.valueKey);
}

/**
 * A store that versions rows instead of slots, which is the implementation this
 * library exists to argue against. Kept in the tests so the failure it produces
 * can be asserted rather than described.
 */
export class RowVersionStore {
  readonly rows: {
    rowId: string;
    subject: string;
    predicate: string;
    value: string;
    confidence: number;
    version: number;
    deleted: boolean;
  }[] = [];
  #seq = 0;

  live(subject: string, predicate: string) {
    return this.rows.filter((r) => r.subject === subject && r.predicate === predicate && !r.deleted);
  }

  insert(subject: string, predicate: string, value: string, confidence: number): string {
    this.#seq += 1;
    const rowId = `n${this.#seq}`;
    this.rows.push({ rowId, subject, predicate, value, confidence, version: 1, deleted: false });
    return rowId;
  }

  /** Row level compare-and-set. It can only fire on a row the writer mutates. */
  tombstone(rowId: string, expectedVersion: number): boolean {
    const row = this.rows.find((r) => r.rowId === rowId);
    if (row === undefined || row.version !== expectedVersion) return false;
    row.deleted = true;
    row.version += 1;
    return true;
  }

  /** Retrieval breaks the tie by confidence, which is the usual next mistake. */
  resolveByConfidence(subject: string, predicate: string) {
    const live = [...this.live(subject, predicate)].sort((a, b) => b.confidence - a.confidence);
    return live[0] ?? null;
  }
}
