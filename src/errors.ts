import type { SlotConflict, SlotSnapshot, SlotWrite } from './types.js';

/**
 * Codes exist so a caller can branch on the kind of failure without matching on
 * message text. Messages are written for whoever is reading a stack trace with
 * no other context, which is why they are long: the interesting part of every
 * failure in this module is why the store refused, not that it refused.
 */
export type SlotErrorCode =
  | 'UNDECLARED_SLOT'
  | 'ARITY_REDECLARED'
  | 'INVALID_WRITE'
  | 'FOREIGN_SNAPSHOT'
  | 'ARITY_VIOLATION'
  | 'STALE_DERIVATION'
  | 'RETRY_EXHAUSTED'
  | 'AMBIGUOUS_RESOLVE'
  | 'INVARIANT';

export class SlotError extends Error {
  readonly code: SlotErrorCode;

  constructor(code: SlotErrorCode, message: string) {
    super(message);
    this.name = 'SlotError';
    this.code = code;
    // Restores the prototype chain when this file is downlevelled to ES5 by a
    // consumer's bundler, so `instanceof SlotError` keeps working for them.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a deriver handed to `transact` returns a write built on an older
 * read than the one it was just given. This is separated from INVALID_WRITE
 * because it is not a malformed write: it is a perfectly well formed write that
 * answers a question the store is no longer asking.
 */
export class StaleDerivationError extends SlotError {
  readonly attempt: number;
  readonly handedVersion: number;
  readonly writeVersion: number;
  readonly write: SlotWrite;
  readonly snapshot: SlotSnapshot;

  constructor(args: {
    message: string;
    attempt: number;
    handedVersion: number;
    writeVersion: number;
    write: SlotWrite;
    snapshot: SlotSnapshot;
  }) {
    super('STALE_DERIVATION', args.message);
    this.name = 'StaleDerivationError';
    this.attempt = args.attempt;
    this.handedVersion = args.handedVersion;
    this.writeVersion = args.writeVersion;
    this.write = args.write;
    this.snapshot = args.snapshot;
  }
}

/** Thrown when `transact` used up its attempts without committing or abstaining. */
export class RetryExhaustedError extends SlotError {
  readonly attempts: number;
  readonly conflicts: readonly SlotConflict[];

  constructor(message: string, attempts: number, conflicts: readonly SlotConflict[]) {
    super('RETRY_EXHAUSTED', message);
    this.name = 'RetryExhaustedError';
    this.attempts = attempts;
    this.conflicts = conflicts;
  }
}
