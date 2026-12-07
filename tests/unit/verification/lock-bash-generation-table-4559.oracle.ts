/**
 * #4559 PR-3b: the oracle of the bash generation table (lock-bash-generation-table-4559.test.ts).
 *
 * What each row of the S table (S01–S44) and of the re-entry rows (R1–R5) must observe, for the bash of
 * this repository (`head`: verify-run.sh's lock section, scripts/lib/machine-lock.sh, scripts/uat/run-lock.sh,
 * scripts/agent-health/product/lib.sh) and for the copies before PR-3b (`pre`: tests/fixtures/machine-lock-legacy/
 * 7c8f5aa9b, the four files byte for byte — the positive control: the same scenario on the bash without the chain).
 * Written from the brief's S / R rows and the design (docs/design/machine-lock-generation-4559.md §3–§6), never
 * from the implementation: it imports nothing of src/ or scripts/.
 *
 * The Issue's words ↔ rows (brief §5):
 *   - 回収者は判定した世代にだけ効く・保有者は常に高々 1      → S09 S11 S12 S21 S22 S23 S25 S36 R3
 *   - 止まった回収者が次の保有者の錠を退かさない（直す前に赤） → S11 S12 S21 (head ≠ pre)
 *   - 旧い bash の写しとの混在の窓は §6.5 の行だけ             → S29 S38 S39 S40 S41 S35
 *   - CM_RUN_LOCK_GEN は入れない                               → S19 (the end writers; the env is scanned in the doc test)
 *   - 決定 1（§6.5 の 6 行 open・文を揃える）                  → S35
 */

export const IMPLS = ['head', 'pre'] as const;
export type Impl = (typeof IMPLS)[number];

export const ROW_IDS = [
  'S01', 'S02', 'S03', 'S04', 'S04b', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'S13', 'S14', 'S15',
  'S16', 'S17', 'S18', 'S19', 'S20', 'S21', 'S22', 'S23', 'S24', 'S25', 'S26', 'S27', 'S28', 'S29', 'S30', 'S31',
  'S32', 'S33', 'S34', 'S35', 'S36', 'S37', 'S38', 'S39', 'S40', 'S41', 'S42', 'S43', 'S44',
  'R1', 'R2', 'R3', 'R4', 'R5',
] as const;
export type RowId = (typeof ROW_IDS)[number];

/**
 * #4559 PR-3b (re-instruction 3): the contract's item IDs (lock-bash-generation-items-4559.json) each row covers — the
 * row's run observes the item and its mutation turns the row red. Keyed by RowId (a row taken out of ROW_IDS is a type error
 * here; the table checks every row of ROW_IDS has its run). An empty list: the row's items are covered by the rows of
 * machine-lock-generation-bash-4559 (the atoms this row runs as one, or does not tell apart). Matched by
 * lock-bash-generation-items-4559.test.ts.
 */
export const ROW_COVERS: Record<RowId, { covers: string[]; staticCovers?: string[] }> = {
  S01: { covers: ['S01.name-chain'] },
  S02: { covers: ['S02.by-path', 'I4'] },
  S03: { covers: ['S03.ascii-lower', 'I4'] },
  S04: { covers: ['S04.hash-same-as-js', 'S04b.no-newline', 'I4'] },
  S04b: { covers: [] },
  S05: { covers: ['S05.realpath-unknown', 'S05.no-realpath-command', 'I5'] },
  S06: { covers: ['S06.root-mkdir', 'I5'] },
  S07: { covers: ['S07.unknown-chain-no-progress', 'I5'] },
  S08: { covers: ['S08.read-max-10#', 'S08.write-10#', 'I8'] },
  S09: { covers: ['S09.end-next'] },
  S10: { covers: ['S10.mkdir-eexist'] },
  S11: { covers: ['S11.owner-link'] },
  S12: { covers: ['S12.postlist'] },
  S13: { covers: ['S13.postlist-unreadable'] },
  S14: { covers: [] },
  S15: { covers: ['S15.deadline', 'S15.end-link-eio', 'I6'] },
  S16: { covers: ['S16.json-g', 'S16.reserved-keys', 'I8'] },
  S17: { covers: ['S17.d12-all-records', 'I7'] },
  S18: { covers: ['S17.d12-all-records', 'S18.deferred-keep'] },
  S19: { covers: [] },
  S20: { covers: ['S20.end-tmp-per-try'] },
  S21: { covers: ['S21.own-release-own-n'] },
  S22: { covers: [] },
  S23: { covers: ['S23.dead-end-link'] },
  S24: { covers: [] },
  S25: { covers: ['S25.ownerless-grace'] },
  S26: { covers: ['S26.owner-failed-tomb'] },
  S27: { covers: ['S27.gc'] },
  S28: { covers: [] },
  S29: { covers: ['S29.beacon-mirror'] },
  S30: { covers: [] },
  S31: { covers: ['S31.release-once', 'I7'] },
  S32: { covers: ['S32.needs-head'] },
  S33: { covers: [] },
  S34: { covers: ['S34.lib-sh-kind'] },
  S35: { covers: ['S35.doc-6.5'] },
  S36: { covers: ['S36.one-chain', 'I4'] },
  S37: { covers: ['S37.d5', 'S37.release-as-head-self', 'S32.needs-head'] },
  S38: { covers: ['S38.a-no-reacquire'] },
  S39: { covers: ['S38.b-prev-beacon'] },
  S40: { covers: ['S38.c-m1-legacy-writer'] },
  S41: { covers: ['S38.d-d6-beacon', 'I13'] },
  S42: { covers: ['S38.e-d8-no-end'] },
  S43: { covers: ['S43.d7-wrapped-state'] },
  S44: { covers: ['S44.whitespace-root'] },
  R1: { covers: ['R1'] },
  R2: { covers: ['R2', 'S31.release-once'] },
  R3: { covers: [] },
  R4: { covers: ['R4'] },
  R5: { covers: ['R5', 'S37.release-held', 'S32.needs-head'] },
};

/** What a row observes (plain values only: compared with toStrictEqual). */
export type Obs = Record<string, unknown>;

const G = (n: number): string => `g${String(n).padStart(12, '0')}`;

/** The rows the pre copies are not run on, each with its reason. */
export const PRE_EXCLUDED: Partial<Record<RowId, string>> = {
  S35: 'the design document is one file (no copy of it before PR-3b is kept): its row is the document as it is',
};

/** The expectation of row `id` on implementation `impl`. */
export function bashGenOracle(id: RowId, impl: Impl): Obs {
  const head = impl === 'head';
  switch (id) {
    // C7 / §3: one lock, one chain — named under the root, by path elsewhere, ASCII lower case, JS's hash.
    case 'S01':
      return head ? { chain: 'named', gens: 1, ownerIsHolder: true } : { chain: 'none', gens: 0, ownerIsHolder: false };
    case 'S02':
      return head ? { chain: 'by-path', hashIsJs: true } : { chain: 'none', hashIsJs: false };
    case 'S03':
      return head ? { named: 'abc.gen', nonAscii: 'Éb.gen', byPathLower: true } : { named: null, nonAscii: null, byPathLower: false };
    case 'S04':
      return head ? { hashIsJs: true } : { hashIsJs: false };
    // S04b: no sha256 command → unknown (gen-hash), never a chain from an empty hash.
    case 'S04b':
      return head ? { rc: 1, named: 'gen-hash', byPathDirs: 0 } : { rc: 0, named: null, byPathDirs: 0 };
    // S05: a realpath that cannot be observed (injected, or no realpath command: fail closed) chooses no chain.
    case 'S05':
      return head
        ? { injected: { rc: 1, namesRoot: true }, noCommand: { rc: 1, named: 'gen-realpath' } }
        : { injected: { rc: 0, namesRoot: false }, noCommand: { rc: 0, named: null } };
    case 'S06':
      return head ? { rc: 1, named: 'gen-root-mkdir' } : { rc: 0, named: null };
    // S07 (C7-I3): the chain unknown — no take, no end, the beacon left; D5 deferred, D6 kept.
    case 'S07':
      return head
        ? { acquire: 1, beacon: false, d5: 'deferred', d5Beacon: true, d6: 'kept', d6Beacon: true }
        : { acquire: 0, beacon: true, d5: 'released', d5Beacon: false, d6: 'removed', d6Beacon: false };
    // S08 (C5): the largest by 10#, only ^g[0-9]{12}$ counted; the next name written in decimal.
    case 'S08':
      return head ? { gen: G(11) } : { gen: null };
    case 'S09':
      return head ? { openRc: 1, ended: G(2) } : { openRc: 0, ended: null };
    case 'S10':
      return head ? { rc: 0, gen: G(1), mkdirReached: 2 } : { rc: 0, gen: null, mkdirReached: 0 };
    case 'S11':
      return head ? { rc: 0, gen: G(2), g1end: 'dead' } : { rc: 0, gen: null, g1end: null };
    // S12: the own g1 withdrawn and, below the larger g2, collected (C1) — the next take met only g2 (busy).
    case 'S12':
      return head ? { rc: 1, gens: [G(2)] } : { rc: 0, gens: [] };
    case 'S13':
      return head ? { rc: 1, g1end: 'withdrawn', named: 'gen-postlist' } : { rc: 0, g1end: null, named: null };
    case 'S14':
      return head ? { rc: 1, g1end: 'withdrawn', named: 'gen-verify-owner' } : { rc: 0, g1end: null, named: null };
    // S15 / I6: every way out after mkdir g<N> ends it (the beacon's deadline: released; a signal: withdrawn).
    case 'S15':
      return head ? { deadline: 'released', signal: 'withdrawn', endFailNamed: true } : { deadline: null, signal: null, endFailNamed: false };
    // S16: g in the JSON and kv records; g and tomb reserved.
    case 'S16':
      return head ? { jsonG: true, kvG: true, reservedTomb: 'tomb', reservedG: 'g' } : { jsonG: false, kvG: false, reservedTomb: '', reservedG: '' };
    // S17: the beacon goes before the end (released).
    case 'S17':
      return head ? { beaconAtEnd: false, endAtEnd: false, end: 'released' } : { beaconAtEnd: null, endAtEnd: null, end: null };
    // S18 (review #21): a hand-off linked to the generation and not copied to the beacon keeps the holding while its group lives.
    case 'S18':
      return head ? { stage: 'mv', release: 1, beacon: true, end: null } : { stage: 'mv', release: 0, beacon: false, end: null };
    // S19: `end` is written by one function of the core only.
    case 'S19':
      return head ? { endWriters: ['lock_gen_write_end'] } : { endWriters: [] };
    case 'S20':
      return head
        ? { once: { rc: 0, end: 'released', endTmps: 2 }, always: { rc: 1, eagain: true } }
        : { once: { rc: 0, end: null, endTmps: 0 }, always: { rc: 0, eagain: false } };
    // S21: the holder ends its own N; D5 ends the largest generation holding the token (never the beacon's g).
    case 'S21':
      return head ? { g1end: 'released', g2end: null, d5: 'released', d5g2end: 'dead' } : { g1end: null, g2end: null, d5: 'released', d5g2end: null };
    case 'S22':
      return head ? { h2AliveRc: 1, allDead: G(2) } : { h2AliveRc: 0, allDead: null };
    case 'S23':
      return head ? { gen: G(2), g1end: 'dead' } : { gen: null, g1end: null };
    case 'S24':
      return head ? { rc: 1, named: 'gen-fields-read' } : { rc: 0, named: null };
    case 'S25':
      return head ? { old: G(2), oldTomb: true, youngRc: 1, tombAlive: G(2) } : { old: null, oldTomb: false, youngRc: 0, tombAlive: null };
    case 'S26':
      return head
        ? { rc: 1, tomb: true, end: 'withdrawn', named: 'gen-owner-link', absentRc: 1, absentTomb: false }
        : { rc: 0, tomb: false, end: null, named: null, absentRc: 0, absentTomb: false };
    case 'S27':
      return head ? { gens: [G(3), G(4)], oldTmp: false, newTmp: true } : { gens: [G(1), G(2), G(3)], oldTmp: true, newTmp: true };
    case 'S28':
      return head ? { first: '', second: '', h1: true, h2: true } : { first: '', second: 'token', h1: false, h2: false };
    case 'S29':
      return head ? { mirrored: true, handoffMirrored: true } : { mirrored: false, handoffMirrored: false };
    case 'S30':
      return head ? { ticketAtGen: true, ticketAfter: 'done' } : { ticketAtGen: null, ticketAfter: 'done' };
    // S31 / R2 (review #16): the mark is dropped once the end is there; a deferred end is tried again, alone.
    case 'S31':
      return head
        ? { first: 'deferred', beaconAfterFirst: false, second: 'released', third: 'none', end: 'released' }
        : { first: 'released', beaconAfterFirst: false, second: 'none', third: 'none', end: null };
    // S32: a hand-off to a live group: D12 defers (the group may be alive), nothing ended.
    case 'S32':
      return head ? { lrh: 'deferred', beacon: true, end: null, gens: 1 } : { lrh: 'deferred', beacon: true, end: null, gens: 0 };
    // S33: run-lock's held by is the generation's holder; the chain unknown — the beacon's.
    case 'S33':
      return head ? { label: 'L-gen', failLabel: 'L-beacon' } : { label: 'L-beacon', failLabel: 'L-beacon' };
    // S34: supervisor.lock's refusal names the generation's holder (pre: no chain, so it is taken).
    case 'S34':
      return head ? { kind: 'rec', label: 'sup-gen' } : { kind: '', label: '' };
    // S35 (human decision 1): §6.5's OLD-PUTBACK-OVERLAP says what OLD-W-* say, and the six rows have one state. The
    // state itself (open) changes with the doc test's MIXED_ROWS, outside PR-3b's scope: C3, waiting for the human's
    // approval (design §10 D-PR3b-3) — this row checks the one text and the one state, not which state.
    case 'S35':
      return { sameText: true, rows: ['OLD-PUTBACK-OVERLAP', 'OLD-W-APPEND', 'OLD-W-INODE', 'OLD-W-MV', 'OLD-W-RMRF', 'OLD-W-UNDO-CREATE'], oneState: true };
    // S36 (I4): bash, the sync JS and the TS copy choose one chain for one lock.
    case 'S36':
      return head ? { sameDir: true, jsBusy: true, jsAfter: 2 } : { sameDir: false, jsBusy: true, jsAfter: 2 };
    // S37: a subshell is never the caller (bash 3.2 has no BASHPID): its D5 leaves the parent's live holding.
    case 'S37':
      return head
        ? { sub: 'deferred', beacon: true, end: null, gens: 1, main: 'released', mainEnd: 'dead' }
        : { sub: 'deferred', beacon: true, end: null, gens: 0, main: 'released', mainEnd: null };
    // S38 (§6.1 (a)): the generation is kept across the polls that wait for the beacon.
    case 'S38':
      return head ? { gens: 1, end: 'released', legacyNamed: true } : { gens: 0, end: null, legacyNamed: false };
    // S39 (§6.1 (b)): a beacon of a generation not over is not taken out.
    case 'S39':
      return head ? { notOverRc: 1, overRc: 0 } : { notOverRc: 0, overRc: 0 };
    // S40 (M1): an older holder (no g) alive is named and waited for; dead, recovered by today's steps.
    case 'S40':
      return head ? { aliveNamed: true, aliveRc: 1, deadRc: 0 } : { aliveNamed: false, aliveRc: 1, deadRc: 0 };
    // S41 (§6.1 (d)): D6 takes a beacon with g out only when that generation is over.
    case 'S41':
      return head ? { open: 'kept', ended: 'removed' } : { open: 'removed', ended: 'removed' };
    // S42 (§6.1 (e)): D8's inheritor writes no end.
    case 'S42':
      return head ? { how: 'inherited', end: null } : { how: 'inherited', end: null };
    // S43: a generation's record goes through the wrapped lock_record_state (D7: a reused pid is gone).
    case 'S43':
      return head ? { gen: G(2) } : { gen: null };
    // S44: a blank CM_VERIFY_LOCK_ROOT is no root (trimmed, as JS's machineLockRootOf).
    case 'S44':
      return head ? { under: 'home' } : { under: 'none' };
    // R1: the child under CM_RUN_LOCK_TOKEN makes no generation.
    case 'R1':
      return head ? { how: 'inherited', gens: 1 } : { how: 'inherited', gens: 0 };
    // R2: lock_release_held twice (the call and the EXIT trap): one end.
    case 'R2':
      return head ? { first: 'released', second: 'none', endPuts: 1 } : { first: 'released', second: 'none', endPuts: 0 };
    // R3: after a withdrawal the next try takes a new N (the withdrawn g1 collected below g2, C1).
    case 'R3':
      return head ? { gen: G(3), gens: [G(2), G(3)] } : { gen: null, gens: [] };
    // R4: a second release after another taker's acquisition does nothing.
    case 'R4':
      return head ? { second: 'none', bHeld: true, bGenOpen: true } : { second: 'none', bHeld: true, bGenOpen: false };
    // R5: a release from a subshell is needs-head, nothing ended.
    case 'R5':
      return head ? { sub: 'needs-head', end: null, gens: 1 } : { sub: 'needs-head', end: null, gens: 0 };
    default:
      throw new Error(`no oracle for ${String(id)}`);
  }
}

/** The oracle in the table's form (one row of the axes row × impl), by name for defineTableTest (guards/table-oracle-independence). */
export const bashGenTableOracle = (r: Record<string, unknown>): Obs => bashGenOracle(r.row as RowId, r.impl as Impl);
