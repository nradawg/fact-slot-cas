import { createHash } from 'node:crypto';
import { SlotError } from './errors.js';
import type {
  Abstention,
  Assertion,
  FactRow,
  SlotOp,
  SlotSnapshot,
  SlotWrite,
} from './types.js';

export function slotLabel(subject: string, predicate: string): string {
  return `slot ${JSON.stringify(subject)} / ${JSON.stringify(predicate)}`;
}

/**
 * The default value identity. Two assertions that normalize to the same key are
 * the same value as far as the slot is concerned, so "Acme" and " acme " are one
 * live row rather than two, and a single valued slot does not quietly hold both.
 *
 * NFC first, because two strings that render identically but differ in Unicode
 * composition would otherwise occupy two rows and defeat the whole invariant.
 */
export function defaultNormalizeValue(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/**
 * Canonical order is by value key, never by confidence and never by insertion
 * time. Ordering by confidence would build a ranking into the read path, and a
 * ranking is exactly the thing that makes a broken single valued slot look like
 * it has an answer.
 */
export function canonicalOrder(rows: readonly FactRow[]): FactRow[] {
  return [...rows].sort((a, b) => (a.valueKey < b.valueKey ? -1 : a.valueKey > b.valueKey ? 1 : 0));
}

export function orderRetracted(rows: readonly FactRow[]): FactRow[] {
  return [...rows].sort((a, b) => {
    const av = a.retractedAtVersion ?? 0;
    const bv = b.retractedAtVersion ?? 0;
    if (av !== bv) return av - bv;
    return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;
  });
}

export function normalizeSources(sources: readonly string[] | undefined): string[] {
  if (sources === undefined) return [];
  return [...new Set(sources)].sort();
}

/** Sorted union, so that merging two writers' sources does not depend on order. */
export function unionSources(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].sort();
}

/**
 * The live set digest. It covers row identity and every field a writer could
 * have reasoned about, so a snapshot taken from a different store, or a slot
 * mutated out of band, fails to match even when the version number happens to
 * line up. The version number alone cannot catch that.
 */
export function fingerprintLive(rows: readonly FactRow[]): string {
  const FIELD = '\u0000';
  const ITEM = '\u0001';
  const ROW = '\u0002';
  const h = createHash('sha256');
  for (const row of canonicalOrder(rows)) {
    h.update(row.valueKey + FIELD);
    h.update(row.value + FIELD);
    h.update(row.rowId + FIELD);
    h.update(row.confidence.toFixed(6) + FIELD);
    h.update(row.sources.join(ITEM) + ROW);
  }
  return h.digest('hex').slice(0, 32);
}

/**
 * Fold a second assertion of an already live value into the row that holds it.
 *
 * Every rule here is commutative on purpose. Confidence takes the maximum, and
 * sources take a sorted union, so two concurrent writers asserting the same
 * value produce the same row content no matter which one commits first. The
 * display spelling is decided by confidence then lexicographic order for the
 * same reason: taking "whichever arrived last" would make the stored text
 * depend on scheduling.
 */
export function foldAssertion(
  existing: FactRow,
  incoming: { value: string; confidence: number; sources: readonly string[] },
): FactRow {
  const confidence = Math.max(existing.confidence, incoming.confidence);
  let value = existing.value;
  if (incoming.confidence > existing.confidence) {
    value = incoming.value;
  } else if (incoming.confidence === existing.confidence && incoming.value < existing.value) {
    value = incoming.value;
  }
  return freezeRow({
    ...existing,
    value,
    confidence,
    sources: unionSources(existing.sources, incoming.sources),
  });
}

export function freezeRow(row: FactRow): FactRow {
  return Object.freeze({ ...row, sources: Object.freeze([...row.sources]) as readonly string[] });
}

export function freezeSnapshot(snapshot: SlotSnapshot): SlotSnapshot {
  return Object.freeze({
    ...snapshot,
    live: Object.freeze(snapshot.live.map(freezeRow)) as readonly FactRow[],
    retracted: Object.freeze(snapshot.retracted.map(freezeRow)) as readonly FactRow[],
  });
}

/**
 * A deliberate decision not to write.
 *
 * The reason is required. An abstention with no reason is indistinguishable from
 * a deriver that fell off the end of a branch and returned nothing useful, and
 * the two need very different responses from whoever reads the result later.
 */
export function abstain(reason: string): Abstention {
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new SlotError(
      'INVALID_WRITE',
      'abstain() requires a non empty reason. An abstention that carries no reason cannot be told apart from a deriver that fell through a branch and returned nothing, and the two call for very different follow up. Pass a short sentence describing what the fresh read showed that made the change unnecessary or unsafe.',
    );
  }
  return Object.freeze({ kind: 'abstain', reason });
}

export function isAbstention(value: unknown): value is Abstention {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'abstain' &&
    typeof (value as { reason?: unknown }).reason === 'string'
  );
}

/**
 * Builds a write and stamps it with the basis of the snapshot it was built from.
 *
 * The stamping is the point. A write carries the version and digest of the read
 * it was derived from, so neither the store nor the retry loop has to trust a
 * caller's claim about how fresh its reasoning is. Hoisting a builder out of a
 * deriver and reusing it across attempts produces a write whose basis no longer
 * matches the snapshot it was handed, and that is caught rather than applied.
 */
export class SlotWriteBuilder {
  readonly #subject: string;
  readonly #predicate: string;
  readonly #writerId: string;
  readonly #basisVersion: number;
  readonly #basisFingerprint: string;
  readonly #ops: SlotOp[] = [];

  constructor(snapshot: SlotSnapshot, writerId: string) {
    if (typeof writerId !== 'string' || writerId.trim() === '') {
      throw new SlotError(
        'INVALID_WRITE',
        'writeFrom() requires a non empty writerId. Every committed write is recorded against its writer so that a later conflict can name who moved the slot underneath you, and an anonymous write makes that report useless. Pass a stable identifier for the session, job or agent performing the write.',
      );
    }
    this.#subject = snapshot.subject;
    this.#predicate = snapshot.predicate;
    this.#writerId = writerId;
    this.#basisVersion = snapshot.version;
    this.#basisFingerprint = snapshot.fingerprint;
  }

  insert(assertion: Assertion): this {
    this.#ops.push({ kind: 'insert', assertion });
    return this;
  }

  retract(rowId: string, reason: string): this {
    this.#ops.push({ kind: 'retract', rowId, reason });
    return this;
  }

  supersede(rowId: string, assertion: Assertion, reason: string): this {
    this.#ops.push({ kind: 'supersede', rowId, assertion, reason });
    return this;
  }

  build(): SlotWrite {
    if (this.#ops.length === 0) {
      throw new SlotError(
        'INVALID_WRITE',
        `A write for ${slotLabel(this.#subject, this.#predicate)} was built with no operations. An empty write would still consume a version and appear in the journal as a change, which would make every other writer's basis stale for no reason. If the intent is to leave the slot alone, return abstain(reason) instead of building a write.`,
      );
    }
    return Object.freeze({
      subject: this.#subject,
      predicate: this.#predicate,
      writerId: this.#writerId,
      basis: Object.freeze({ version: this.#basisVersion, fingerprint: this.#basisFingerprint }),
      ops: Object.freeze([...this.#ops]) as readonly SlotOp[],
    });
  }
}

export function writeFrom(snapshot: SlotSnapshot, writerId: string): SlotWriteBuilder {
  return new SlotWriteBuilder(snapshot, writerId);
}
