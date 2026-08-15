import { RetryExhaustedError, SlotError, StaleDerivationError } from './errors.js';
import { isAbstention, slotLabel } from './slot.js';
import type {
  CommitResult,
  DeriveContext,
  Deriver,
  SlotConflict,
  SlotSnapshot,
  SlotWrite,
  TransactOptions,
  TransactResult,
} from './types.js';

/** The parts of a store this loop needs, kept structural so it stays testable. */
export interface TransactTarget {
  readSlot(subject: string, predicate: string): SlotSnapshot;
  commit(write: SlotWrite): CommitResult;
}

const DEFAULT_MAX_ATTEMPTS = 4;

/**
 * Read, derive, commit, and on conflict read again and derive again.
 *
 * The obvious retry loop is the second half of the bug this module exists to
 * prevent. Written the natural way it looks like this:
 *
 *     let write = buildWrite(store.readSlot(s, p));
 *     while (store.commit(write).status === 'conflict') {
 *       write = rebase(write, store.readSlot(s, p));   // same decision, newer basis
 *     }
 *
 * Every field of that write is the conclusion of reasoning done against the
 * first read. Restamping it with a fresh basis keeps the conclusion and throws
 * away the premise, so a supersede written because the value used to be Acme
 * gets reapplied to a slot where somebody has since retracted Acme and put Beta
 * in its place. The retraction is undone and nothing errors.
 *
 * So this loop does not accept a write. It accepts a deriver, calls it again on
 * every attempt with the snapshot that attempt actually read, and then checks
 * that the write it got back really was derived from that snapshot. A deriver
 * that caches its answer and hands the same write back is caught by the basis
 * check rather than silently committed.
 */
export function runTransaction(
  target: TransactTarget,
  subject: string,
  predicate: string,
  derive: Deriver,
  options: TransactOptions = {},
): TransactResult {
  if (typeof derive !== 'function') {
    throw new SlotError(
      'INVALID_WRITE',
      `transact() for ${slotLabel(subject, predicate)} was given a ${typeof derive} where a deriver function was expected. The argument has to be a function so that it can be called again with a fresh snapshot after a conflict, which is the only way a retry can notice that its premise stopped being true. Pass (snapshot, context) => writeFrom(snapshot, writerId)...build(), or (snapshot) => abstain(reason).`,
    );
  }
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new SlotError(
      'INVALID_WRITE',
      `maxAttempts must be an integer of at least 1, and ${String(maxAttempts)} is not. The loop needs at least one read and derivation to do anything at all, and a non integer bound would make the number of derivations a caller's deriver sees depend on floating point rounding. Pass a positive integer, or leave it unset for the default of ${DEFAULT_MAX_ATTEMPTS}.`,
    );
  }

  const conflicts: SlotConflict[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const snapshot = target.readSlot(subject, predicate);
    const context: DeriveContext = Object.freeze({
      attempt,
      previousConflict: conflicts.length === 0 ? null : (conflicts[conflicts.length - 1] ?? null),
      conflicts: Object.freeze([...conflicts]) as readonly SlotConflict[],
    });

    const derived = derive(snapshot, context);

    if (isAbstention(derived)) {
      return Object.freeze({
        status: 'abstained',
        reason: derived.reason,
        snapshot,
        attempts: attempt,
        conflicts: Object.freeze([...conflicts]) as readonly SlotConflict[],
      });
    }

    assertDerivedFrom(derived, snapshot, attempt);

    const result = target.commit(derived);
    if (result.status !== 'conflict') {
      return Object.freeze({
        status: result.status,
        version: result.version,
        snapshot: result.snapshot,
        inserted: result.inserted,
        retracted: result.retracted,
        merged: result.merged,
        rebasedFrom: result.rebasedFrom,
        attempts: attempt,
        conflicts: Object.freeze([...conflicts]) as readonly SlotConflict[],
      });
    }
    conflicts.push(result.conflict);
  }

  throw new RetryExhaustedError(
    `A transaction on ${slotLabel(subject, predicate)} conflicted on all ${maxAttempts} attempts and was not committed. Every attempt re-read the slot and derived again, so repeated conflicts mean either that other writers are committing to this slot faster than this loop can finish, or that the deriver keeps producing a write that collides with the same concurrent change and should be abstaining instead. The conflicts are on the thrown error as .conflicts, most recent last: ${conflicts.map((c) => c.message).join(' | ')}`,
    maxAttempts,
    Object.freeze([...conflicts]) as readonly SlotConflict[],
  );
}

/**
 * Verifies that a deriver actually used the snapshot it was handed.
 *
 * This is the check that turns a silent resurrection into a loud failure. A
 * write built on an older read is well formed and would commit cleanly once its
 * basis matched again, which is exactly why nothing downstream can catch it.
 */
function assertDerivedFrom(write: SlotWrite, snapshot: SlotSnapshot, attempt: number): void {
  if (typeof write !== 'object' || write === null || typeof write.basis !== 'object' || write.basis === null) {
    throw new SlotError(
      'INVALID_WRITE',
      `The deriver for ${slotLabel(snapshot.subject, snapshot.predicate)} returned something that is neither a write nor an abstention on attempt ${attempt}. A deriver has exactly two honest outcomes: a write built from the snapshot it was given, or abstain(reason) when the fresh read no longer supports the change. Returning undefined leaves the caller unable to tell "nothing to do" from "the deriver fell through a branch".`,
    );
  }
  if (write.subject !== snapshot.subject || write.predicate !== snapshot.predicate) {
    throw new SlotError(
      'INVALID_WRITE',
      `The deriver for ${slotLabel(snapshot.subject, snapshot.predicate)} returned a write addressed to ${slotLabel(write.subject, write.predicate)} on attempt ${attempt}. A transaction reads, derives and commits against one slot, and committing the returned write would apply it somewhere the loop never read and never re-reads on conflict. Build the write from the snapshot passed to the deriver with writeFrom(snapshot, writerId).`,
    );
  }
  if (write.basis.version === snapshot.version && write.basis.fingerprint === snapshot.fingerprint) {
    return;
  }
  throw new StaleDerivationError({
    message: `The deriver for ${slotLabel(snapshot.subject, snapshot.predicate)} returned a write whose basis is version ${write.basis.version} (digest ${write.basis.fingerprint}), but it was handed the snapshot at version ${snapshot.version} (digest ${snapshot.fingerprint}) on attempt ${attempt}. The loop re-read the slot precisely because the previous attempt conflicted, so a write built on the earlier read replays a decision whose premise may have been corrected in between: that is how a supersede written against a value somebody has since retracted gets reapplied and resurrects it, with no error anywhere. Build the write inside the deriver from the snapshot it is given, for example writeFrom(snapshot, writerId), and return abstain(reason) when the fresh snapshot no longer supports the change.`,
    attempt,
    handedVersion: snapshot.version,
    writeVersion: write.basis.version,
    write,
    snapshot,
  });
}
