import { SlotError } from './errors.js';
import {
  canonicalOrder,
  defaultNormalizeValue,
  fingerprintLive,
  foldAssertion,
  freezeRow,
  freezeSnapshot,
  normalizeSources,
  orderRetracted,
  slotLabel,
} from './slot.js';
import { runTransaction } from './transact.js';
import type {
  Assertion,
  BlockedOp,
  CommitResult,
  ConflictReason,
  Deriver,
  FactRow,
  JournalEntry,
  SlotArity,
  SlotConflict,
  SlotOp,
  SlotSnapshot,
  SlotWrite,
  TransactOptions,
  TransactResult,
} from './types.js';

export interface SlotStoreOptions {
  /**
   * Value identity. Override this when two spellings should be one value in a
   * way the default does not capture, for example when trailing legal suffixes
   * should be stripped. Whatever this returns is what the store enforces
   * uniqueness on, so a normalizer that collapses too much silently merges
   * distinct facts and one that collapses too little lets duplicates live.
   */
  readonly normalizeValue?: (raw: string) => string;
  /**
   * How many committed writes are retained per slot for rebasing stale writes.
   * A write whose basis predates the retained history cannot be tested against
   * what landed, so it is reported as a conflict rather than guessed at.
   */
  readonly historyLimit?: number;
}

interface SlotState {
  readonly subject: string;
  readonly predicate: string;
  readonly arity: SlotArity;
  version: number;
  rows: Map<string, FactRow>;
  liveByKey: Map<string, FactRow>;
  fingerprint: string;
  journal: JournalEntry[];
}

/** A write operation after shape validation, with its value normalized. */
type PreparedOp =
  | { index: number; kind: 'insert'; value: string; valueKey: string; confidence: number; sources: string[] }
  | { index: number; kind: 'retract'; rowId: string; reason: string }
  | {
      index: number;
      kind: 'supersede';
      rowId: string;
      reason: string;
      value: string;
      valueKey: string;
      confidence: number;
      sources: string[];
    };

interface CommitPlan {
  rows: Map<string, FactRow>;
  liveByKey: Map<string, FactRow>;
  inserted: string[];
  removed: string[];
  merged: string[];
  touchedRowIds: string[];
  rowsAllocated: number;
  /** Value keys left live when a single valued slot would end up holding more than one. */
  arityBroken: string[] | null;
}

interface Delta {
  touchedRowIds: Set<string>;
  net: Map<string, 'added' | 'removed'>;
  writers: string[];
}

const DEFAULT_HISTORY_LIMIT = 256;

/**
 * An in memory fact store whose optimistic concurrency unit is the slot, meaning
 * the pair of a subject and a predicate, rather than the row.
 *
 * The reason is the one case row level versioning structurally cannot see. When
 * two writers each insert a brand new row into the same slot, neither one
 * mutates a row the other holds, so a row version compare-and-set has nothing to
 * compare and an updated-at check has nothing to notice. The conflict is real
 * anyway, because both writers reasoned about the same set of live values and
 * only one of their conclusions can survive.
 */
export class SlotStore {
  readonly #slots = new Map<string, SlotState>();
  readonly #normalizeValue: (raw: string) => string;
  readonly #historyLimit: number;
  #rowSeq = 0;

  constructor(options: SlotStoreOptions = {}) {
    this.#normalizeValue = options.normalizeValue ?? defaultNormalizeValue;
    const limit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new SlotError(
        'INVALID_WRITE',
        `historyLimit must be an integer of at least 1, and ${String(limit)} is not. History is what lets a stale write be compared against the writes that landed while its author was thinking, so a store that keeps none of it can only ever reject stale writes outright. Pass a positive integer, or leave it unset to keep the default of ${DEFAULT_HISTORY_LIMIT} entries per slot.`,
      );
    }
    this.#historyLimit = limit;
  }

  /**
   * Declares a slot and its arity.
   *
   * Arity is required up front and is not inferred from the data, because the
   * data cannot tell you. A slot holding exactly one value might be single
   * valued, or it might be multi valued and sparsely populated, and the
   * difference decides whether a second concurrent insert is a legal merge or a
   * corruption. Guessing here is how a store ends up with two live employers.
   */
  declareSlot(subject: string, predicate: string, arity: SlotArity): void {
    assertIdentifier(subject, 'subject');
    assertIdentifier(predicate, 'predicate');
    if (arity !== 'single' && arity !== 'multi') {
      throw new SlotError(
        'INVALID_WRITE',
        `Arity for ${slotLabel(subject, predicate)} must be either "single" or "multi", and ${JSON.stringify(arity)} is neither. Use "single" for a slot that holds at most one live value at a time, such as a current employer, and "multi" for a slot that legitimately holds several at once, such as spoken languages.`,
      );
    }
    const key = slotKey(subject, predicate);
    const existing = this.#slots.get(key);
    if (existing !== undefined) {
      if (existing.arity !== arity) {
        throw new SlotError(
          'ARITY_REDECLARED',
          `${capitalize(slotLabel(subject, predicate))} is already declared as ${existing.arity} valued and cannot be redeclared as ${arity} valued while it holds ${existing.liveByKey.size} live value(s). Changing arity underneath existing rows would either strand values that are now illegal or retroactively legalise a state no writer ever committed. Create a differently named predicate for the new shape and migrate the rows explicitly.`,
        );
      }
      return;
    }
    this.#slots.set(key, {
      subject,
      predicate,
      arity,
      version: 0,
      rows: new Map(),
      liveByKey: new Map(),
      fingerprint: fingerprintLive([]),
      journal: [],
    });
  }

  isDeclared(subject: string, predicate: string): boolean {
    return this.#slots.has(slotKey(subject, predicate));
  }

  /**
   * Reads a slot. The returned snapshot carries the version and the digest of
   * the live set, which together form the basis a derived write must carry.
   */
  readSlot(subject: string, predicate: string): SlotSnapshot {
    const state = this.#requireSlot(subject, predicate);
    return this.#snapshot(state);
  }

  /**
   * The answer for a single valued slot, or null when it holds nothing.
   *
   * There is no confidence comparison anywhere in this method, and that is the
   * whole design. A single valued slot is guaranteed at commit time to hold at
   * most one live row, so resolving never has to break a tie. A store that
   * instead allowed two live values and picked the higher confidence at read
   * time would turn a write path bug into a plausible looking answer.
   */
  resolve(subject: string, predicate: string): FactRow | null {
    const state = this.#requireSlot(subject, predicate);
    if (state.arity !== 'single') {
      throw new SlotError(
        'AMBIGUOUS_RESOLVE',
        `resolve() was called on ${slotLabel(subject, predicate)}, which is declared multi valued and currently holds ${state.liveByKey.size} live value(s). A multi valued slot has no single answer, and returning the highest confidence value would invent a ranking this store deliberately refuses to define, since confidence records how sure a source was and not which value is current. Call readSlot(subject, predicate).live to get every live value.`,
      );
    }
    const rows = canonicalOrder([...state.liveByKey.values()]);
    if (rows.length === 0) return null;
    const first = rows[0];
    if (first === undefined || rows.length > 1) {
      throw new SlotError(
        'INVARIANT',
        `${capitalize(slotLabel(subject, predicate))} is declared single valued but holds ${rows.length} live rows (${rows.map((r) => r.valueKey).join(', ')}). Commit is supposed to make this state unreachable, so reaching it means a bug in this module rather than in calling code. Please report it with the sequence of commits that produced the slot.`,
      );
    }
    return first;
  }

  /** The retained journal for a slot, oldest first. Useful for auditing a conflict. */
  history(subject: string, predicate: string): readonly JournalEntry[] {
    const state = this.#requireSlot(subject, predicate);
    return Object.freeze([...state.journal]) as readonly JournalEntry[];
  }

  /**
   * Commits a write against the basis it was derived from.
   *
   * Three outcomes. If the slot has not moved, the write applies. If the slot has
   * moved but everything the write touches is provably independent of what
   * landed, the write is rebased onto the current state and merged. Otherwise the
   * write is refused as a conflict, which is a returned value rather than a
   * thrown error because it is an expected outcome and the caller is supposed to
   * re-derive from a fresh read.
   */
  commit(write: SlotWrite): CommitResult {
    assertWriteShape(write);
    const state = this.#requireSlot(write.subject, write.predicate);

    // The basis is checked before the operations are, because a basis from the
    // future makes every complaint about a missing row id misleading: the rows
    // that write was talking about are not rows of this store at all.
    if (write.basis.version > state.version) {
      throw new SlotError(
        'INVALID_WRITE',
        `A write for ${slotLabel(state.subject, state.predicate)} claims basis version ${write.basis.version}, but the slot has only reached version ${state.version}. A basis from the future means the snapshot came from a different store, or from a store that has since been rebuilt or rolled back, so nothing in this store can be safely compared against it. Re-read the slot with readSlot() and derive the write again from what it returns.`,
      );
    }

    const prepared = this.#prepare(state, write);

    if (write.basis.version === state.version) {
      if (write.basis.fingerprint !== state.fingerprint) {
        throw new SlotError(
          'FOREIGN_SNAPSHOT',
          `A write for ${slotLabel(state.subject, state.predicate)} carries basis version ${write.basis.version}, which matches the slot, but its live set digest is ${write.basis.fingerprint} where the slot's is ${state.fingerprint}. Two different live sets at the same version mean the snapshot did not come from this store, or the slot was mutated outside commit(). Version numbers alone cannot catch that, which is why the digest is checked too. Re-read the slot with readSlot() and derive the write again.`,
        );
      }
      // Nothing landed in between, so any liveness problem with the write's
      // targets is something the writer could see in its own snapshot, and is
      // therefore a caller bug rather than a conflict.
      this.#assertTargetsLive(state, prepared, write);
      const plan = this.#plan(state, prepared, write.writerId, state.version + 1);
      if (plan.arityBroken !== null) {
        throw new SlotError(
          'ARITY_VIOLATION',
          arityViolationMessage(state, plan.arityBroken, prepared),
        );
      }
      return this.#apply(state, write, plan, null);
    }

    return this.#commitStale(state, write, prepared);
  }

  /**
   * Reads, derives, commits, and on conflict re-reads and derives again.
   *
   * See transact.ts. The important property is that the deriver is a function of
   * the snapshot rather than a precomputed write, and that the loop verifies the
   * write it gets back was actually derived from the snapshot it handed over.
   */
  transact(
    subject: string,
    predicate: string,
    derive: Deriver,
    options: TransactOptions = {},
  ): TransactResult {
    return runTransaction(this, subject, predicate, derive, options);
  }

  // Everything below is internal.

  #requireSlot(subject: string, predicate: string): SlotState {
    assertIdentifier(subject, 'subject');
    assertIdentifier(predicate, 'predicate');
    const state = this.#slots.get(slotKey(subject, predicate));
    if (state === undefined) {
      throw new SlotError(
        'UNDECLARED_SLOT',
        `${capitalize(slotLabel(subject, predicate))} has not been declared, so this store does not know whether it holds one value or many. Arity cannot be inferred from the rows: a slot holding a single value may still be multi valued, and assuming single would reject a legitimate second value while assuming multi would let a competing employer land silently next to the current one. Call declareSlot(${JSON.stringify(subject)}, ${JSON.stringify(predicate)}, "single") or the same with "multi" before reading or writing it.`,
      );
    }
    return state;
  }

  #snapshot(state: SlotState): SlotSnapshot {
    const retracted: FactRow[] = [];
    for (const row of state.rows.values()) {
      if (row.state === 'retracted') retracted.push(row);
    }
    return freezeSnapshot({
      subject: state.subject,
      predicate: state.predicate,
      arity: state.arity,
      version: state.version,
      fingerprint: state.fingerprint,
      live: canonicalOrder([...state.liveByKey.values()]),
      retracted: orderRetracted(retracted),
    });
  }

  /** Validates operation shape and normalizes values. Does not consider liveness. */
  #prepare(state: SlotState, write: SlotWrite): PreparedOp[] {
    const label = slotLabel(state.subject, state.predicate);
    const prepared: PreparedOp[] = [];
    const seenTargets = new Set<string>();
    const seenKeys = new Set<string>();

    for (let index = 0; index < write.ops.length; index += 1) {
      const op = write.ops[index];
      if (op === undefined) continue;
      if (op.kind === 'retract' || op.kind === 'supersede') {
        const rowId = op.rowId;
        if (typeof rowId !== 'string' || rowId === '') {
          throw new SlotError(
            'INVALID_WRITE',
            `Operation ${index} of a write for ${label} names ${JSON.stringify(rowId)} as the row to retract, which is not a usable row id. A retraction has to say exactly which asserted row it withdraws, because withdrawing "the current value" would resolve against whatever is live at commit time rather than against what the writer actually read. Take the rowId from a row in snapshot.live.`,
          );
        }
        if (seenTargets.has(rowId)) {
          throw new SlotError(
            'INVALID_WRITE',
            `A write for ${label} retracts row ${rowId} twice (operation ${index} repeats an earlier one). Two retractions of one row cannot both be the reason it went away, and recording either one would misattribute the retraction in the audit trail. Keep a single retraction per row.`,
          );
        }
        seenTargets.add(rowId);
        const reason = op.reason;
        if (typeof reason !== 'string' || reason.trim() === '') {
          throw new SlotError(
            'INVALID_WRITE',
            `Operation ${index} of a write for ${label} retracts row ${rowId} without a reason. The reason is the only record of why a value stopped being true, and without it a later reader cannot tell a correction from a subject change from a source being discredited, which is exactly the distinction a retry needs in order to decide whether to abstain. Pass a short sentence.`,
          );
        }
        if (!state.rows.has(rowId)) {
          throw new SlotError(
            'INVALID_WRITE',
            `Operation ${index} of a write for ${label} targets row ${rowId}, which has never existed in this slot. Row ids are allocated by the store and are only meaningful inside the slot that issued them, so an id from another slot or from another store cannot be retracted here. Use a rowId from readSlot(${JSON.stringify(state.subject)}, ${JSON.stringify(state.predicate)}).live.`,
          );
        }
      }

      if (op.kind === 'insert' || op.kind === 'supersede') {
        const { value, valueKey, confidence, sources } = this.#prepareAssertion(
          op.assertion,
          label,
          index,
        );
        if (seenKeys.has(valueKey)) {
          throw new SlotError(
            'INVALID_WRITE',
            `A write for ${label} asserts the value ${JSON.stringify(value)} twice (operation ${index} normalizes to ${JSON.stringify(valueKey)}, which an earlier operation in the same write already asserts). The store holds at most one live row per value, so the second assertion would either be dropped or silently fold into the first, and neither is what a writer listing it twice intended. Assert each distinct value once, with the confidence and sources already combined.`,
          );
        }
        seenKeys.add(valueKey);
        if (op.kind === 'insert') {
          prepared.push({ index, kind: 'insert', value, valueKey, confidence, sources });
        } else {
          prepared.push({
            index,
            kind: 'supersede',
            rowId: op.rowId,
            reason: op.reason,
            value,
            valueKey,
            confidence,
            sources,
          });
        }
      } else {
        prepared.push({ index, kind: 'retract', rowId: op.rowId, reason: op.reason });
      }
    }
    return prepared;
  }

  #prepareAssertion(
    assertion: Assertion,
    label: string,
    index: number,
  ): { value: string; valueKey: string; confidence: number; sources: string[] } {
    if (typeof assertion !== 'object' || assertion === null) {
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${index} of a write for ${label} has no assertion object. An insert has to carry the value being asserted along with how confident the writer is and where it came from, since all three are merged when a concurrent writer asserts the same value. Pass { value, confidence, sources }.`,
      );
    }
    const raw = assertion.value;
    if (typeof raw !== 'string') {
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${index} of a write for ${label} asserts a value of type ${typeof raw} rather than a string. Values are compared by their normalized text to decide whether two writers are asserting the same thing, and a non string has no defined normalization. Serialize the value to a string before asserting it.`,
      );
    }
    const valueKey = this.#normalizeValue(raw);
    if (valueKey === '') {
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${index} of a write for ${label} asserts ${JSON.stringify(raw)}, which normalizes to the empty string. An empty value is not a fact, and storing one would make the slot look populated to every later reader while carrying no information at all. If the point is that the value is unknown, retract the row instead, or assert an explicit sentinel that your readers understand.`,
      );
    }
    const confidence = assertion.confidence;
    if (typeof confidence !== 'number' || Number.isNaN(confidence)) {
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${index} of a write for ${label} has confidence ${String(confidence)}, which is not a number this store can compare. NaN in particular is dangerous here because every comparison against it is false, so a NaN confidence would lose every merge silently and leave the surviving row looking like a deliberate choice. Pass a real number between 0 and 1.`,
      );
    }
    if (confidence < 0 || confidence > 1) {
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${index} of a write for ${label} has confidence ${confidence}, which is outside the range 0 to 1 inclusive. Confidence is folded across concurrent writers by taking the maximum, so a value outside the range would let one writer dominate every other by arithmetic rather than by evidence. Rescale the score into 0 to 1 before asserting it.`,
      );
    }
    const rawSources = assertion.sources;
    if (rawSources !== undefined) {
      if (!Array.isArray(rawSources)) {
        throw new SlotError(
          'INVALID_WRITE',
          `Operation ${index} of a write for ${label} has sources of type ${typeof rawSources} rather than an array of strings. Sources are combined as a set when two writers assert the same value, and a non array has no defined union. Pass an array, or omit the field entirely.`,
        );
      }
      for (const source of rawSources) {
        if (typeof source !== 'string' || source.trim() === '') {
          throw new SlotError(
            'INVALID_WRITE',
            `Operation ${index} of a write for ${label} lists ${JSON.stringify(source)} among its sources. Every source has to be a non empty string, because sources are the only record of where an assertion came from and a blank entry survives the merge as a permanent unattributable citation. Remove it or replace it with a real identifier.`,
          );
        }
      }
    }
    return { value: raw, valueKey, confidence, sources: normalizeSources(rawSources) };
  }

  /**
   * Only used on the path where the basis matches the current version. There,
   * a retracted target is something the writer could see in its own snapshot, so
   * it is a caller bug rather than a conflict. On the stale path a retracted
   * target is reported as target-row-changed instead.
   */
  #assertTargetsLive(state: SlotState, prepared: readonly PreparedOp[], write: SlotWrite): void {
    for (const op of prepared) {
      if (op.kind === 'insert') continue;
      const row = state.rows.get(op.rowId);
      if (row === undefined || row.state === 'live') continue;
      throw new SlotError(
        'INVALID_WRITE',
        `Operation ${op.index} of a write for ${slotLabel(state.subject, state.predicate)} retracts row ${op.rowId}, which was already retracted at version ${String(row.retractedAtVersion)} by ${JSON.stringify(String(row.retractedBy))}. The write's basis is version ${write.basis.version}, which is the slot's current version, so that retraction was already visible in the snapshot this write was built from. Retracting it again would overwrite the recorded reason ${JSON.stringify(String(row.retractionReason))} with a newer one and lose why the value actually went away. Drop the operation, or target the row that is live now.`,
      );
    }
  }

  /**
   * Computes the resulting state without mutating anything, so a plan that turns
   * out to break arity can be reported instead of half applied.
   */
  #plan(
    state: SlotState,
    prepared: readonly PreparedOp[],
    writerId: string,
    nextVersion: number,
  ): CommitPlan {
    const rows = new Map(state.rows);
    const liveByKey = new Map(state.liveByKey);
    const inserted: string[] = [];
    const removed: string[] = [];
    const merged: string[] = [];
    const touchedRowIds: string[] = [];
    let allocated = 0;

    // Retractions run first so that a supersede can replace a value with itself:
    // the outgoing row leaves the live set before the incoming row claims the
    // same key, which is what makes a confidence refresh expressible at all.
    for (const op of prepared) {
      if (op.kind === 'insert') continue;
      const row = rows.get(op.rowId);
      if (row === undefined || row.state !== 'live') continue;
      const retractedRow = freezeRow({
        ...row,
        state: 'retracted',
        retractedAtVersion: nextVersion,
        retractedBy: writerId,
        retractionReason: op.reason,
      });
      rows.set(row.rowId, retractedRow);
      if (liveByKey.get(row.valueKey)?.rowId === row.rowId) {
        liveByKey.delete(row.valueKey);
        removed.push(row.valueKey);
      }
      touchedRowIds.push(row.rowId);
    }

    for (const op of prepared) {
      if (op.kind === 'retract') continue;
      const existing = liveByKey.get(op.valueKey);
      if (existing !== undefined) {
        // The value is already live and this write asserts it again. Folding is
        // the only option that preserves one live row per value, and it is the
        // same fold used when rebasing, so reinforcement and concurrent merge
        // cannot drift apart.
        const folded = foldAssertion(existing, {
          value: op.value,
          confidence: op.confidence,
          sources: op.sources,
        });
        rows.set(folded.rowId, folded);
        liveByKey.set(folded.valueKey, folded);
        merged.push(folded.valueKey);
        touchedRowIds.push(folded.rowId);
        continue;
      }
      allocated += 1;
      const rowId = `r${this.#rowSeq + allocated}`;
      const row = freezeRow({
        rowId,
        subject: state.subject,
        predicate: state.predicate,
        value: op.value,
        valueKey: op.valueKey,
        confidence: op.confidence,
        sources: op.sources,
        state: 'live',
        assertedAtVersion: nextVersion,
        assertedBy: writerId,
        retractedAtVersion: null,
        retractedBy: null,
        retractionReason: null,
      });
      rows.set(rowId, row);
      liveByKey.set(op.valueKey, row);
      inserted.push(op.valueKey);
      touchedRowIds.push(rowId);
    }

    const arityBroken =
      state.arity === 'single' && liveByKey.size > 1 ? canonicalOrder([...liveByKey.values()]).map((r) => r.valueKey) : null;

    return {
      rows,
      liveByKey,
      inserted,
      removed,
      merged,
      touchedRowIds,
      rowsAllocated: allocated,
      arityBroken,
    };
  }

  #apply(
    state: SlotState,
    write: SlotWrite,
    plan: CommitPlan,
    rebasedFrom: number | null,
  ): CommitResult {
    const fingerprintBefore = state.fingerprint;
    state.rows = plan.rows;
    state.liveByKey = plan.liveByKey;
    state.version += 1;
    state.fingerprint = fingerprintLive([...plan.liveByKey.values()]);
    this.#rowSeq += plan.rowsAllocated;

    state.journal.push(
      Object.freeze({
        version: state.version,
        writerId: write.writerId,
        fingerprintBefore,
        fingerprintAfter: state.fingerprint,
        touchedRowIds: Object.freeze([...plan.touchedRowIds]) as readonly string[],
        addedKeys: Object.freeze([...plan.inserted, ...plan.merged]) as readonly string[],
        removedKeys: Object.freeze([...plan.removed]) as readonly string[],
      }),
    );
    while (state.journal.length > this.#historyLimit) state.journal.shift();

    return {
      status: rebasedFrom === null ? 'applied' : 'merged',
      version: state.version,
      snapshot: this.#snapshot(state),
      inserted: Object.freeze([...plan.inserted]) as readonly string[],
      retracted: Object.freeze([...plan.removed]) as readonly string[],
      merged: Object.freeze([...plan.merged]) as readonly string[],
      rebasedFrom,
    };
  }

  #commitStale(state: SlotState, write: SlotWrite, prepared: readonly PreparedOp[]): CommitResult {
    const label = slotLabel(state.subject, state.predicate);
    const first = state.journal[0];
    const oldestReconstructible = first === undefined ? state.version : first.version - 1;

    if (write.basis.version < oldestReconstructible) {
      return conflictResult(state, write, [], [], [], [
        {
          opIndex: -1,
          reason: 'history-truncated',
          detail: `The write's basis is version ${write.basis.version} and this store retains only the last ${this.#historyLimit} commits per slot, which reach back to version ${oldestReconstructible}. Without those commits there is no way to tell whether the rows this write targets were changed in the meantime, and assuming they were not is exactly the assumption that resurrects a corrected value.`,
        },
      ]);
    }

    const entries = state.journal.filter((entry) => entry.version > write.basis.version);
    const oldest = entries[0];
    if (oldest !== undefined && oldest.fingerprintBefore !== write.basis.fingerprint) {
      throw new SlotError(
        'FOREIGN_SNAPSHOT',
        `A write for ${label} carries basis version ${write.basis.version} with live set digest ${write.basis.fingerprint}, but this store recorded digest ${oldest.fingerprintBefore} at that version. The snapshot did not come from this store, or the slot was mutated outside commit(). Rebasing a write onto a history it never branched from would apply a decision made about values that were never here. Re-read the slot with readSlot() and derive the write again.`,
      );
    }

    const delta = foldDelta(entries);
    const blocked = this.#blockedByDelta(state, prepared, delta, write);
    if (blocked.length > 0) {
      return conflictResult(state, write, delta.writers, addedOf(delta), removedOf(delta), blocked);
    }

    // Nothing this write touches was touched by the writes that landed, so the
    // write can be replayed on top of the current state rather than the state it
    // was derived from. Target liveness is already guaranteed here: any target
    // that is no longer live was reported as target-row-changed above. Arity is
    // rechecked against the merged result, because two individually legal
    // inserts can still be one too many.
    const plan = this.#plan(state, prepared, write.writerId, state.version + 1);
    if (plan.arityBroken !== null) {
      return conflictResult(state, write, delta.writers, addedOf(delta), removedOf(delta), [
        {
          opIndex: -1,
          reason: 'arity-would-break',
          detail: `Rebasing this write onto version ${state.version} would leave ${plan.arityBroken.length} live values (${plan.arityBroken.join(', ')}) in a single valued slot. Each write is individually legal against the version it was derived from, and together they are not. This store will not pick a winner by confidence or by arrival order, because neither writer ever chose between these values. Re-read the slot and derive again, superseding whatever is live now if the new value should replace it.`,
        },
      ]);
    }
    return this.#apply(state, write, plan, write.basis.version);
  }

  /**
   * The heart of the refusal. A stale write may only be rebased when every row
   * it targets was left alone by the writes that landed, and when none of the
   * values it inserts were retracted in the meantime.
   */
  #blockedByDelta(
    state: SlotState,
    prepared: readonly PreparedOp[],
    delta: Delta,
    write: SlotWrite,
  ): BlockedOp[] {
    const blocked: BlockedOp[] = [];
    for (const op of prepared) {
      if (op.kind !== 'insert') {
        const row = state.rows.get(op.rowId);
        if (delta.touchedRowIds.has(op.rowId) || row === undefined || row.state !== 'live') {
          blocked.push({
            opIndex: op.index,
            reason: 'target-row-changed',
            detail: `Row ${op.rowId} (value ${JSON.stringify(row?.value ?? 'unknown')}) changed between basis version ${write.basis.version} and current version ${state.version}: it is now ${row === undefined ? 'absent' : row.state}${row?.retractedBy ? ` after ${JSON.stringify(row.retractedBy)} retracted it because ${JSON.stringify(String(row.retractionReason))}` : ''}. This write retracts or supersedes that row, so the state it reasoned about is gone. Replaying the operation anyway would apply a conclusion drawn from a value somebody has already corrected.`,
          });
          continue;
        }
      }
      if (op.kind === 'insert' || op.kind === 'supersede') {
        if (delta.net.get(op.valueKey) === 'removed') {
          blocked.push({
            opIndex: op.index,
            reason: 'value-retracted-concurrently',
            detail: `Value ${JSON.stringify(op.value)} was live at basis version ${write.basis.version} and was retracted before version ${state.version} by ${delta.writers.map((w) => JSON.stringify(w)).join(', ')}. This write asserts it again from a basis that predates the retraction, so applying it would resurrect a value that was corrected after this writer read it. Re-read the slot and derive again, and abstain if the retraction removes the reason for asserting it.`,
          });
        }
      }
    }
    return blocked;
  }
}

function slotKey(subject: string, predicate: string): string {
  return `${JSON.stringify(subject)}\u0000${JSON.stringify(predicate)}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function assertIdentifier(value: string, field: 'subject' | 'predicate'): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SlotError(
      'INVALID_WRITE',
      `A slot ${field} must be a non empty string, and ${JSON.stringify(value)} is not. Subject and predicate together are the concurrency unit of this store, so an empty one would fold unrelated facts into a shared slot where they would appear to conflict with each other. Pass a stable identifier such as "person:42" for a subject and "employer" for a predicate.`,
    );
  }
}

function assertWriteShape(write: SlotWrite): void {
  if (typeof write !== 'object' || write === null) {
    throw new SlotError(
      'INVALID_WRITE',
      'commit() was called with something that is not a write object. A write has to carry the subject, the predicate, the writer id, the basis it was derived from and its operations, because the basis is the only evidence the store has that the writer looked at the slot before deciding. Build one with writeFrom(snapshot, writerId).',
    );
  }
  const basis = write.basis;
  if (
    typeof basis !== 'object' ||
    basis === null ||
    !Number.isInteger(basis.version) ||
    basis.version < 0 ||
    typeof basis.fingerprint !== 'string' ||
    basis.fingerprint === ''
  ) {
    throw new SlotError(
      'INVALID_WRITE',
      `A write for ${slotLabel(String(write.subject), String(write.predicate))} has no usable basis. The basis records the version and live set digest of the read this write was derived from, and without it the store cannot tell a write built on the current state from one built on a state that has since been corrected, which is the entire failure this module exists to prevent. Build the write with writeFrom(snapshot, writerId) so the basis is stamped from the snapshot.`,
    );
  }
  if (!Array.isArray(write.ops) || write.ops.length === 0) {
    throw new SlotError(
      'INVALID_WRITE',
      `A write for ${slotLabel(String(write.subject), String(write.predicate))} carries no operations. Committing it would still advance the slot version and make every other writer's basis stale for no reason at all. If the intent is to leave the slot alone, return abstain(reason) from the deriver instead of committing.`,
    );
  }
  if (typeof write.writerId !== 'string' || write.writerId.trim() === '') {
    throw new SlotError(
      'INVALID_WRITE',
      `A write for ${slotLabel(String(write.subject), String(write.predicate))} has no writerId. Conflicts are reported by naming the writers whose commits landed in between, so an anonymous commit makes every future conflict report on this slot unactionable. Pass a stable identifier to writeFrom().`,
    );
  }
  for (const op of write.ops as readonly SlotOp[]) {
    if (
      typeof op !== 'object' ||
      op === null ||
      (op.kind !== 'insert' && op.kind !== 'retract' && op.kind !== 'supersede')
    ) {
      throw new SlotError(
        'INVALID_WRITE',
        `A write for ${slotLabel(String(write.subject), String(write.predicate))} contains an operation of kind ${JSON.stringify((op as { kind?: unknown } | null)?.kind)}. The only operations a slot understands are "insert", "retract" and "supersede", because those are the three shapes whose interaction with a concurrent writer is defined. Use the builder methods on writeFrom() rather than assembling operations by hand.`,
      );
    }
  }
}

function foldDelta(entries: readonly JournalEntry[]): Delta {
  const touchedRowIds = new Set<string>();
  const net = new Map<string, 'added' | 'removed'>();
  const writers: string[] = [];
  for (const entry of entries) {
    for (const rowId of entry.touchedRowIds) touchedRowIds.add(rowId);
    // Removals are folded before additions within an entry so that a supersede
    // of a value with itself, which removes and re-adds the same key in one
    // commit, ends up recorded as present rather than as retracted.
    for (const key of entry.removedKeys) net.set(key, 'removed');
    for (const key of entry.addedKeys) net.set(key, 'added');
    if (!writers.includes(entry.writerId)) writers.push(entry.writerId);
  }
  return { touchedRowIds, net, writers };
}

function addedOf(delta: Delta): string[] {
  return [...delta.net.entries()].filter(([, v]) => v === 'added').map(([k]) => k).sort();
}

function removedOf(delta: Delta): string[] {
  return [...delta.net.entries()].filter(([, v]) => v === 'removed').map(([k]) => k).sort();
}

function conflictResult(
  state: SlotState,
  write: SlotWrite,
  writers: readonly string[],
  added: readonly string[],
  removed: readonly string[],
  blocked: readonly BlockedOp[],
): CommitResult {
  const reasons = [...new Set(blocked.map((b) => b.reason))] as ConflictReason[];
  const conflict: SlotConflict = Object.freeze({
    subject: state.subject,
    predicate: state.predicate,
    basisVersion: write.basis.version,
    currentVersion: state.version,
    concurrentWriters: Object.freeze([...writers]) as readonly string[],
    addedValues: Object.freeze([...added]) as readonly string[],
    removedValues: Object.freeze([...removed]) as readonly string[],
    blocked: Object.freeze(blocked.map((b) => Object.freeze(b))) as readonly BlockedOp[],
    message: `A write by ${JSON.stringify(write.writerId)} for ${slotLabel(state.subject, state.predicate)} was derived from version ${write.basis.version} and could not be rebased onto version ${state.version} (${reasons.join(', ')}). ${blocked.map((b) => b.detail).join(' ')} Re-read the slot and derive the write again from the fresh snapshot rather than replaying the one you already computed.`,
  });
  return Object.freeze({ status: 'conflict', conflict });
}

function arityViolationMessage(
  state: SlotState,
  keys: readonly string[],
  prepared: readonly PreparedOp[],
): string {
  const incumbents = canonicalOrder([...state.liveByKey.values()]);
  const incumbent = incumbents[0];
  const advice =
    incumbent === undefined
      ? 'Assert one value per commit, or declare the slot multi valued if it genuinely holds several.'
      : `Retract the incumbent row ${incumbent.rowId} in the same write, or express the change as supersede(${JSON.stringify(incumbent.rowId)}, assertion, reason) so the replacement and the retraction land in one commit and the slot is never briefly ambiguous.`;
  const asserted = prepared
    .filter((op) => op.kind !== 'retract')
    .map((op) => JSON.stringify(op.value))
    .join(', ');
  return `Committing this write would leave ${keys.length} live values (${keys.join(', ')}) in ${slotLabel(state.subject, state.predicate)}, which is declared single valued. The write asserts ${asserted} without withdrawing what is already there. A single valued slot holding two values has no defined answer, and resolving it later by taking the higher confidence would pick a winner that no writer ever chose, which is how a stale refresh at confidence 0.9 quietly beats a correct update at 0.75. ${advice}`;
}
