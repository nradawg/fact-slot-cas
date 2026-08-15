# fact-slot-cas

Optimistic concurrency for a fact store, with the version on the slot instead of on the row.

A slot is one subject and one predicate: `person:42` / `employer`. Every write carries the version and the live set digest of the read it was derived from, and the store compares that basis against the slot rather than against any individual row.

```ts
import { SlotStore, writeFrom, abstain } from 'fact-slot-cas';

const store = new SlotStore();
store.declareSlot('person:42', 'employer', 'single');
store.transact('person:42', 'employer', (snapshot) =>
  writeFrom(snapshot, 'hr-import').insert({ value: 'Acme', confidence: 0.75, sources: ['hr-export'] }).build(),
);

const result = store.transact('person:42', 'employer', (snapshot) => {
  const acme = snapshot.live.find((row) => row.valueKey === 'acme');
  if (acme === undefined) {
    // This write exists because the subject works at Acme. That is not true of
    // the snapshot in front of us, so there is nothing honest left to write.
    return abstain(`acme is not live in this slot as of version ${snapshot.version}`);
  }
  return writeFrom(snapshot, 'session-b')
    .supersede(acme.rowId, { value: 'Acme', confidence: 0.9, sources: ['press-release'] }, 'promotion confirmed')
    .build();
});

result.status; // 'applied' | 'merged' | 'abstained'
```

The deriver receives a snapshot and is called again with a fresh one after every conflict. That signature is the point, and the rest of this README is why.

## Both writers insert, so nothing on the row fires

Two sessions read `employer = Acme` at confidence 0.75. Both then write.

Session A learns the subject moved to Beta. It tombstones the Acme row and inserts a Beta row.
Session B learns of a promotion at Acme. It inserts a refreshed Acme row at confidence 0.9.

Every guard a row oriented store has is looking somewhere else:

- **A row version compare-and-set** fires on `UPDATE rows SET ... WHERE rowId = ? AND version = ?`. B never updates a row. It inserts one, with a row id nobody else holds.
- **An updated-at check** compares timestamps on a row the writer is modifying. B modifies nothing.
- **A unique constraint** on `(subject, predicate)` would help, but a fact store keeps tombstones, so the column set that is actually unique includes the row state and both rows are live.

Nothing conflicts, because the thing they conflict over is the slot, and neither writer touched it. The store ends with two live values in a single-valued slot, and retrieval resolves it by taking the highest confidence, so the answer is Acme at 0.9 and the correction to Beta is invisible.

The tests that would catch this do not exist by default. A single-writer test passes because there is no second writer. A two-writers-same-row test passes because when both writers do target the same row, row level compare-and-set works exactly as advertised. The failure needs two writers on one slot holding different row ids, which is the case nobody writes a test for. `test/conflict.test.ts` builds the row versioning store in `test/helpers.ts` and asserts that it ends up with `['Acme', 'Beta']` live and resolves to Acme, before asserting that this library does not.

Here the version is on the slot and it increments on any change to the live set, insertions included. B's basis is version 1, the slot is at version 2, and the write is refused with a conflict that names session A, the value that was removed and the value that was added.

## The retry loop is the second half of the bug

Detecting the conflict is not enough, because the obvious retry undoes the detection. Written the natural way it looks like this:

```ts
let write = buildWrite(store.readSlot(s, p));
while (store.commit(write).status === 'conflict') {
  write = rebase(write, store.readSlot(s, p)); // same decision, newer basis
}
```

Every field of that write is a conclusion drawn from the first read. Restamping it with a fresh basis keeps the conclusion and discards the premise. B's supersede exists because the subject worked at Acme; replayed against a slot where A has already retracted Acme and put Beta in its place, it resurrects Acme and reverses a correction. Nothing errors, the loop reports success, and the store is wrong.

So `transact` does not accept a write. It accepts a deriver, calls it again on every attempt with the snapshot that attempt actually read, and then checks that the write it got back really was derived from that snapshot. `writeFrom(snapshot, writerId)` stamps the basis from the snapshot, so a deriver that caches its answer and hands the same write back on the retry is caught by a version and digest comparison rather than committed:

> The deriver for slot "person:42" / "employer" returned a write whose basis is version 1 (digest 4f2a...), but it was handed the snapshot at version 2 (digest 91c0...) on attempt 2. The loop re-read the slot precisely because the previous attempt conflicted, so a write built on the earlier read replays a decision whose premise may have been corrected in between [...]

The honest outcome for session B is not a successful retry. It is `abstain(reason)`, which is a first-class result rather than an error: the promotion refreshes an Acme assertion, Acme is no longer in the slot, and there is nothing to refresh. `TransactResult` carries `status: 'abstained'` along with the reason and the conflicts that led there.

## Arity is declared, and retrieval never breaks a tie

`declareSlot` requires `'single'` or `'multi'` and will not infer it. The rows cannot tell you: a slot holding one value may be single-valued, or multi-valued and sparsely populated, and the difference is exactly what decides whether a second concurrent insert is a legal merge or a corruption.

Given arity, a single-valued slot is guaranteed at commit time to hold at most one live row. `resolve()` therefore contains no confidence comparison at all. There is no tie to break, because the state that would require breaking one is unreachable. A store that instead allows two live values and picks the higher confidence at read time has turned a write path bug into a plausible looking answer, which is how a stale refresh at 0.9 beats a correct update at 0.75.

The same rule applies to a write with a current basis. A bare `insert` into an occupied single-valued slot is refused with an error that tells you to use `supersede(rowId, assertion, reason)` instead, so the retraction and the replacement land in one commit and the slot is never briefly ambiguous.

## What a rebase is allowed to do

Refusing every stale write would be correct and useless. Two agents adding different languages to the same profile genuinely do not conflict, and forcing a re-derive on every one of them turns independent work into a queue. So `commit` has three outcomes, not two, and a stale write is rebased onto the current state when it is provably independent of what landed:

- **A targeted row was touched.** Refused (`target-row-changed`). The row this write retracts or supersedes is the state it reasoned about, and somebody else has already changed it.
- **An inserted value was retracted since the basis.** Refused (`value-retracted-concurrently`). This is the resurrection guard, and it is the one that catches session B's bare insert of Acme.
- **The result would break arity.** Refused (`arity-would-break`). Two inserts that are each legal against the version they were derived from can still be one too many together, and the store will not pick a winner by confidence or by arrival order, because neither writer ever chose between those values.
- **The basis predates retained history.** Refused (`history-truncated`). Without the journal entries there is no way to tell whether the targeted rows moved, and assuming they did not is the assumption that resurrects a corrected value.
- **Otherwise.** Rebased and committed with `status: 'merged'` and `rebasedFrom` set to the basis version.

Concurrent inserts of the same value fold into one row instead of producing two, and every rule in the fold is commutative so the result does not depend on which writer committed first: confidence takes the maximum, sources take a sorted union, and the surviving spelling is chosen by confidence and then lexicographically. The store holds at most one live row per normalized value in a slot, always.

## Known limitations

**Determinism covers content, not allocation.** Two orderings of the same concurrent writes produce identical live values, confidences and source sets. They do not produce identical `rowId` or `assertedAtVersion` values, because those record which commit allocated a row and in what order commits happened, which really did differ. Compare on `valueKey` and content when asserting order independence.

**This is an in-memory store with a synchronous API.** There is no persistence, no transaction across slots, and no locking. Two writes to two different slots that must agree with each other are outside what this models. Porting the design to a database means putting the version column on a slot table and taking a row lock on it, not on the fact rows.

**Retracted rows accumulate.** `historyLimit` truncates the journal used for rebasing, not the tombstones. A slot rewritten a million times keeps a million retracted rows and every read walks them to build `snapshot.retracted`. There is no compaction.

**Value identity is whatever `normalizeValue` returns.** The default trims, collapses whitespace, applies NFC and casefolds. It will not merge "Acme" with "Acme Corporation" and it will merge "IT" with "it". A normalizer that collapses too much silently merges distinct facts; one that collapses too little lets duplicates live in a slot that is supposed to hold one value. This is a domain decision and the module does not pretend to make it for you.

**Confidence is folded by maximum, which is not a probability.** Two independent sources at 0.6 stay at 0.6 rather than reinforcing to something higher. Max was chosen because it is commutative and therefore order independent, not because it is statistically right. If you need real evidence combination, keep the source list and compute over it yourself.

**A deriver with side effects can still fool the loop.** The basis check proves the write was built from the snapshot it was handed. It cannot prove the deriver's reasoning used that snapshot rather than a stale variable it closed over. The check catches the common shape of the bug, which is a cached write, and not every possible instance of it.

## Test

```bash
npm install
npm test   # 93 tests: slot level conflicts, resurrection, deterministic merge, retry discipline
```

`test/conflict.test.ts` runs the two-session scenario against a row versioning store first, so the failure this library is built around is asserted rather than described.

## License

MIT
