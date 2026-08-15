export { SlotStore } from './store.js';
export type { SlotStoreOptions } from './store.js';

export {
  abstain,
  canonicalOrder,
  defaultNormalizeValue,
  fingerprintLive,
  isAbstention,
  SlotWriteBuilder,
  slotLabel,
  writeFrom,
} from './slot.js';

export { runTransaction } from './transact.js';
export type { TransactTarget } from './transact.js';

export { RetryExhaustedError, SlotError, StaleDerivationError } from './errors.js';
export type { SlotErrorCode } from './errors.js';

export type {
  Abstention,
  Assertion,
  BlockedOp,
  CommitConflicted,
  CommitResult,
  CommitSuccess,
  ConflictReason,
  DeriveContext,
  Deriver,
  FactRow,
  InsertOp,
  JournalEntry,
  RetractOp,
  RowState,
  SlotArity,
  SlotBasis,
  SlotConflict,
  SlotOp,
  SlotSnapshot,
  SlotWrite,
  SupersedeOp,
  TransactAbstained,
  TransactCommitted,
  TransactOptions,
  TransactResult,
} from './types.js';
