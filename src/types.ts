/**
 * How many values a slot may hold live at one time.
 *
 * Arity is declared, never inferred. A slot that happens to hold one value today
 * tells you nothing about whether a second value is legal, and the difference is
 * exactly what decides whether two concurrent inserts are a merge or a conflict.
 */
export type SlotArity = 'single' | 'multi';

export type RowState = 'live' | 'retracted';

/**
 * One asserted value inside a slot.
 *
 * `rowId` is an allocation handle. It identifies a physical row so a writer can
 * say "retract the thing I read", and two writers who each insert a value hold
 * different rowIds. That is precisely why row level compare-and-set cannot see
 * their conflict, and why the version that matters here lives on the slot.
 *
 * `valueKey` is the identity that the store actually enforces: there is never
 * more than one live row per valueKey in a slot.
 */
export interface FactRow {
  readonly rowId: string;
  readonly subject: string;
  readonly predicate: string;
  /**
   * The value as a writer supplied it. When two writers assert the same
   * normalized value with different spellings, the surviving spelling is chosen
   * deterministically (higher confidence first, then lexicographically smallest)
   * so that the merged row does not depend on which writer committed first.
   */
  readonly value: string;
  readonly valueKey: string;
  readonly confidence: number;
  readonly sources: readonly string[];
  readonly state: RowState;
  readonly assertedAtVersion: number;
  readonly assertedBy: string;
  readonly retractedAtVersion: number | null;
  readonly retractedBy: string | null;
  readonly retractionReason: string | null;
}

/**
 * The result of a read. `version` and `fingerprint` together are the basis that
 * a write derived from this read must carry: `version` catches any commit that
 * landed in between, `fingerprint` catches a snapshot that did not come from
 * this store at all.
 */
export interface SlotSnapshot {
  readonly subject: string;
  readonly predicate: string;
  readonly arity: SlotArity;
  readonly version: number;
  readonly fingerprint: string;
  readonly live: readonly FactRow[];
  readonly retracted: readonly FactRow[];
}

export interface SlotBasis {
  readonly version: number;
  readonly fingerprint: string;
}

export interface Assertion {
  readonly value: string;
  readonly confidence: number;
  readonly sources?: readonly string[];
}

export interface InsertOp {
  readonly kind: 'insert';
  readonly assertion: Assertion;
}

export interface RetractOp {
  readonly kind: 'retract';
  readonly rowId: string;
  readonly reason: string;
}

/**
 * Retraction and insertion in one operation. This exists because the two halves
 * of "the value changed" must land together or not at all: a bare insert into a
 * single valued slot leaves two live values, and a bare retraction followed by a
 * separate insert leaves a window in which the slot is empty.
 */
export interface SupersedeOp {
  readonly kind: 'supersede';
  readonly rowId: string;
  readonly assertion: Assertion;
  readonly reason: string;
}

export type SlotOp = InsertOp | RetractOp | SupersedeOp;

export interface SlotWrite {
  readonly subject: string;
  readonly predicate: string;
  readonly writerId: string;
  readonly basis: SlotBasis;
  readonly ops: readonly SlotOp[];
}

export type ConflictReason =
  | 'target-row-changed'
  | 'value-retracted-concurrently'
  | 'arity-would-break'
  | 'history-truncated';

export interface BlockedOp {
  readonly opIndex: number;
  readonly reason: ConflictReason;
  readonly detail: string;
}

/**
 * A conflict is a returned value, not a thrown error, because it is an expected
 * outcome of optimistic concurrency rather than a bug. The fields say what moved
 * underneath the writer so that a deriver can decide whether its premise still
 * holds instead of blindly replaying.
 */
export interface SlotConflict {
  readonly subject: string;
  readonly predicate: string;
  readonly basisVersion: number;
  readonly currentVersion: number;
  readonly concurrentWriters: readonly string[];
  readonly addedValues: readonly string[];
  readonly removedValues: readonly string[];
  readonly blocked: readonly BlockedOp[];
  readonly message: string;
}

export interface CommitSuccess {
  readonly status: 'applied' | 'merged';
  readonly version: number;
  readonly snapshot: SlotSnapshot;
  /** Value keys that became live because of this write. */
  readonly inserted: readonly string[];
  /** Value keys that stopped being live because of this write. */
  readonly retracted: readonly string[];
  /** Value keys that were already live and absorbed this write's assertion. */
  readonly merged: readonly string[];
  /**
   * The basis version this write was rebased from when `status` is `merged`,
   * and null when the write committed against the version it read.
   */
  readonly rebasedFrom: number | null;
}

export interface CommitConflicted {
  readonly status: 'conflict';
  readonly conflict: SlotConflict;
}

export type CommitResult = CommitSuccess | CommitConflicted;

/** One committed write, kept so a stale write can be tested against what landed. */
export interface JournalEntry {
  readonly version: number;
  readonly writerId: string;
  readonly fingerprintBefore: string;
  readonly fingerprintAfter: string;
  readonly touchedRowIds: readonly string[];
  readonly addedKeys: readonly string[];
  readonly removedKeys: readonly string[];
}

/**
 * The deliberate decision not to write. Returned by a deriver when the fresh
 * read no longer supports the change it was going to make. This is a success,
 * not a failure, and it is the correct outcome for a supersede whose premise was
 * corrected by somebody else in between.
 */
export interface Abstention {
  readonly kind: 'abstain';
  readonly reason: string;
}

export interface DeriveContext {
  /** 1 on the first read, incremented on every re-read after a conflict. */
  readonly attempt: number;
  /** The conflict that caused this re-read, or null on the first attempt. */
  readonly previousConflict: SlotConflict | null;
  readonly conflicts: readonly SlotConflict[];
}

/**
 * Derives a write from a snapshot, or declines to write.
 *
 * The argument is the snapshot, not a precomputed write, and that is the entire
 * point of the signature. A retry that replays a write computed against an
 * earlier read reapplies a decision whose premise may have been corrected in
 * between, and the shape of this type is what makes re-deriving the default.
 */
export type Deriver = (snapshot: SlotSnapshot, context: DeriveContext) => SlotWrite | Abstention;

export interface TransactOptions {
  /** Reads and derivations allowed before the loop gives up. Defaults to 4. */
  readonly maxAttempts?: number;
}

export interface TransactCommitted {
  readonly status: 'applied' | 'merged';
  readonly version: number;
  readonly snapshot: SlotSnapshot;
  readonly inserted: readonly string[];
  readonly retracted: readonly string[];
  readonly merged: readonly string[];
  readonly rebasedFrom: number | null;
  readonly attempts: number;
  readonly conflicts: readonly SlotConflict[];
}

export interface TransactAbstained {
  readonly status: 'abstained';
  readonly reason: string;
  readonly snapshot: SlotSnapshot;
  readonly attempts: number;
  readonly conflicts: readonly SlotConflict[];
}

export type TransactResult = TransactCommitted | TransactAbstained;
