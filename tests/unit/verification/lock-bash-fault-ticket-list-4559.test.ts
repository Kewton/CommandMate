/**
 * #4559 PR-3b (redirect 8, the PM's ruling on the probe's 20 divergences): two bash divergences from the sync JS core,
 * fixed to answer as the JS does (not KNOWN_DIVERGENCE).
 *
 *  A. lock_take_ticket read the queue's listing through a pipe (`lock_ticket_names … | tail -n 1`), so a listing that
 *     failed (lock_ticket_names returns 1) read as an empty queue: ticket 1 was made and the same poll could become the
 *     head and take the lock. Design 4288 §2.8 (list-queue): "札が無いと読まない: その周回は先頭にならない（取らない）",
 *     and the JS `takeTicket` answers null. Fixed: the listing's status is taken outside the pipe; unknown — no ticket this
 *     poll. The one holder is kept by `mkdir <lock>` and the generation chain (the ticket is only the order), so before
 *     the fix two holders never met either; the rows below run that too (two bash at once, and another host's waiter).
 *     Named as the JS names it since PR-3a2 B (340a49f1e; redirect 9): the failed listing that lock_take_ticket saw is
 *     named by the caller (point list-queue, the queue, the errno) — never a second listing; contention only names nothing.
 *  C. A short write of the owner was named `owner-write` (design 4288 §2.8 keeps `owner-write-short` apart; so does JS).
 *
 * Every row runs the bash (verify-run.sh's lock section, as the bench's `vr` prelude) and the sync JS core on the same
 * scene with the same (point, k, errno), and compares the answer: acquired, the unknown named (point and errno), the
 * <lock> taken. Temporary roots only (os.tmpdir(), removed after each row); the real ~/.commandmate/locks is never named.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { bashErrno, errnoArmsMissing, LOCK_ERRNOS, sameUnknown } from './lock-bash-fault-rows-4559';
import { installBench, REPO, place, runBash, startBash, liveGroup, mkGen, mkBeacon, namedChain, jsonRec, HOST, type Place } from './lock-bash-generation-bench-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });
installBench();

type Core = typeof lockSync;
const core = lockSync as Core;

interface Answer {
  acquired: boolean;
  /** the first unknown named: `<point> <errno>`, or null */
  unknown: string | null;
}

const UNKNOWN_LINE = /machine-lock-unknown point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/;

/** bash: `lock_acquire x 0` under `fault` (CM_VERIFY_TEST_OBS_FAULT; `#k` counts in the place's pause dir). */
async function bashAcquire(p: Place, fault: string): Promise<Answer & { err: string }> {
  const r = await runBash('head', p, 'vr', 'lock_acquire x 0; echo "RC=$?"', fault ? { CM_VERIFY_TEST_OBS_FAULT: fault } : {});
  const u = UNKNOWN_LINE.exec(r.err);
  return { acquired: /RC=0\b/.test(r.out), unknown: u ? `${u[1]} ${u[2]}` : null, err: r.err };
}

/** JS: acquireMachineLockSync('x') on `root` with the (point, k) answering `code`. Released again when acquired. */
function jsAcquire(root: string, plan: { point: string; k: number; code: string } | null): Answer & { hits: Map<string, number> } {
  const hits = new Map<string, number>();
  const was = process.env.CM_VERIFY_LOCK_ROOT;
  process.env.CM_VERIFY_LOCK_ROOT = root;
  try {
    const r = core.acquireMachineLockSync('x', {
      root,
      timeoutMs: 0,
      pollMs: 10,
      warn: () => {},
      hooks: {
        fault: (point: string) => {
          const k = (hits.get(point) ?? 0) + 1;
          hits.set(point, k);
          return plan && plan.point === point && plan.k === k ? plan.code : undefined;
        },
      },
    });
    const out = { acquired: r.acquired, unknown: r.unknown ? `${r.unknown.point} ${r.unknown.code}` : null, hits };
    if (r.acquired) r.release();
    return out;
  } catch (err) {
    // the <lock>'s points of #4288 throw in the JS (B of the ruling): the point and errno are in the message
    const u = UNKNOWN_LINE.exec((err as Error).message);
    return { acquired: false, unknown: u ? `${u[1]} ${u[2]}` : `throws ${(err as NodeJS.ErrnoException).code}`, hits };
  } finally {
    if (was === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
    else process.env.CM_VERIFY_LOCK_ROOT = was;
  }
}

/** A second place for the JS (its own root), prepared by the same scene. */
function jsRoot(tag: string): string {
  return place(`${tag}-js`).root;
}

const ticketRec = (r: { pid: number; token: string; host?: string; done?: boolean }): string =>
  r.done
    ? JSON.stringify({ done: true, token: r.token, doneAt: Date.now() })
    : JSON.stringify({ pid: r.pid, host: r.host ?? HOST, token: r.token, createdAt: Date.now(), deadline: Date.now() + 600_000 });

type Scene = (root: string, holder: number) => void;
const SCENES: Record<string, Scene> = {
  fresh: () => {},
  // a live holder of another process (the JS's acquisition's shape): generation 1, its beacon, its ticket done
  'held by a live other': (root, holder) => {
    mkGen(namedChain({ root } as Place, 'x'), 1, { owner: jsonRec({ pid: holder, token: 'H', g: 1 }) });
    mkBeacon(path.join(root, 'x.lock'), jsonRec({ pid: holder, token: 'H', g: 1 }));
    fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
    fs.writeFileSync(path.join(root, 'x.queue', '000000000001'), ticketRec({ pid: holder, token: 'H', done: true }));
  },
  // a live waiter's ticket ahead (not done), nobody holding
  'a live waiter ahead': (root, holder) => {
    fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
    fs.writeFileSync(path.join(root, 'x.queue', '000000000001'), ticketRec({ pid: holder, token: 'W' }));
  },
  // another host's waiter ahead (it cannot be judged here: it waits for its deadline)
  "another host's waiter ahead": (root) => {
    fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
    fs.writeFileSync(path.join(root, 'x.queue', '000000000001'), ticketRec({ pid: 4242, token: 'O', host: 'another-host.invalid' }));
  },
};

/**
 * Working-only (redirect 9, item 2), emptied by the rebase onto PR-3a2 (#4796, 064cde77e; redirect 18): before it, the
 * JS listed the queue again on a ticket's failed listing and named nothing, and these rows checked that pre-B answer so
 * they went red once the JS named it. The JS now names the listing as the design (4288 §2.8 :280・:292) and bash does,
 * so every row compares bash with the JS. A row put back here is a divergence to report.
 */
const JS_BEFORE_PR3A2_B = 'JS takeTicket lists the queue again and names nothing (before PR-3a2 B, 340a49f1e); the rebase takes this out';
const WORKING_ONLY_DIVERGENCE = new Set<string>([]);

/** The design's answer for bash, and the JS's: equal, or (a working-only row) the JS's pre-B answer. */
function expectAsDesigned(row: string, bash: Answer, js: Answer, designed: Answer, jsBeforeB: Answer, err: string): void {
  expect(bash, `${row}: ${err}`).toEqual(designed);
  if (WORKING_ONLY_DIVERGENCE.has(row)) {
    expect(js, `${row}: ${JS_BEFORE_PR3A2_B} — the JS answers as the design now: take the row out of WORKING_ONLY_DIVERGENCE`).toEqual(jsBeforeB);
  } else {
    expect(bash, row).toEqual(js);
  }
}

async function both(tag: string, scene: string, plan: { point: string; k: number; code: string }): Promise<{ bash: Answer; js: Answer; err: string }> {
  const holder = scene === 'fresh' ? 0 : liveGroup();
  const p = place(tag);
  SCENES[scene](p.root, holder);
  const b = await bashAcquire(p, `${plan.point}#${plan.k}=${plan.code}`);
  const jroot = jsRoot(tag);
  SCENES[scene](jroot, holder);
  const j = jsAcquire(jroot, plan);
  return { bash: { acquired: b.acquired, unknown: b.unknown }, js: { acquired: j.acquired, unknown: j.unknown }, err: b.err };
}

describe('#4559 PR-3b A: a listing of the queue that failed is no queue read empty (lock_take_ticket, as JS takeTicket)', () => {
  for (const code of ['EIO', 'EINVAL']) {
    it(`fresh, list-queue#1=${code} (the ticket's first listing): bash answers as the JS — not acquired this poll`, async () => {
      const r = await both(`a-fresh-${code}`, 'fresh', { point: 'list-queue', k: 1, code });
      expectAsDesigned(`fresh list-queue#1=${code}`, r.bash, r.js, { acquired: false, unknown: `list-queue ${bashErrno(code)}` }, { acquired: false, unknown: null }, r.err);
    });
  }

  for (const scene of ['held by a live other', 'a live waiter ahead', "another host's waiter ahead"]) {
    it(`a ticket there already (${scene}), list-queue#1=EIO: bash answers as the JS, nobody acquires`, async () => {
      const r = await both(`a-${scene.replace(/[^a-z]+/g, '-')}`, scene, { point: 'list-queue', k: 1, code: 'EIO' });
      expectAsDesigned(`${scene} list-queue#1=EIO`, r.bash, r.js, { acquired: false, unknown: 'list-queue EIO' }, { acquired: false, unknown: null }, r.err);
    });
  }

  it("the head's judgement (a ticket held: list-queue#3, the listing after the ticket's two): not the head, not acquired, point and errno named — as the JS", async () => {
    const r = await both('a-head-judge', 'fresh', { point: 'list-queue', k: 3, code: 'EIO' });
    expect(r.bash, r.err).toEqual(r.js);
    expect(r.bash).toEqual({ acquired: false, unknown: 'list-queue EIO' });
  });

  it('D5 (lock_release_as_head → lock_wait_head, as the JS asHead), list-queue#1=EIO: not the head, the listing named', async () => {
    const p = place('a-d5');
    const b = await runBash(
      'head',
      p,
      'vr',
      'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 T; echo "R=$LRAH_RESULT"; echo "U=$LOCK_UNKNOWN"',
      {
        CM_VERIFY_TEST_OBS_FAULT: 'list-queue#1=EIO',
      },
    );
    const u = /U=point=([a-z-]+) path=\S+ errno=([A-Z]+)/.exec(b.out);
    const bash: Answer = { acquired: /R=released/.test(b.out), unknown: u ? `${u[1]} ${u[2]}` : null };
    const jroot = jsRoot('a-d5');
    const hits = new Map<string, number>();
    const jr = core.releaseAsHead(path.join(jroot, 'x.lock'), ['T'], {
      timeoutMs: 0,
      warn: () => {},
      hooks: {
        fault: (point: string) => {
          const k = (hits.get(point) ?? 0) + 1;
          hits.set(point, k);
          return point === 'list-queue' && k === 1 ? 'EIO' : undefined;
        },
      },
    }) as { result: string; unknown?: { point: string; code: string } };
    const js: Answer = { acquired: jr.result === 'released', unknown: jr.unknown ? `${jr.unknown.point} ${jr.unknown.code}` : null };
    expect(/R=not-head/.test(b.out), b.out + b.err).toBe(true);
    expectAsDesigned('D5 list-queue#1=EIO', bash, js, { acquired: false, unknown: 'list-queue EIO' }, { acquired: false, unknown: null }, b.err);
  });

  it("every LOCK_ERRNOS name has lock_errno_text's text and is read back by lock_errno_of (EINVAL, EROFS too: redirect 20)", () => {
    const src = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8');
    expect(LOCK_ERRNOS.has('EINVAL')).toBe(true);
    expect(LOCK_ERRNOS.has('EROFS')).toBe(true);
    expect(errnoArmsMissing(src)).toEqual([]);
    expect(bashErrno('EINVAL')).toBe('EINVAL');
    expect(bashErrno('ESTALE')).toBe('EUNKNOWN');
  });

  it('negative control: a copy whose lock_errno_text has no EINVAL is red, and EUNKNOWN for EINVAL is not the JS answer', () => {
    const src = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8');
    const copy = src.replace(/^\s+EINVAL\) echo "[^"]*";;\n/m, '');
    expect(copy).not.toBe(src);
    expect(errnoArmsMissing(copy)).toEqual(['EINVAL: no text']);
    expect(errnoArmsMissing(src.replace(/^(\s+)\*\[Ii\]nvalid\\ argument\*\) echo EINVAL;;\n/m, ''))).toEqual(['EINVAL: read back as EUNKNOWN']);
    expect(sameUnknown('list-queue EUNKNOWN', 'list-queue EINVAL')).toBe(false);
    expect(sameUnknown('list-queue EUNKNOWN', 'list-queue ESTALE')).toBe(true);
  });

  it('the exceptions name rows that are run (no stale exception)', () => {
    const rows = [
      ...['EIO', 'EINVAL'].map((c) => `fresh list-queue#1=${c}`),
      ...['held by a live other', 'a live waiter ahead', "another host's waiter ahead"].map((s) => `${s} list-queue#1=EIO`),
      'D5 list-queue#1=EIO',
    ];
    for (const x of WORKING_ONLY_DIVERGENCE) expect(rows, x).toContain(x);
  });

  it('negative control: no fault, fresh — both acquire (the fix leaves a readable queue as it was)', async () => {
    const p = place('a-control');
    const b = await bashAcquire(p, '');
    const j = jsAcquire(jsRoot('a-control'), null);
    expect({ acquired: b.acquired, unknown: b.unknown }, b.err).toEqual({ acquired: j.acquired, unknown: j.unknown });
    expect(b.acquired).toBe(true);
  });

  it('the garbage collection (lock_collect_garbage) removes nothing when the queue cannot be listed', async () => {
    const p = place('a-gc');
    const q = path.join(p.root, 'x.queue');
    fs.mkdirSync(q, { recursive: true });
    for (const n of ['000000000001', '000000000002', '000000000003']) fs.writeFileSync(path.join(q, n), ticketRec({ pid: 1, token: `D${n}`, done: true }));
    // the first listing fails, the second answers: a read of the max that failed must not let the max go
    await runBash('head', p, 'vr', 'lock_collect_garbage "$Q"', { Q: q, CM_VERIFY_TEST_OBS_FAULT: 'list-queue#1=EIO' });
    expect(
      fs
        .readdirSync(q)
        .filter((n) => /^\d{12}$/.test(n))
        .sort(),
    ).toEqual(['000000000001', '000000000002', '000000000003']);
    // negative control: listed, the used tickets below the max go and the max stays
    await runBash('head', p, 'vr', 'lock_collect_garbage "$Q"', { Q: q });
    expect(
      fs
        .readdirSync(q)
        .filter((n) => /^\d{12}$/.test(n))
        .sort(),
    ).toEqual(['000000000003']);
  });
});

/**
 * Never two holders at once, run for real: each shell, while it holds, puts a mark and looks for another's. One of the
 * two shells has its queue's first listing fail (list-queue#1=EIO, the pause dir of its own to count), the other none.
 */
const HOLD = `
i=0
while [ $i -lt "$ROUNDS" ]; do
  i=$((i+1))
  lock_acquire x 8 2>>"$M/err.$ME"
  if [ "$?" = 0 ]; then
    for o in "$M"/held.*; do [ -e "$o" ] && echo "OVERLAP $ME with $o"; done
    : > "$M/held.$ME"
    echo "HELD $ME $i"
    sleep 0.3
    for o in "$M"/held.*; do [ "$o" = "$M/held.$ME" ] || { [ -e "$o" ] && echo "OVERLAP $ME with $o"; }; done
    rm -f "$M/held.$ME"
    lock_release "$LOCK_PATH" "$LOCK_TOKEN" 2>>"$M/err.$ME"
  fi
done
echo "END $ME"
`;

async function race(p: Place, other: (Place['env'] & Record<string, string>) | null): Promise<{ out: string; overlaps: string[]; held: string[] }> {
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-fault-race-'));
  try {
    const pauseB = path.join(p.base, 'pause-b');
    fs.mkdirSync(pauseB, { recursive: true });
    const a = startBash('head', p, 'vr', HOLD, { M: marks, ME: 'A', ROUNDS: '3', CM_VERIFY_TEST_OBS_FAULT: 'list-queue#1=EIO' });
    const b = startBash('head', p, 'vr', HOLD, { M: marks, ME: 'B', ROUNDS: '3', CM_VERIFY_TEST_HANDOFF_DIR: pauseB, ...(other ?? {}) });
    await Promise.all([a.exited, b.exited]);
    const out = `${a.out()}${b.out()}`;
    return { out, overlaps: out.split('\n').filter((l) => l.startsWith('OVERLAP')), held: out.split('\n').filter((l) => l.startsWith('HELD')) };
  } finally {
    fs.rmSync(marks, { recursive: true, force: true });
  }
}

describe('#4559 PR-3b A: never two holders — two bash at once on one root and one name, one of them with its listing failing', () => {
  it('two shells, 3 rounds each: no overlap, and both get the lock', async () => {
    const p = place('a-race');
    const r = await race(p, null);
    expect(r.overlaps, r.out).toEqual([]);
    expect(
      r.held.some((l) => l.startsWith('HELD A')),
      r.out,
    ).toBe(true);
    expect(
      r.held.some((l) => l.startsWith('HELD B')),
      r.out,
    ).toBe(true);
  });

  it("with another host's waiter ahead (and the listing failing in one shell): no overlap — nobody passes the waiter", async () => {
    const p = place('a-race-other-host');
    SCENES["another host's waiter ahead"](p.root, 0);
    const r = await race(p, null);
    expect(r.overlaps, r.out).toEqual([]);
    expect(r.held, r.out).toEqual([]);
  });
});

describe('#4559 PR-3b C: a short write of the owner is named owner-write-short (design 4288 §2.8; as the JS)', () => {
  it('owner-write-short=EIO: bash names the point the JS names', async () => {
    const r = await both('c-short', 'fresh', { point: 'owner-write-short', k: 1, code: 'EIO' });
    expect(r.bash.unknown, r.err).toBe('owner-write-short EIO');
    expect(r.bash).toEqual(r.js);
    // the words of the line are kept (only the point's name changes)
    expect(r.err).toContain('machine-lock-owner-write-failed');
  });

  it('negative control: owner-write=EIO is still named owner-write (both)', async () => {
    const r = await both('c-write', 'fresh', { point: 'owner-write', k: 1, code: 'EIO' });
    expect(r.bash.unknown, r.err).toBe('owner-write EIO');
    expect(r.bash).toEqual(r.js);
  });
});
