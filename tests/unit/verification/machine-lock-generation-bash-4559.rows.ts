/**
 * #4559 PR-3b (re-instruction 3): the rows of the bash generation chain that the S table (lock-bash-generation-table-4559)
 * does not make — the Issue's acceptance in bash (T2 / T4 / T6), the atoms of an S row the table runs as one, the
 * invariants — each with the contract's item IDs it covers (lock-bash-generation-items-4559.json). A row whose atom has a
 * mutation the table's row did not turn red carries its positive control: the same scenario on a mutated copy of the
 * script (written under the row's private directory) does the opposite.
 *
 * Run by machine-lock-generation-bash-4559.test.ts on the bench of lock-bash-generation-bench-4559 (private HOME,
 * CM_VERIFY_LOCK_ROOT, CM_RUN_LOCK_DIR, TMPDIR under os.tmpdir(); every bash and child group killed in afterEach).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { expect } from 'vitest';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import type { CoveredRow } from './lock-bash-generation-items-4559';
import * as tsCore from '../../../src/lib/verification/machine-lock-sync-core.generated';
import {
  ALIVE,
  DEAD_PIDS,
  G,
  HEAD,
  REPO,
  byPathChain,
  seamDeadPid,
  endOf,
  genOfToken,
  gensAt,
  jsonRec,
  adoptGroup,
  killStarted,
  kill0Shim,
  kvRec,
  liveGroup,
  mkBeacon,
  mkGen,
  namedChain,
  namedPoint,
  outVars,
  pathWithout,
  place,
  real,
  runBash,
  startBash,
  untilOr,
  type Place,
} from './lock-bash-generation-bench-4559';

const VR_ACQ = (name: string, budget = 0): string => `lock_acquire ${name} ${budget}; echo "rc=$?"; echo "TOKEN=$LOCK_TOKEN"`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The generation the token holds open (its owner, no `end`; the last such). */
const liveGenOf = (genDir: string, token: string): string | null =>
  gensAt(genDir).filter((g) => g.owner !== null && g.end === null && g.owner.includes(`"token":"${token}"`)).pop()?.name ?? null;
const endText = (genDir: string, n: number): string | null => {
  const f = path.join(genDir, G(n), 'end');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
};

const VR_SOURCE = (): string => fs.readFileSync(HEAD.vr, 'utf8');

/** A copy of verify-run.sh with `edit` applied, under the row's directory (the mutation must change the text). */
function mutantVr(p: Place, tag: string, edit: (s: string) => string): string {
  const src = VR_SOURCE();
  const out = edit(src);
  if (out === src) throw new Error(`the mutation ${tag} changed nothing`);
  const file = path.join(p.base, `verify-run.${tag}.sh`);
  fs.writeFileSync(file, out);
  return file;
}

/** With CM_VERIFY_LOCK_ROOT set to `root` for the call (the JS core reads the env root). */
function withEnvRoot<T>(root: string, fn: () => T): T {
  const saved = { has: 'CM_VERIFY_LOCK_ROOT' in process.env, v: process.env.CM_VERIFY_LOCK_ROOT };
  process.env.CM_VERIFY_LOCK_ROOT = root;
  try {
    return fn();
  } finally {
    if (saved.has) process.env.CM_VERIFY_LOCK_ROOT = saved.v;
    else delete process.env.CM_VERIFY_LOCK_ROOT;
  }
}

/** The chains under a root: the named ones and the by-path ones (the `.gen` directories). */
function chainsUnder(root: string): string[] {
  const named = fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.endsWith('.gen')) : [];
  const bp = path.join(root, 'by-path');
  const byPath = fs.existsSync(bp) ? fs.readdirSync(bp).filter((n) => n.endsWith('.gen')).map((n) => `by-path/${n}`) : [];
  return [...named, ...byPath].sort();
}

// ------------------------------------------------------------------------------------------- C7: realpath's spelling

const LITERAL_COMPARE = (s: string): string => s.replace('if [ "$lgch_real" = "$LORP_PATH" ]; then LGC_DIR=', 'if [ "$lgch_parent" = "$LOCK_ROOT" ]; then LGC_DIR=');

/** The lock taken by bash under one spelling of the root and by the JS under another: one chain, the named one. */
async function oneChainAcrossSpellings(mutant: boolean): Promise<{ bash: string[]; after: string[]; jsBusy: boolean }> {
  const p = place(mutant ? 'alias-m' : 'alias');
  const alias = path.join(p.base, 'alias');
  fs.symlinkSync(p.root, alias);
  // bash: the env root is the alias, the lock spelled under the real root.
  const env: Record<string, string> = { CM_VERIFY_LOCK_ROOT: alias, L: path.join(real(p.root), 'x.lock') };
  if (mutant) env.CM_T_VR = mutantVr(p, 'literal', LITERAL_COMPARE);
  // the holder stays alive (its record's pid is this bash) until the JS has looked
  const r = startBash('head', p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"; while [ ! -e "$TMPDIR/done" ]; do sleep 0.1; done', env);
  expect(await untilOr(r, () => /rc=/.test(r.out()))).toBe(true);
  expect(outVars(r.out()).rc, r.err()).toBe('0');
  const bash = chainsUnder(real(p.root));
  // the JS: the env root real, the lock spelled under the alias — it must find bash's holding (busy), on the same chain.
  const jsBusy = withEnvRoot(real(p.root), () => {
    const t = lockSync.acquireMachineLockSync('x', { lockPath: path.join(alias, 'x.lock'), timeoutMs: 0 });
    if (t.acquired) t.release();
    return !t.acquired;
  });
  fs.writeFileSync(path.join(p.tmp, 'done'), '');
  await r.exited;
  return { bash, after: chainsUnder(real(p.root)), jsBusy };
}

/** A clock 200 s ahead (others' tickets past their deadline; every other process started that much earlier). */
const CLOCK_AHEAD = `eval "orig_$(declare -f lock_now_ms)"
lock_now_ms() { echo $(( $(orig_lock_now_ms) + 200000 )); }
eval "orig_$(declare -f lock_pid_start_ms)"
lock_pid_start_ms() { local s rc; s=$(orig_lock_pid_start_ms "$@"); rc=$?; [ -z "$s" ] || echo $(( s - 200000 )); return $rc; }`;

/** A JS taker (T4): takes x, marks its holding by mkdir INSIDE (an overlap is logged), releases. */
const JS_TAKER = `import fs from 'node:fs';
const m = await import(${JSON.stringify(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'))});
const t = m.acquireMachineLockSync('x', { lockPath: process.env.L, timeoutMs: 40000, pollMs: 20 });
if (!t.acquired) process.exit(3);
try { fs.mkdirSync(process.env.INSIDE); fs.appendFileSync(process.env.LOG, 'in js\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); fs.rmdirSync(process.env.INSIDE); }
catch { fs.appendFileSync(process.env.LOG, 'OVERLAP js\\n'); }
process.exit(t.release() === 'released' ? 0 : 4);`;

const beaconToken = (p: Place, name = 'x'): string | null => {
  const f = path.join(p.root, `${name}.lock`, 'owner');
  if (!fs.existsSync(f)) return null;
  const t = fs.readFileSync(f, 'utf8');
  return /"token":"([^"]+)"/.exec(t)?.[1] ?? /^token=(.*)$/m.exec(t)?.[1] ?? null;
};

/** g1 held by a dead holder (I9: dead by the KILL0 seam, and past pid_max for the JS), its record in the beacon. */
function deadHolderAt(p: Place): void {
  mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }) });
  mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }));
}

/** The judged generation's end goes to the largest at the resume instead (T2's mutation). */
const END_ON_MAX = (t: string): string => {
  const a = '    lock_gen_write_end "$1" dead\n    lgj_linked=$LGI_STATE';
  if (!t.includes(a)) throw new Error('END_ON_MAX: the judged end is not in verify-run.sh');
  return t.replace(a, '    lock_gen_list holder-relist; lock_gen_write_end "$LGL_MAX" dead\n    lgj_linked=$LGI_STATE');
};

/** g<n> ended: its `end` is there, or it was taken out by the garbage collection (C1: only an ended generation below the largest). */
const ended = (genDir: string, n: number): string | null => (fs.existsSync(path.join(genDir, G(n))) ? endOf(genDir, n) : 'ended(gc)');
const STOPPED_EXPECTED = { rcR: '1', g1end: 'ended', g2end: null, live: 'g000000000002', beacon: 'S', gens: ['g000000000002'], released: 'released' };

/**
 * T2 / T6: D (dead) holds g1; the bash recoverer R judges it dead and stops (pause:holder-judged); the successor (JS or
 * bash, its clock ahead so R's ticket is retired) judges g1 itself, ends it, takes g2 and the beacon; R resumes — only
 * g1 is ended, g2 stays open, the successor alone holds.
 */
async function stoppedRecoverer(tag: string, successor: 'js' | 'bash', mutant: boolean) {
  const p = place(tag);
  const chain = namedChain(p, 'x');
  deadHolderAt(p);
  const env: Record<string, string> = { CM_VERIFY_TEST_HANDOFF: 'pause:holder-judged#1' };
  if (mutant) env.CM_T_VR = mutantVr(p, 'end-on-max', END_ON_MAX);
  const r = startBash('head', p, 'vr', VR_ACQ('x', 1), env);
  expect(await untilOr(r, () => r.reached('holder-judged#1'))).toBe(true);
  let release: () => string;
  let token: string;
  if (successor === 'js') {
    const t = withEnvRoot(p.root, () =>
      lockSync.acquireMachineLockSync('x', { lockPath: path.join(p.root, 'x.lock'), timeoutMs: 3000, pollMs: 20, hooks: { now: () => Date.now() + 200_000, startOf: () => 0 } }),
    );
    expect(t.acquired).toBe(true);
    token = (t as unknown as { token: string }).token;
    release = () => t.release();
  } else {
    const s = startBash('head', p, 'vr', `${CLOCK_AHEAD}\n${VR_ACQ('x', 3)}; while [ ! -e "$TMPDIR/release-s" ]; do sleep 0.1; done; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "R=$?"`, { CM_VERIFY_TEST_HANDOFF: '' });
    expect(await untilOr(s, () => /TOKEN=/.test(s.out()))).toBe(true);
    expect(outVars(s.out()).rc, s.err()).toBe('0');
    token = outVars(s.out()).TOKEN;
    let done = '';
    release = () => done;
    const finish = async (): Promise<void> => {
      fs.writeFileSync(path.join(p.tmp, 'release-s'), '');
      await s.exited;
      done = endOf(chain, 2) ?? '';
    };
    r.go('holder-judged#1');
    await r.exited;
    const seen = observe(r, token);
    await finish();
    return { ...seen, released: release() };
  }
  r.go('holder-judged#1');
  await r.exited;
  const seen = observe(r, token);
  return { ...seen, released: release() };

  function observe(b: { out: () => string }, tk: string) {
    return {
      rcR: outVars(b.out()).rc,
      g1end: ended(chain, 1) === 'dead' || ended(chain, 1) === 'ended(gc)' ? 'ended' : ended(chain, 1),
      g2end: endOf(chain, 2),
      live: liveGenOf(chain, tk),
      beacon: beaconToken(p) === tk ? 'S' : beaconToken(p),
      gens: gensAt(chain).map((g) => g.name).filter((n) => n !== G(1)),
    };
  }
}

/** The scripts the re-instruction 4 rows run: this tree's, or the mutant copies a run names (one mutant at a time). */
const CUR = (): Record<string, string> => {
  const vr = process.env.CM_T4559_MUT_VR || HEAD.vr;
  const ml = process.env.CM_T4559_MUT_ML || HEAD.ml;
  return { CM_T_VR: vr, CM_T_ML: ml, MACHINE_LOCK_VERIFY_RUN: vr };
};

// ------------------------------------------------------------------------------------------- the rows

export const BASH_GEN_ROWS: CoveredRow[] = [
  {
    id: 'C7/alias-spelling',
    covers: ['S01.realpath-private-var', 'S36.one-chain'],
    async run() {
      const head = await oneChainAcrossSpellings(false);
      expect(head).toEqual({ bash: ['x.gen'], after: ['x.gen'], jsBusy: true });
      // positive control: comparing the spellings (not realpath's) takes the by-path chain — a second chain for one lock
      const m = await oneChainAcrossSpellings(true);
      expect(m.bash.some((c) => c.startsWith('by-path/'))).toBe(true);
    },
  },
  {
    id: 'C7/private-var',
    covers: ['S01.realpath-private-var'],
    async run() {
      // macOS: os.tmpdir() is under /var, a symlink to /private/var — the root spelled /private/var/…, the lock /var/….
      const p = place('pvar');
      const realRoot = real(p.root);
      if (realRoot === p.root) return void expect(realRoot).toBe(p.root); // no symlink in the tmpdir here: the alias row covers it
      const r = await runBash('head', p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"', { CM_VERIFY_LOCK_ROOT: realRoot, L: path.join(p.root, 'x.lock') });
      expect(outVars(r.out).rc, r.err).toBe('0');
      expect(chainsUnder(realRoot)).toEqual(['x.gen']);
      const q = place('pvar-m');
      const m = await runBash('head', q, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"', {
        CM_VERIFY_LOCK_ROOT: real(q.root),
        L: path.join(q.root, 'x.lock'),
        CM_T_VR: mutantVr(q, 'literal', LITERAL_COMPARE),
      });
      expect(outVars(m.out).rc, m.err).toBe('0');
      expect(chainsUnder(real(q.root)).some((c) => c.startsWith('by-path/'))).toBe(true);
    },
  },
  {
    id: 'C7/case',
    covers: ['S01.realpath-case'],
    async run() {
      const p = place('case');
      const upper = path.join(p.base, 'LOCKS');
      const insensitive = fs.existsSync(upper);
      const lock = path.join(upper, 'x.lock');
      if (!insensitive) return void expect(fs.existsSync(upper)).toBe(false); // a case-sensitive FS: no second spelling of the root
      const r = await runBash('head', p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"', { L: lock });
      expect(outVars(r.out).rc, r.err).toBe('0');
      const js = withEnvRoot(p.root, () => lockSync.genDirOf(lock));
      const jsRel = path.relative(real(p.root), real(path.dirname(js)) === real(p.root) ? path.join(real(p.root), path.basename(js)) : js);
      expect(chainsUnder(real(p.root))).toEqual([jsRel.startsWith('by-path') ? jsRel : path.basename(js)]);
    },
  },
  {
    id: 'C7/relative-root',
    covers: ['S01.realpath-relative-root'],
    async run() {
      const p = place('rel');
      // cwd is p.tmp: the root `../locks` is p.root; the lock taken by name (LOCK_ROOT/x.lock, spelled relative)
      const r = await runBash('head', p, 'vr', 'lock_acquire x 0; echo "rc=$?"', { CM_VERIFY_LOCK_ROOT: '../locks' });
      expect(outVars(r.out).rc, r.err).toBe('0');
      // the JS with the same relative root from the same cwd
      const js = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `const m = await import(${JSON.stringify(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'))}); process.stdout.write(m.genDirOf('../locks/x.lock'))`],
        { cwd: p.tmp, env: { ...process.env, CM_VERIFY_LOCK_ROOT: '../locks' }, encoding: 'utf8' },
      );
      expect(js.status, js.stderr).toBe(0);
      expect(real(path.resolve(p.tmp, js.stdout))).toBe(real(namedChain(p, 'x')));
      expect(chainsUnder(real(p.root))).toEqual(['x.gen']);
      // positive control: the relative spelling compared as it is (with the parent's realpath) takes the by-path chain
      const q = place('rel-m');
      const m = await runBash('head', q, 'vr', 'lock_acquire x 0; echo "rc=$?"', {
        CM_VERIFY_LOCK_ROOT: '../locks',
        CM_T_VR: mutantVr(q, 'relative', (s) => s.replace('lock_obs_realpath gen-realpath "$LOCK_ROOT"\n', 'lock_obs_realpath gen-realpath "$LOCK_ROOT"; LORP_PATH=$LOCK_ROOT\n')),
      });
      expect(outVars(m.out).rc, m.err).toBe('0');
      expect(chainsUnder(real(q.root)).some((c) => c.startsWith('by-path/'))).toBe(true);
    },
  },

  // ----------------------------------------------------------------------------------------- S31: deferred keeps
  {
    id: 'S31/deferred-then-released',
    covers: ['S31.deferred-keep-mark', 'S18.deferred-keep'],
    async run() {
      const p = place('s31d');
      const r = await runBash(
        'head',
        p,
        'rl',
        `run_lock_acquire t $$ T0 || { echo "ACQ=no"; exit 0; }
set -m; /bin/sleep 30 & C=$!; set +m
run_lock_set_pid T0 $$ "$C" "$TMPDIR/go"; echo "SET=$?"
run_lock_release T0; echo "R1=$RUN_LOCK_RESULT"
[ -d "$CM_RUN_LOCK_DIR" ] && echo "LOCK1=yes"
kill -s KILL "$C"; wait "$C" 2>/dev/null
run_lock_release T0; echo "R2=$RUN_LOCK_RESULT"`,
      );
      const v = outVars(r.out);
      const chain = byPathChain(p, p.runLock);
      expect({ set: v.SET, r1: v.R1, lock1: v.LOCK1, r2: v.R2 }, r.err).toEqual({ set: '0', r1: 'deferred', lock1: 'yes', r2: 'released' });
      expect(fs.existsSync(p.runLock)).toBe(false);
      expect(endOf(chain, 1)).toBe('released');
    },
  },


  // ----------------------------------------------------------------------------------------- S04b: the hash command
  {
    id: 'S04b/order-and-shape',
    covers: ['S04b.cmd-order', 'S04b.32-lower-hex-else-unknown'],
    async run() {
      const realShasum = ['/usr/bin/shasum', '/usr/local/bin/shasum', '/opt/homebrew/bin/shasum'].find((f) => fs.existsSync(f));
      const realSha256 = ['/usr/bin/sha256sum', '/bin/sha256sum', '/usr/local/bin/sha256sum', '/opt/homebrew/bin/sha256sum'].find((f) => fs.existsSync(f));
      const goodSha256 = realSha256 ? `#!/bin/sh\nexec ${realSha256} "$@"\n` : `#!/bin/sh\nexec ${realShasum} -a 256\n`;
      const runWith = async (tag: string, shasum: string | null, sha256sum: string | null) => {
        const p = place(tag);
        const bin = pathWithout(p, ['shasum', 'sha256sum']);
        if (shasum !== null) fs.writeFileSync(path.join(bin, 'shasum'), shasum, { mode: 0o755 });
        if (sha256sum !== null) fs.writeFileSync(path.join(bin, 'sha256sum'), sha256sum, { mode: 0o755 });
        const lock = path.join(p.base, 'other', 'x.lock');
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        const r = await runBash('head', p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"', { L: lock, PATH: bin });
        return { rc: outVars(r.out).rc, named: namedPoint(r.err), gens: gensAt(byPathChain(p, lock)).length };
      };
      const garbage = '#!/bin/sh\ncat >/dev/null; echo "zz  -"\n';
      // shasum first: a shasum that answers garbage is unknown even with a good sha256sum behind it
      expect(await runWith('h-order', garbage, goodSha256)).toEqual({ rc: '1', named: 'gen-hash', gens: 0 });
      // sha256sum when there is no shasum: the chain is JS's
      expect(await runWith('h-second', null, goodSha256)).toEqual({ rc: '0', named: null, gens: 1 });
      // not 32 lower-case hex digits at the head: unknown (upper case; 31 digits)
      const upper = `#!/bin/sh\ncat >/dev/null; echo "${'AB'.repeat(32)}  -"\n`;
      const short = `#!/bin/sh\ncat >/dev/null; echo "${'a'.repeat(31)}  -"\n`;
      expect(await runWith('h-upper', upper, null)).toEqual({ rc: '1', named: 'gen-hash', gens: 0 });
      expect(await runWith('h-short', short, null)).toEqual({ rc: '1', named: 'gen-hash', gens: 0 });
    },
  },

  // ----------------------------------------------------------------------------------------- S14: the defences
  {
    id: 'S14/own-end-and-owner-text',
    covers: ['S14.defence'],
    async run() {
      const once = async (tag: string, plant: (g1: string) => void) => {
        const p = place(tag);
        const chain = namedChain(p, 'x');
        const b = startBash('head', p, 'vr', VR_ACQ('x', 3), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-postlist#1' });
        expect(await untilOr(b, () => b.reached('gen-postlist#1'))).toBe(true);
        plant(path.join(chain, G(1)));
        b.go('gen-postlist#1');
        await b.exited;
        return { rc: outVars(b.out()).rc, gen: liveGenOf(chain, outVars(b.out()).TOKEN), g1end: endOf(chain, 1) };
      };
      // an `end` on the own generation before the check: not held — the next generation is taken
      expect(await once('s14e', (g1) => fs.writeFileSync(path.join(g1, 'end'), 'dead Z\n'))).toEqual({ rc: '0', gen: G(2), g1end: 'dead' });
      // the own owner's text is not what this writer linked (ESTALE): given up (withdrawn), the next generation taken
      expect(
        await once('s14o', (g1) => {
          const f = path.join(g1, 'owner');
          const t = fs.readFileSync(f, 'utf8');
          fs.rmSync(f);
          fs.writeFileSync(f, t.replace('"acquiredAt":', '"acquiredAt":1,"x":'));
        }),
      ).toEqual({ rc: '0', gen: G(2), g1end: 'withdrawn' });
    },
  },

  // ----------------------------------------------------------------------------------------- S15 / I6: the exits after mkdir g<N>
  {
    id: 'S15/sigint',
    covers: ['S15.signal', 'I6'],
    async run() {
      const p = place('s15int');
      const chain = namedChain(p, 'x');
      const b = startBash('head', p, 'vr', `trap lock_cleanup_on_exit EXIT; trap 'exit 130' INT; ${VR_ACQ('x', 3)}`, { CM_VERIFY_TEST_HANDOFF: 'pause:gen-owner-linked' });
      expect(await untilOr(b, () => b.reached('gen-owner-linked'))).toBe(true);
      b.child.kill('SIGINT');
      expect(await b.exited).toBe(130);
      expect(endOf(chain, 1)).toBe('withdrawn');
    },
  },
  {
    id: 'S15/ticket-publish-fail',
    covers: ['S15.ticket-publish-fail', 'S15.acquire-return-paths', 'I6'],
    async run() {
      const p = place('s15tk');
      const chain = namedChain(p, 'x');
      const queue = path.join(p.root, 'x.queue');
      // a live holder of an older writer (no `g`): the acquisition takes g1 and waits for the beacon (M1)
      mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'L', v: null }));
      const b = startBash('head', p, 'vr', VR_ACQ('x', 6));
      try {
        expect(await untilOr(b, () => gensAt(chain).length === 1 && gensAt(chain)[0].owner !== null)).toBe(true);
        // its ticket is lost (done) and a new one cannot be published (the queue not writable)
        for (const t of fs.readdirSync(queue).filter((n) => /^\d{12}$/.test(n))) {
          const f = path.join(queue, t);
          const j = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
          fs.rmSync(f);
          fs.writeFileSync(f, `${JSON.stringify({ ...j, done: true })}\n`);
        }
        fs.chmodSync(queue, 0o555);
        await b.exited;
      } finally {
        fs.chmodSync(queue, 0o755);
      }
      expect(b.err()).toContain('cannot publish a ticket');
      expect(outVars(b.out()).rc).toBe('1');
      expect(endOf(chain, 1)).toBe('withdrawn');
    },
  },
  {
    id: 'S15/release-held-head',
    covers: ['S15.release-held-head', 'I6'],
    async run() {
      const p = place('s15rh');
      const chain = namedChain(p, 'k');
      const b = startBash(
        'head',
        p,
        'ml',
        `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"
trap 'lock_release_held "$L"; echo "R=$LRH_RESULT"; exit 0' USR1
lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 3`,
        { CM_VERIFY_TEST_HANDOFF: 'pause:gen-owner-linked' },
      );
      expect(await untilOr(b, () => b.reached('gen-owner-linked'))).toBe(true);
      b.child.kill('SIGUSR1');
      await b.exited;
      expect(endOf(chain, 1)).toBe('withdrawn');
    },
  },
  {
    id: 'S15/S37: a subshell cleanup in the middle of the acquisition',
    covers: ['S15.cleanup-trap', 'S37.stopped-acquire', 'I6'],
    async run() {
      const p = place('s15sub');
      const chain = namedChain(p, 'x');
      const b = startBash('head', p, 'vr', `trap '( lock_cleanup_on_exit ); : > "$TMPDIR/trapped"' USR1; ${VR_ACQ('x', 3)}`, { CM_VERIFY_TEST_HANDOFF: 'pause:gen-owner-linked' });
      expect(await untilOr(b, () => b.reached('gen-owner-linked'))).toBe(true);
      b.child.kill('SIGUSR1');
      expect(await untilOr(b, () => fs.existsSync(path.join(p.tmp, 'trapped')))).toBe(true);
      b.go('gen-owner-linked');
      await b.exited;
      // the parent's live generation has no `end` from the subshell: the parent holds g1
      expect({ rc: outVars(b.out()).rc, gen: genOfToken(chain, outVars(b.out()).TOKEN), g1end: endOf(chain, 1) }).toEqual({ rc: '0', gen: G(1), g1end: null });
    },
  },

  // ----------------------------------------------------------------------------------------- S16: the beacon's g read
  {
    id: 'S16/beacon-g-not-a-number',
    covers: ['S16.lob-g-same-read'],
    async run() {
      // a live beacon whose g is not a number: an older writer's record (named and waited for), not a generation's
      const p = place('s16x');
      mkBeacon(path.join(p.root, 'x.lock'), `${JSON.stringify({ pid: ALIVE, host: os.hostname(), token: 'B', acquiredAt: 0, v: 1, g: 'x' })}\n`);
      const r = await runBash('head', p, 'vr', VR_ACQ('x', 0));
      expect(outVars(r.out).rc).toBe('1');
      expect(r.err).toContain(`machine-lock-legacy-writer ${path.join(p.root, 'x.lock')}`);
      // a live beacon with a number g (its generation open, the same holder): waited for, not named an older writer
      const q = place('s16n');
      mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'B', g: 1 }) });
      mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'B', g: 1 }));
      const n = await runBash('head', q, 'vr', VR_ACQ('x', 0));
      expect(outVars(n.out).rc).toBe('1');
      expect(n.err).not.toContain('machine-lock-legacy-writer');
    },
  },


  // ----------------------------------------------------------------------------------------- T2 / T6 / I2: the stopped recoverer
  {
    id: 'T2/stopped-recoverer × JS successor',
    covers: ['T2.stopped-collector', 'T6.bash-recoverer', 'I2', 'I1', 'I9'],
    async run() {
      const head = await stoppedRecoverer('t2js', 'js', false);
      expect(head).toEqual(STOPPED_EXPECTED);
      // positive control (the item's mutation): the end goes to the largest generation at the resume — g2 is ended
      const m = await stoppedRecoverer('t2js-m', 'js', true);
      expect(m.g2end).not.toBeNull();
    },
  },
  {
    id: 'T6/stopped-recoverer × bash successor',
    covers: ['T6.bash-recoverer', 'T2.stopped-collector', 'I2', 'I1', 'I9'],
    async run() {
      const head = await stoppedRecoverer('t6sh', 'bash', false);
      expect(head).toEqual(STOPPED_EXPECTED);
      const m = await stoppedRecoverer('t6sh-m', 'bash', true);
      expect(m.g2end).not.toBeNull();
    },
  },
  {
    id: 'T2/SIGSTOP of the recoverer and of the holder',
    covers: ['T2.sigstop-resume', 'I1', 'I2'],
    async run() {
      // the recoverer stopped by SIGSTOP (after its judgement), the successor takes, SIGCONT: one holder
      const p = place('t2stop');
      const chain = namedChain(p, 'x');
      deadHolderAt(p);
      const r = startBash('head', p, 'vr', `${VR_ACQ('x', 1)}; echo "rcr=$?"`, { CM_VERIFY_TEST_HANDOFF: 'pause:holder-judged#1' });
      expect(await untilOr(r, () => r.reached('holder-judged#1'))).toBe(true);
      process.kill(r.child.pid!, 'SIGSTOP');
      r.go('holder-judged#1');
      const s = startBash('head', p, 'vr', `${CLOCK_AHEAD}\n${VR_ACQ('x', 3)}; while [ ! -e "$TMPDIR/release-s" ]; do sleep 0.1; done; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "R=$?"`, { CM_VERIFY_TEST_HANDOFF: '' });
      expect(await untilOr(s, () => /TOKEN=/.test(s.out()))).toBe(true);
      expect(outVars(s.out()).rc, s.err()).toBe('0');
      await sleep(300);
      process.kill(r.child.pid!, 'SIGCONT');
      await r.exited;
      const ts = outVars(s.out()).TOKEN;
      expect({ rc: outVars(r.out()).rc, g1: ['dead', 'ended(gc)'].includes(ended(chain, 1) ?? '') ? 'ended' : ended(chain, 1), g2: endOf(chain, 2), live: liveGenOf(chain, ts), beacon: beaconToken(p) }).toEqual({ rc: '1', g1: 'ended', g2: null, live: G(2), beacon: ts });
      fs.writeFileSync(path.join(p.tmp, 'release-s'), '');
      await s.exited;
      expect(endOf(chain, 2)).toBe('released');

      // the holder stopped by SIGSTOP: a stopped holder is alive — no one takes while it is stopped; resumed, it releases
      const q = place('t2hold');
      const qc = namedChain(q, 'x');
      const h = startBash('head', q, 'vr', `${VR_ACQ('x', 0)}; while [ ! -e "$TMPDIR/release-h" ]; do sleep 0.1; done; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "R=$?"`);
      expect(await untilOr(h, () => /TOKEN=/.test(h.out()))).toBe(true);
      process.kill(h.child.pid!, 'SIGSTOP');
      fs.writeFileSync(path.join(q.tmp, 'release-h'), '');
      const other = await runBash('head', q, 'vr', VR_ACQ('x', 1));
      expect(outVars(other.out).rc).toBe('1');
      process.kill(h.child.pid!, 'SIGCONT');
      await h.exited;
      expect({ r: outVars(h.out()).R, g1: endOf(qc, 1), gens: gensAt(qc).length }).toEqual({ r: '0', g1: 'released', gens: 1 });
    },
  },
  {
    id: 'T4/concurrent takers',
    covers: ['T4.concurrent-holders', 'I1'],
    timeoutMs: 120_000,
    async run() {
      // 4 bash and 2 JS take the same lock at once; each marks its holding by mkdir (an overlap fails it)
      const p = place('t4');
      const inside = path.join(p.tmp, 'inside');
      const log = path.join(p.tmp, 'log');
      const body = `${VR_ACQ('x', 40)}
if mkdir "$INSIDE" 2>/dev/null; then echo "in $$" >> "$LOG"; sleep 0.2; rmdir "$INSIDE"; else echo "OVERLAP $$" >> "$LOG"; fi
lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "R=$?"`;
      const env = { INSIDE: inside, LOG: log };
      const bashes = [0, 1, 2, 3].map(() => startBash('head', p, 'vr', body, env));
      const js = [0, 1].map(() =>
        spawn(process.execPath, ['--input-type=module', '-e', JS_TAKER], { env: { ...process.env, CM_VERIFY_LOCK_ROOT: p.root, HOME: p.home, INSIDE: inside, LOG: log, L: path.join(p.root, 'x.lock') }, stdio: 'ignore' }),
      );
      const jsExit = js.map((c) => new Promise<number | null>((res) => c.on('exit', (code) => res(code))));
      try {
        await Promise.all(bashes.map((b) => b.exited));
        expect(await Promise.all(jsExit)).toEqual([0, 0]);
      } finally {
        for (const c of js) c.kill('SIGKILL');
      }
      for (const b of bashes) expect(outVars(b.out()).rc, b.err()).toBe('0');
      const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
      expect(lines.filter((l) => l.startsWith('OVERLAP'))).toEqual([]);
      expect(lines.length).toBe(6);
      // every generation ended released, one per holding
      expect(gensAt(namedChain(p, 'x')).every((g) => g.end === 'released' || g.end === 'withdrawn')).toBe(true);
    },
  },


  // ----------------------------------------------------------------------------------------- S19: end, executed
  {
    id: 'S19/end-format-of-every-writer',
    covers: ['S19.end-single-writer-run', 'I7'],
    async run() {
      const shape = /^(released|dead|withdrawn) [A-Za-z0-9._-]+\n$/;
      const texts: Record<string, string | null> = {};
      // D5: the head ends the dead holding of the token
      const a = place('s19d5');
      const ac = namedChain(a, 'x');
      mkGen(ac, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }) });
      mkBeacon(path.join(a.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }));
      await runBash('head', a, 'vr', 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T');
      texts.d5 = endText(ac, 1);
      // D6: the guard ends the largest dead generation
      const b = place('s19d6');
      const bc = namedChain(b, 'x');
      mkGen(bc, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }) });
      mkBeacon(path.join(b.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }));
      await runBash('head', b, 'vr', 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2');
      texts.d6 = endText(bc, 1);
      // UAT's down (run_lock_release_as_head) after the handed child died
      const c = place('s19down');
      const up = await runBash('head', c, 'rl', `run_lock_acquire t $$ T0 || exit 0
set -m; /bin/sleep 30 & C=$!; set +m
run_lock_set_pid T0 "$C" "$C" "$TMPDIR/go"; echo "SET=$?"; echo "C=$C"
trap - EXIT; exit 0`);
      const child = Number(outVars(up.out).C);
      adoptGroup(child);
      expect(outVars(up.out).SET, up.err).toBe('0');
      try {
        process.kill(-child, 'SIGKILL');
      } catch {
        // gone
      }
      await sleep(200);
      const down = await runBash('head', c, 'rl', 'run_lock_release_as_head T0 T0-g' + child + '; echo "R=$RUN_LOCK_RESULT"');
      expect(outVars(down.out).R, down.err).toBe('released');
      texts.down = endText(byPathChain(c, c.runLock), 1);
      // the failure trap: an exit after mkdir g<N>
      const d = place('s19trap');
      await runBash('head', d, 'vr', `trap lock_cleanup_on_exit EXIT; lock_gen_seam() { [ "$1" = gen-owner-linked ] && exit 7; :; }; ${VR_ACQ('x', 1)}`);
      texts.trap = endText(namedChain(d, 'x'), 1);
      // machine-lock.sh: needs-head (the hand-off's child gone), then the release as the head
      const e = place('s19ml');
      const ml = await runBash(
        'head',
        e,
        'ml',
        `L="$CM_VERIFY_LOCK_ROOT/k.lock"; Q="$CM_VERIFY_LOCK_ROOT/k.queue"
lock_acquire_path "$L" "$Q" 0 || exit 0
T=$LOCK_TOKEN
/bin/sleep 30 & C=$!
lock_hand_off "$L" "$T" "$C" "$C"; echo "HO=$LHO_STAGE"
kill -s KILL "$C"; wait "$C" 2>/dev/null
lock_release_held "$L" "$T"; echo "H=$LRH_RESULT"
lock_release_as_head "$L" "$Q" 2 "$T" "$T-g$C"; echo "R=$LRAH_RESULT"`,
      );
      expect({ h: outVars(ml.out).H, r: outVars(ml.out).R }, ml.err).toEqual({ h: 'needs-head', r: 'released' });
      texts.mlNeedsHead = endText(namedChain(e, 'k'), 1);
      for (const [k, t] of Object.entries(texts)) expect(t, `${k}: ${JSON.stringify(t)}`).toMatch(shape);
      expect(Object.fromEntries(Object.entries(texts).map(([k, t]) => [k, (t ?? '').split(' ')[0]]))).toEqual({
        d5: 'dead',
        d6: 'dead',
        down: 'dead',
        trap: 'withdrawn',
        mlNeedsHead: 'dead',
      });
    },
  },

  // ----------------------------------------------------------------------------------------- S21: D5 / D6 / beacon-gen-end
  {
    id: 'S21/d5-the-largest-holding-of-the-token',
    covers: ['S21.d5-token-max'],
    async run() {
      // g2 the largest, its records another token's: D5 for T does not end it (not "the largest now")
      const p = place('s21tm');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }) });
      mkGen(chain, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 2 }) });
      mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }));
      await runBash('head', p, 'vr', 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"');
      expect(endOf(chain, 2)).toBeNull();
      // g2 the largest, a hand-off of T in it (owner.h1), the beacon's g 1: D5 ends g2 (not the beacon's g)
      const q = place('s21th');
      const qc = namedChain(q, 'x');
      mkGen(qc, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'P', g: 1 }), end: 'released P\n' });
      mkGen(qc, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 2 }), 'owner.h1': jsonRec({ pid: seamDeadPid(), token: 'T', g: 2 }) });
      mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }));
      const r = await runBash('head', q, 'vr', 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"');
      expect({ g2: endOf(qc, 2), r: outVars(r.out).R }, r.err).toEqual({ g2: 'dead', r: 'released' });
    },
  },
  {
    id: 'S21/d6-the-largest-of-any-token',
    covers: ['S21.d6-max-any-token'],
    async run() {
      const p = place('s21d6');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'dead O\n' });
      mkGen(chain, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'P', g: 2 }) });
      mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }));
      const r = await runBash('head', p, 'vr', 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2; echo "R=$LRO_RESULT"');
      expect(endOf(chain, 2), r.err).toBe('dead');
    },
  },
  {
    id: 'S21/d5-checks-the-beacon-generation-ended',
    covers: ['S21.beacon-gen-end'],
    async run() {
      const setup = (tag: string): Place => {
        const p = place(tag);
        const c = namedChain(p, 'x');
        mkGen(c, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'released O\n' });
        mkGen(c, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'T', g: 2 }) });
        mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 2 }));
        return p;
      };
      const body = 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"';
      const ok = await runBash('head', setup('s21bg'), 'vr', body);
      expect(outVars(ok.out).R, ok.err).toBe('released');
      // the check that the generation ended cannot observe: not released, named
      const bad = await runBash('head', setup('s21bgf'), 'vr', body, { CM_VERIFY_TEST_OBS_FAULT: 'beacon-gen-end=EIO' });
      expect(outVars(bad.out).R).toBe('deferred');
      expect(bad.err).toContain('point=beacon-gen-end errno=EIO');
    },
  },

  // ----------------------------------------------------------------------------------------- S22: the records to the first ENOENT
  {
    id: 'S22/records-to-the-first-ENOENT-and-the-relist',
    covers: ['S22.read-until-enoent'],
    async run() {
      // owner.h1 missing, owner.h2 alive: the reading stops at h1 (no readdir) — the holding is judged dead
      const p = place('s22gap');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }), 'owner.h2': jsonRec({ pid: ALIVE, token: 'D-g2', g: 1 }) });
      const a = await runBash('head', p, 'vr', VR_ACQ('x', 0));
      expect({ rc: outVars(a.out).rc, g1: ended(chain, 1) === null ? null : 'ended' }).toEqual({ rc: '0', g1: 'ended' });
      // all dead, then a hand-off h1 appears before the relist: it is read again, alive — not ended
      const q = place('s22relist');
      const qc = namedChain(q, 'x');
      mkGen(qc, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }) });
      const b = startBash('head', q, 'vr', VR_ACQ('x', 1), { CM_VERIFY_TEST_HANDOFF: 'pause:holder-judged#1' });
      expect(await untilOr(b, () => b.reached('holder-judged#1'))).toBe(true);
      fs.writeFileSync(path.join(qc, G(1), 'owner.h1'), jsonRec({ pid: ALIVE, token: 'D-g1', g: 1 }));
      b.go('holder-judged#1');
      await b.exited;
      expect({ rc: outVars(b.out()).rc, g1: endOf(qc, 1), gens: gensAt(qc).length }).toEqual({ rc: '1', g1: null, gens: 1 });
    },
  },

  // ----------------------------------------------------------------------------------------- S24: fields
  {
    id: 'S24/the-holder-shown-is-the-last-record',
    covers: ['S24.order'],
    async run() {
      // run-lock's held by: owner → the last hand-off (bash has no reader of `fields` for the holder shown — reported)
      const labelOf = (err: string): string => /label (L-[a-z0-9]+)/.exec(err)?.[1] ?? '';
      const once = async (tag: string, files: Record<string, string>) => {
        const p = place(tag);
        mkGen(byPathChain(p, p.runLock), 1, files);
        mkBeacon(p.runLock, kvRec({ pid: ALIVE, token: 'GT', label: 'L-beacon' }));
        const r = await runBash('head', p, 'rl', 'run_lock_acquire mine $$ tok; printf "ERR=%s\\n" "$RUN_LOCK_ERROR"');
        return labelOf(outVars(r.out).ERR ?? '');
      };
      const owner = kvRec({ pid: ALIVE, token: 'GT', label: 'L-owner', g: 1 });
      expect(await once('s24o', { owner })).toBe('L-owner');
      expect(await once('s24h', { owner, 'owner.h1': kvRec({ pid: ALIVE, token: 'GT-g1', label: 'L-h1', g: 1 }) })).toBe('L-h1');
      expect(
        await once('s24h2', {
          owner,
          'owner.h1': kvRec({ pid: ALIVE, token: 'GT-g1', label: 'L-h1', g: 1 }),
          'owner.h2': kvRec({ pid: ALIVE, token: 'GT-g2', label: 'L-h2', g: 1 }),
        }),
      ).toBe('L-h2');
    },
  },
  {
    id: 'S24/fields-bad-and-empty',
    covers: ['S24.fields-bad', 'S24.empty-object'],
    async run() {
      const once = async (tag: string, fields: string) => {
        const p = place(tag);
        const chain = namedChain(p, 'x');
        mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }), fields });
        const r = await runBash('head', p, 'vr', VR_ACQ('x', 0));
        // the JS on the same shape (a copy of the chain): taken or not
        const q = place(`${tag}-js`);
        mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }), fields });
        const t = withEnvRoot(q.root, () => lockSync.acquireMachineLockSync('x', { lockPath: path.join(q.root, 'x.lock'), timeoutMs: 0 }));
        const js = t.acquired;
        if (t.acquired) t.release();
        return { rc: outVars(r.out).rc, named: namedPoint(r.err), g1: endOf(chain, 1), js };
      };
      for (const bad of ['{bad', '{bad}', '{"a":}', '{"a":1,}']) {
        expect(await once(`s24b${bad.length}`, bad), bad).toEqual({ rc: '1', named: 'gen-fields-read', g1: null, js: false });
      }
      expect(await once('s24e', '{}')).toEqual({ rc: '0', named: null, g1: 'dead', js: true });
      expect(await once('s24f', '{"phase":"merge","n":1,"ok":true,"x":null}')).toEqual({ rc: '0', named: null, g1: 'dead', js: true });
    },
  },

  // ----------------------------------------------------------------------------------------- S26: the own tomb not written
  {
    id: 'S26/own-tomb-not-written-is-named',
    covers: ['S26.tomb-write-failed'],
    async run() {
      const p = place('s26tf');
      const chain = namedChain(p, 'x');
      const r = await runBash('head', p, 'vr', VR_ACQ('x', 0), { CM_VERIFY_TEST_OBS_FAULT: 'gen-owner-link=EIO tomb-link=EIO' });
      expect(outVars(r.out).rc).toBe('1');
      expect(r.err).toContain(`machine-lock-gen-tomb-failed ${path.join(chain, G(1))} point=tomb-link errno=EIO`);
      expect({ owner: gensAt(chain)[0]?.owner ?? null, end: endOf(chain, 1) }).toEqual({ owner: null, end: null });
      // positive control: without the line the failure is silent
      const q = place('s26tf-m');
      const m = await runBash('head', q, 'vr', VR_ACQ('x', 0), {
        CM_VERIFY_TEST_OBS_FAULT: 'gen-owner-link=EIO tomb-link=EIO',
        CM_T_VR: mutantVr(q, 'silent-tomb', (t) => t.replace(/\*\) echo "verify-run: machine-lock-gen-tomb-failed [^\n]*/, '*) :;;')),
      });
      expect(m.err).not.toContain('machine-lock-gen-tomb-failed');
    },
  },

  // ----------------------------------------------------------------------------------------- S28 / S30: orders
  {
    id: 'S28/hand-off-linked-before-the-child-starts',
    covers: ['S28.handoff-link-first'],
    async run() {
      const p = place('s28lf');
      const chain = byPathChain(p, p.runLock);
      const go = path.join(p.tmp, 'go');
      const b = startBash(
        'head',
        p,
        'rl',
        `run_lock_acquire t $$ T0 || exit 0
set -m; /bin/sleep 30 & C=$!; set +m; echo "C=$C"
run_lock_set_pid T0 "$C" "$C" "$TMPDIR/go"; echo "SET=$?"`,
        { CM_VERIFY_TEST_HANDOFF: 'pause:handoff-linked#1' },
      );
      expect(await untilOr(b, () => b.reached('handoff-linked#1'))).toBe(true);
      // I10: the child's group is the row's (stopped in afterEach however the row ends)
      await untilOr(b, () => outVars(b.out()).C !== undefined, 5000);
      adoptGroup(Number(outVars(b.out()).C));
      const atLink = { h1: fs.existsSync(path.join(chain, G(1), 'owner.h1')), go: fs.existsSync(go) };
      b.go('handoff-linked#1');
      await b.exited;
      expect(atLink).toEqual({ h1: true, go: false });
      expect({ set: outVars(b.out()).SET, go: fs.existsSync(go) }).toEqual({ set: '0', go: true });
    },
  },
  {
    id: 'S30/the-ticket-is-held-until-the-beacon',
    covers: ['S30.ticket-order'],
    async run() {
      const p = place('s30b');
      const queue = path.join(p.root, 'x.queue');
      const live = (): boolean =>
        fs.readdirSync(queue).filter((n) => /^\d{12}$/.test(n)).some((t) => !fs.readFileSync(path.join(queue, t), 'utf8').includes('"done":true'));
      const b = startBash('head', p, 'vr', VR_ACQ('x', 2), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-mkdir#1,pause:owner-linked' });
      expect(await untilOr(b, () => b.reached('gen-mkdir#1'))).toBe(true);
      const atGen = live();
      b.go('gen-mkdir#1');
      expect(await untilOr(b, () => b.reached('owner-linked'))).toBe(true);
      const atBeacon = live();
      b.go('owner-linked');
      await b.exited;
      expect({ atGen, atBeacon, after: live(), rc: outVars(b.out()).rc }).toEqual({ atGen: true, atBeacon: true, after: false, rc: '0' });
    },
  },

  // ----------------------------------------------------------------------------------------- S33: held by
  {
    id: 'S33/held-by-names-the-failed-point-and-VR-keeps-the-beacon',
    covers: ['S33.held-by-gen'],
    async run() {
      const beaconPid = liveGroup();
      const setup = (p: Place): void => {
        mkGen(byPathChain(p, p.runLock), 1, { owner: kvRec({ pid: ALIVE, token: 'GT', label: 'L-gen', g: 1 }) });
        mkBeacon(p.runLock, kvRec({ pid: beaconPid, token: 'BT', label: 'L-beacon' }));
      };
      const q = place('s33w');
      setup(q);
      const b = await runBash('head', q, 'rl', 'run_lock_acquire mine $$ tok; printf "ERR=%s\\n" "$RUN_LOCK_ERROR"', { CM_VERIFY_TEST_OBS_FAULT: 'gen-list=EIO' });
      expect(outVars(b.out).ERR ?? '').toContain('L-beacon');
      expect(b.err).toMatch(/gen-list/);
      // verify-run's own held by: the beacon's record
      const v = place('s33vr');
      mkGen(namedChain(v, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'GT', g: 1 }) });
      mkBeacon(path.join(v.root, 'x.lock'), jsonRec({ pid: beaconPid, token: 'GT', g: 1 }));
      const r = await runBash('head', v, 'vr', `${VR_ACQ('x', 0)}; printf "HB=%s\\n" "$LOCK_HELD_BY"`);
      expect(outVars(r.out).HB ?? '', r.err).toContain(`pid ${beaconPid}`);
    },
  },

  // ----------------------------------------------------------------------------------------- S44: an unset HOME
  {
    id: 'S44/home-unset-or-empty',
    covers: ['S44.home-unset'],
    async run() {
      // the roots only (no lock is taken: the passwd home's ~/.commandmate is never touched)
      const bashRoot = (vr: string, home: string | null): string => {
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', CM_T_VR: vr };
        if (home !== null) env.HOME = home;
        const r = spawnSync('/bin/bash', ['-c', `eval "$(sed -n '/^LOCK_ROOT=\\\${CM_VERIFY_LOCK_ROOT/,/^# How often a waiter/p' "$CM_T_VR")"; printf '%s' "$LOCK_ROOT"`], { env, encoding: 'utf8' });
        return r.stdout;
      };
      const jsRoot = (home: string | null): string => {
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
        const saved = process.env.HOME;
        if (home === null) delete process.env.HOME;
        else process.env.HOME = home;
        try {
          return lockSync.machineLockRootOf(env);
        } finally {
          process.env.HOME = saved;
        }
      };
      const tsRoot = (home: string | null): string => {
        const saved = process.env.HOME;
        if (home === null) delete process.env.HOME;
        else process.env.HOME = home;
        try {
          return tsCore.machineLockRootOf({ NODE_ENV: 'test' });
        } finally {
          process.env.HOME = saved;
        }
      };
      for (const home of [null, '']) {
        const b = bashRoot(HEAD.vr, home);
        expect(b, `HOME=${home === null ? 'unset' : 'empty'}`).toMatch(/(^|\/)\.commandmate\/locks$/);
        expect([b, b]).toEqual([jsRoot(home), tsRoot(home)]);
      }
      // positive control: an unset HOME dropped to /tmp is another root
      const p = place('s44m');
      const m = mutantVr(p, 'home-tmp', (t) => t.replace('    LOCK_ROOT=~\n', '    LOCK_ROOT=/tmp\n'));
      expect(bashRoot(m, null)).not.toBe(jsRoot(null));
      const e = mutantVr(p, 'home-empty-tmp', (t) => t.replace('LOCK_ROOT="${HOME:+$HOME/}.commandmate/locks"', 'LOCK_ROOT="${HOME:-/tmp}/.commandmate/locks"'));
      expect(bashRoot(e, '')).not.toBe(jsRoot(''));
    },
  },

  // ----------------------------------------------------------------------------------------- R3: the round entered again
  {
    id: 'R3/the-previous-N-is-withdrawn-before-the-new',
    covers: ['R3'],
    async run() {
      const p = place('r3w');
      const chain = namedChain(p, 'x');
      const b = startBash('head', p, 'vr', VR_ACQ('x', 2), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-postlist#1,pause:gen-list#3' });
      expect(await untilOr(b, () => b.reached('gen-postlist#1'))).toBe(true);
      mkGen(chain, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'E', g: 2 }), end: 'released E\n' });
      b.go('gen-postlist#1');
      expect(await untilOr(b, () => b.reached('gen-list#3'))).toBe(true);
      const before = endText(chain, 1);
      b.go('gen-list#3');
      await b.exited;
      const tk = outVars(b.out()).TOKEN;
      expect(before).toBe(`withdrawn ${tk}\n`);
      expect(liveGenOf(chain, tk)).toBe(G(3));
    },
  },

  // ----------------------------------------------------------------------------------------- S37: the subshell guards
  {
    id: 'S37/a-subshell-release-leaves-the-parent-generation',
    covers: ['S37.release-held'],
    async run() {
      const once = async (tag: string, notMine: boolean, env: Record<string, string> = {}) => {
        const p = place(tag);
        const chain = namedChain(p, 'k');
        const r = await runBash(
          'head',
          p,
          'ml',
          `L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0 || exit 0
${notMine ? `printf '%s\\n' '${jsonRec({ pid: ALIVE, token: 'Z', g: 1 }).trim()}' > "$TMPDIR/o"; mv -f "$TMPDIR/o" "$L/owner"` : ':'}
( lock_release_held "$L"; echo "SUB=$LRH_RESULT" )
echo "LOCK=$([ -d "$L" ] && echo yes)"`,
          env,
        );
        return { sub: outVars(r.out).SUB, lock: outVars(r.out).LOCK, g1: endOf(chain, 1), err: r.err };
      };
      // the record is this shell's: in a subshell needs-head (never "the caller"), the parent's generation open
      const h = await once('s37h', false);
      expect({ sub: h.sub, lock: h.lock, g1: h.g1 }, h.err).toEqual({ sub: 'needs-head', lock: 'yes', g1: null });
      // the <lock> is not this holder's (kept): D12 over the generation's own record — a subshell's is not its own
      expect((await once('s37k', true)).g1).toBeNull();
      // positive controls: each guard taken out ends the parent's generation from the subshell
      const q = place('s37h-m');
      const ml = path.join(q.base, 'machine-lock.no-subshell.sh');
      const mlText = fs.readFileSync(HEAD.ml, 'utf8');
      const guarded = '  if [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "$LOB_PID" = "$$" ]';
      expect(mlText).toContain(guarded);
      fs.writeFileSync(ml, mlText.replace(guarded, () => '  if [ "$LOB_PID" = "$$" ]'));
      const hm = await once('s37h-m2', false, { CM_T_ML: ml, MACHINE_LOCK_VERIFY_RUN: HEAD.vr });
      expect(hm.g1, hm.err).toBe('released');
      const vr = mutantVr(q, 'd12-no-subshell', (t) => t.replace('  if [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "$lgd_pid" = "$$" ]; then lgd_self=1; fi', () => '  if [ "$lgd_pid" = "$$" ]; then lgd_self=1; fi'));
      expect((await once('s37k-m', true, { MACHINE_LOCK_VERIFY_RUN: vr })).g1).not.toBeNull();
    },
  },
  {
    id: 'S37/a-subshell-release-as-head-is-not-the-holder',
    covers: ['S37.release-as-head-self', 'S37.d5'],
    async run() {
      const once = async (tag: string, beaconOther: boolean | 'larger', env: Record<string, string> = {}) => {
        const p = place(tag);
        const chain = namedChain(p, 'x');
        const r = await runBash(
          'head',
          p,
          'vr',
          `${VR_ACQ('x', 0)}
${beaconOther === 'larger' ? `mkdir "$CM_VERIFY_LOCK_ROOT/x.gen/${G(2)}"; printf '%s\\n' '${jsonRec({ pid: seamDeadPid(), token: 'Z', g: 2 }).trim()}' > "$CM_VERIFY_LOCK_ROOT/x.gen/${G(2)}/owner"` : ':'}
${beaconOther === true ? `printf '%s\\n' '${jsonRec({ pid: seamDeadPid(), token: 'T2', g: 1 }).trim()}' > "$TMPDIR/o"; mv -f "$TMPDIR/o" "$LOCK_PATH/owner"` : ':'}
( lock_release_as_head "$LOCK_PATH" "\${LOCK_PATH%.lock}.queue" 1 "$LOCK_TOKEN" T2; echo "SUB=$LRAH_RESULT" )
echo "LOCK=$([ -d "$LOCK_PATH" ] && echo yes)"`,
          env,
        );
        return { sub: outVars(r.out).SUB, lock: outVars(r.out).LOCK, g1: endOf(chain, 1), err: r.err };
      };
      // the <lock>'s record is this shell's: a subshell judges it by its pid (alive) — kept, the generation open
      const a = await once('s37s', false);
      expect({ lock: a.lock, g1: a.g1 }, a.err).toEqual({ lock: 'yes', g1: null });
      // the <lock> another's (dead), the generation's record this shell's: a subshell does not read it as its own
      const b = await once('s37g', true);
      expect(b.g1, b.err).toBeNull();
      // positive controls: each guard taken out
      const q = place('s37s-m');
      const beaconGuard = '        if [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "$LOB_PID" = "$$" ] && [ "$LOB_HOST" = "$LOCK_HOST" ]; then';
      const m1 = mutantVr(q, 'd5-beacon-no-subshell', (t) => t.replace(beaconGuard, () => '        if [ "$LOB_PID" = "$$" ] && [ "$LOB_HOST" = "$LOCK_HOST" ]; then'));
      // the <lock>'s self-judgement alone out while the largest generation is the holding: the generation's own guard
      // (LOCK_GEN_SELF's BASH_SUBSHELL) keeps it; with the largest generation not the holding, the <lock>'s guard alone
      const sm = await once('s37s-m1', false, { CM_T_VR: m1 });
      expect(sm.lock, sm.err).toBe('yes');
      const c = await once('s37c', 'larger');
      expect(c.lock, c.err).toBe('yes');
      const cm = await once('s37c-m1', 'larger', { CM_T_VR: m1 });
      expect(cm.lock, cm.err).not.toBe('yes');
      const genGuard = '  if [ -n "$LOCK_GEN_SELF" ] && [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "${LGR_PID[$1]}" = "$$" ]';
      const m2 = mutantVr(q, 'd5-gen-no-subshell', (t) => t.replace(genGuard, () => '  if [ -n "$LOCK_GEN_SELF" ] && [ "${LGR_PID[$1]}" = "$$" ]'));
      expect((await once('s37g-m2', true, { CM_T_VR: m2 })).g1).not.toBeNull();
    },
  },

  // ----------------------------------------------------------------------------------------- I9 / I10 / I12
  {
    id: 'I9/life-and-death-by-the-test-seams',
    covers: ['I9'],
    async run() {
      // the bench decides death by CM_VERIFY_TEST_KILL0_CMD (no real pid that happened to exit)
      const bench = fs.readFileSync(path.join(__dirname, 'lock-bash-generation-bench-4559.ts'), 'utf8');
      expect(bench).not.toMatch(/keptDeadPid|dead-pid'/);
      expect(DEAD_PIDS).toContain(seamDeadPid());
      // a live pid (this process) made dead by the seam: `holder-pid@@<pid>=ESRCH` — recovered
      const p = place('i9at');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: ALIVE, token: 'A', g: 1 }) });
      const a = await runBash('head', p, 'vr', VR_ACQ('x', 0), { CM_VERIFY_TEST_OBS_FAULT: `holder-pid@@${ALIVE}=ESRCH` });
      expect({ rc: outVars(a.out).rc, g1: endOf(chain, 1) }, a.err).toEqual({ rc: '0', g1: 'dead' });
      // the same live pid, no seam: waited for
      const q = place('i9live');
      mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'A', g: 1 }) });
      expect(outVars((await runBash('head', q, 'vr', VR_ACQ('x', 0))).out).rc).toBe('1');
      // a pid the KILL0 seam calls dead (the bench's seamDeadPid): recovered; with the seam's list emptied, a real kill -0
      // of that pid answers too (past pid_max) — the seam is what the rows rely on, shown by naming it alive
      const s = place('i9shim');
      mkGen(namedChain(s, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'A', g: 1 }) });
      const shim = await runBash('head', s, 'vr', VR_ACQ('x', 0), { CM_T_DEAD_PIDS: String(ALIVE), CM_VERIFY_TEST_KILL0_CMD: kill0Shim() });
      expect({ rc: outVars(shim.out).rc, g1: endOf(namedChain(s, 'x'), 1) }).toEqual({ rc: '0', g1: 'dead' });
    },
  },
  {
    id: 'I10/every-bash-of-a-row-is-killed',
    covers: ['I10'],
    async run() {
      const p = place('i10');
      const b = startBash('head', p, 'vr', VR_ACQ('x', 5), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-list#1' });
      expect(await untilOr(b, () => b.reached('gen-list#1'))).toBe(true);
      const g = liveGroup();
      killStarted();
      await b.exited;
      await sleep(100);
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect({ bash: alive(b.child.pid!), group: alive(g) }).toEqual({ bash: false, group: false });
    },
  },
  {
    id: 'I12/the-counts-are-the-caller-shell-s',
    covers: ['I12.counts-in-caller-shell'],
    async run() {
      // a seam reached in subshells is not counted for the caller: the caller's first is #1
      const p = place('i12');
      const b = startBash('head', p, 'vr', '( lock_gen_seam probe ); ( lock_gen_seam probe ); x=$( lock_gen_seam probe ); lock_gen_seam probe; echo "N=$LOCK_GEN_SEAM_probe"', {
        CM_VERIFY_TEST_HANDOFF: 'pause:probe#1',
      });
      expect(await untilOr(b, () => b.reached('probe#1'))).toBe(true);
      b.go('probe#1');
      await b.exited;
      expect(outVars(b.out()).N).toBe('1');
      // the tmp's try number is the caller's: two writes of one shell use two names
      const q = place('i12tmp');
      const r = await runBash('head', q, 'vr', `${VR_ACQ('x', 0)}
lock_gen_link_into "$LOCK_GEN_N" h "1" owner.h1 "x"; echo "S1=$LOCK_GEN_SERIAL"
lock_gen_link_into "$LOCK_GEN_N" h "2" owner.h2 "y"; echo "S2=$LOCK_GEN_SERIAL"`);
      const v = outVars(r.out);
      expect(Number(v.S2) - Number(v.S1), r.err).toBe(1);
    },
  },

  // ----------------------------------------------------------------------------------------- static scans
  {
    id: 'static/end-single-writer',
    covers: [],
    staticCovers: ['S19.end-single-writer'],
    run() {
      // every line of the four scripts that could put a file named `end` (ln / link / mv / cp, a redirect — quoted or
      // not — or the core's link with the use `end`), by the function it is in: only lock_gen_write_end
      const writers = (texts: string[]): string[] => {
        const found = new Set<string>();
        for (const text of texts) {
          let fn = '<top>';
          for (const line of text.split('\n')) {
            const def = /^([A-Za-z_][A-Za-z0-9_]*)\(\) *\{/.exec(line);
            if (def) fn = def[1];
            if (/^\s*#/.test(line)) continue;
            const code = line.replace(/\s#.*$/, '');
            if (
              /\block_gen_link_into\s+\S+\s+end\b/.test(code) ||
              /\b(ln|link|mv|cp)\b[^;|&]*\/end["'\s;]*($|[;&|)])/.test(code) ||
              /\b(ln|link|mv|cp)\b[^;|&]*\/end"?\s/.test(code) ||
              />>?\s*"?[^"\s;&|]*\/end"?(\s|$|[;&|)])/.test(code)
            ) {
              found.add(fn);
            }
          }
        }
        return [...found].sort();
      };
      const texts = [HEAD.vr, HEAD.ml, HEAD.rl, HEAD.lib].map((f) => fs.readFileSync(f, 'utf8'));
      expect(writers(texts)).toEqual(['lock_gen_write_end']);
      // self-test: each other way of writing `end`, seeded in a copy, is found
      const seeds = [
        'ln "$t" "$LGP/end"',
        'ln -f "$t" "$LGP/end" 2>/dev/null',
        'link "$t" "$LGP/end"',
        'mv -f "$t" "$LGP/end"',
        'cp "$t" "$LGP/end"',
        'printf "dead x\\n" > "$LGP/end"',
        'printf "dead x\\n" > $LGP/end',
        'echo dead >> $LGP/end',
        'lock_gen_link_into "$n" end "" end "dead $T"',
      ];
      for (const seed of seeds) {
        expect(writers([texts[0], `${texts[1]}\nmachine_lock_seeded() {\n  ${seed}\n}\n`]), seed).toEqual(['lock_gen_write_end', 'machine_lock_seeded']);
      }
    },
  },
  {
    id: 'static/no-subshell-call-of-the-core',
    covers: [],
    staticCovers: ['I12.no-subshell-call'],
    run() {
      // the generation's functions keep their counts (C8's try number, the seams' #<n>) in the caller's shell: none is
      // called inside $(…) or `…` in any of the four scripts
      const calls = (texts: string[]): string[] =>
        texts.flatMap((t) =>
          t
            .split('\n')
            .filter((l) => !/^\s*#/.test(l))
            .filter((l) => /\$\(\s*lock_gen_[a-z_]+/.test(l) || /`\s*lock_gen_[a-z_]+/.test(l))
            .map((l) => l.trim()),
        );
      const texts = [HEAD.vr, HEAD.ml, HEAD.rl, HEAD.lib].map((f) => fs.readFileSync(f, 'utf8'));
      expect(calls(texts)).toEqual([]);
      const seeded = texts[0].replace('    lock_gen_list gen-postlist\n', () => '    lgt_l=$(lock_gen_list gen-postlist)\n');
      expect(seeded).not.toBe(texts[0]);
      expect(calls([seeded, ...texts.slice(1)])).toEqual(['lgt_l=$(lock_gen_list gen-postlist)']);
      expect(calls([`${texts[0]}\nx=\`lock_gen_seam probe\`\n`])).toEqual(['x=`lock_gen_seam probe`']);
    },
  },
  {
    id: 'static/no-run-lock-gen',
    covers: [],
    staticCovers: ['T7.no-run-lock-gen'],
    run() {
      const files = [HEAD.vr, HEAD.ml, HEAD.rl];
      const found = (texts: string[]) => texts.flatMap((t, i) => (t.includes('CM_RUN_LOCK_GEN') ? [path.basename(files[i])] : []));
      const texts = files.map((f) => fs.readFileSync(f, 'utf8'));
      expect(found(texts)).toEqual([]);
      // self-test: an occurrence seeded in a copy is found
      expect(found([texts[0], `${texts[1]}\n: "\${CM_RUN_LOCK_GEN:-}"\n`, texts[2]])).toEqual(['machine-lock.sh']);
    },
  },
  // ----------------------------------------------------------------------------------------- re-instruction 4: the holes the
  // differential mutants left (survivors-4559-pr3b-t1). Each row runs the scripts of CUR() — this tree, or a mutant copy a
  // run names (CM_T4559_MUT_VR / CM_T4559_MUT_ML), so a mutant is applied once to the row as it is.
  {
    id: 'r4/S27: an unlisted chain is not collected; a failed removal is named',
    covers: ['S27.list-unknown-no-gc', 'S27.gc-fail-named'],
    async run() {
      // the listing fails (EIO): nothing below the largest is removed, nothing taken
      const p = place('r4gcu');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'released O\n' });
      mkGen(chain, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'P', g: 2 }), end: 'released P\n' });
      const u = await runBash('head', p, 'vr', VR_ACQ('x', 0), { ...CUR(), CM_VERIFY_TEST_OBS_FAULT: 'gen-list=EIO gen-tmp-list=EIO' });
      expect({ rc: outVars(u.out).rc, gens: gensAt(chain).map((g) => g.name) }, u.err).toEqual({ rc: '1', gens: [G(1), G(2)] });
      // the old tmp's listing fails: the old tmp stays
      const t = place('r4gct');
      const tc = namedChain(t, 'x');
      fs.mkdirSync(`${tc}.tmp`, { recursive: true });
      const old = path.join(`${tc}.tmp`, 'Z.g000000000001.owner.1');
      fs.writeFileSync(old, 'x');
      const past = new Date(Date.now() - 3_600_000);
      fs.utimesSync(old, past, past);
      await runBash('head', t, 'vr', VR_ACQ('x', 0), { ...CUR(), CM_VERIFY_TEST_OBS_FAULT: 'gen-tmp-list=EIO' });
      expect(fs.existsSync(old)).toBe(true);
      // a generation below the largest that cannot be removed: named
      const q = place('r4gcf');
      const qc = namedChain(q, 'x');
      mkGen(qc, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'released O\n' });
      mkGen(qc, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'P', g: 2 }), end: 'released P\n' });
      const stuck = path.join(qc, G(1), 'sub');
      fs.mkdirSync(stuck);
      fs.writeFileSync(path.join(stuck, 'f'), 'x');
      fs.chmodSync(stuck, 0o555);
      let r: { out: string; err: string };
      try {
        r = await runBash('head', q, 'vr', VR_ACQ('x', 0), CUR());
      } finally {
        fs.chmodSync(stuck, 0o755);
      }
      expect(r.err).toContain(`machine-lock-gen-gc-failed ${path.join(qc, G(1))} (a generation below the largest is left)`);
      // another writer's old tmp that cannot be removed: named
      const s = place('r4gctf');
      const sc = namedChain(s, 'x');
      fs.mkdirSync(`${sc}.tmp`, { recursive: true });
      const oldTmp = path.join(`${sc}.tmp`, 'Z.g000000000001.owner.1');
      fs.writeFileSync(oldTmp, 'x');
      fs.utimesSync(oldTmp, past, past);
      fs.chmodSync(`${sc}.tmp`, 0o555);
      let w: { out: string; err: string };
      try {
        w = await runBash('head', s, 'vr', VR_ACQ('x', 0), CUR());
      } finally {
        fs.chmodSync(`${sc}.tmp`, 0o755);
      }
      expect(w.err).toContain(`machine-lock-gen-gc-failed ${oldTmp} (an old tmp is left)`);
    },
  },
  {
    id: 'r4/S31: the release of a path this shell does not hold leaves the held generation',
    covers: ['S31.held-path-match'],
    async run() {
      const p = place('r4hp');
      const chain = namedChain(p, 'x');
      const r = await runBash(
        'head',
        p,
        'vr',
        `${VR_ACQ('x', 0)}
lock_acquire y 0; echo "rcy=$?"; Y=$LOCK_PATH; TY=$LOCK_TOKEN
lock_acquire x 0 >/dev/null 2>&1; :
lock_release "$CM_VERIFY_LOCK_ROOT/z.lock" NOPE; echo "RZ=$?"
echo "LOCKX=$([ -d "$CM_VERIFY_LOCK_ROOT/x.lock" ] && echo yes)"`,
        CUR(),
      );
      const v = outVars(r.out);
      // two mutexes held (x, then y — the shell's held generation is y's); a path held by neither is released
      expect({ rc: v.rc, rcy: v.rcy }, r.err).toEqual({ rc: '0', rcy: '0' });
      expect({ x: endOf(chain, 1), y: endOf(namedChain(p, 'y'), 1), lockX: v.LOCKX }, r.err).toEqual({ x: null, y: null, lockX: 'yes' });
    },
  },
  {
    id: 'r4/R4: the main release of a path whose generation is not the held one does not judge the held generation',
    covers: ['R4'],
    async run() {
      const p = place('r4jh');
      const r = await runBash(
        'head',
        p,
        'vr',
        `${VR_ACQ('x', 0)}
printf '%s\\n' '${jsonRec({ pid: ALIVE, token: 'H', g: 1 }).trim()}' > "$CM_VERIFY_LOCK_ROOT/x.gen/${G(1)}/owner.h1"
mkdir "$CM_VERIFY_LOCK_ROOT/y.lock"
printf '{"pid":%s,"host":"%s","token":"TY","acquiredAt":1,"v":1}\\n' "$$" "$LOCK_HOST" > "$CM_VERIFY_LOCK_ROOT/y.lock/owner"
lock_release "$CM_VERIFY_LOCK_ROOT/y.lock" TY; echo "RY=$?"
echo "LOCKY=$([ -d "$CM_VERIFY_LOCK_ROOT/y.lock" ] && echo yes)"`,
        CUR(),
      );
      const v = outVars(r.out);
      expect({ ry: v.RY, lockY: v.LOCKY ?? '', x: endOf(namedChain(p, 'x'), 1) }, r.err).toEqual({ ry: '0', lockY: '', x: null });
    },
  },
  {
    id: 'r4/S07: an empty chain — D5, D6 and the holding read nothing and write nothing',
    covers: ['S07.empty-chain-noop'],
    async run() {
      // "reads nothing": every observation of a generation g000000000000 fails (the fault seam, by the path) — a run
      // that never looks there answers as without it
      const G0 = `gen-end-read@/${G(0)}=EIO holder-read@/${G(0)}/=EIO ownerless-gen-mtime@/${G(0)}=EIO`;
      const once = async (tag: string, body: string) => {
        const p = place(tag);
        fs.mkdirSync(namedChain(p, 'x'), { recursive: true });
        mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', v: null }));
        const r = await runBash('head', p, 'vr', body, { ...CUR(), CM_VERIFY_TEST_OBS_FAULT: G0 });
        return { r: outVars(r.out).R, lock: fs.existsSync(path.join(p.root, 'x.lock')), chain: fs.readdirSync(namedChain(p, 'x')), err: r.err };
      };
      const d5 = await once('r4e5', 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"');
      expect({ r: d5.r, lock: d5.lock, chain: d5.chain }, d5.err).toEqual({ r: 'released', lock: false, chain: [] });
      const d6 = await once('r4e6', 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2; echo "R=$LRO_RESULT"');
      expect({ lock: d6.lock, chain: d6.chain }, d6.err).toEqual({ lock: false, chain: [] });
      expect(d6.err).not.toContain(G(0));
      expect(d5.err).not.toContain(G(0));
      expect(d6.err).not.toContain('machine-lock-unknown');
    },
  },
  {
    id: 'r4/S21: D5 counts a generation as the holding only when a record of it is the token\'s',
    covers: ['S21.d5-token-max'],
    async run() {
      // the largest generation is another holder's, alive: D5 for T recovers T's dead <lock>
      const p = place('r4tm');
      const chain = namedChain(p, 'x');
      mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }) });
      mkGen(chain, 2, { owner: jsonRec({ pid: ALIVE, token: 'O', g: 2 }) });
      mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }));
      const r = await runBash('head', p, 'vr', 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"', CUR());
      expect({ lock: fs.existsSync(path.join(p.root, 'x.lock')), g2: endOf(chain, 2) }, r.err).toEqual({ lock: false, g2: null });
      expect(r.err).not.toContain('a record of the holding is alive');
    },
  },
  {
    id: 'r4/S18: the core release keeps the <lock> and the generation when D12 defers',
    covers: ['S18.core-release-deferred'],
    async run() {
      const once = async (tag: string, change: string) => {
        const p = place(tag);
        const r = await runBash(
          'head',
          p,
          'vr',
          `${VR_ACQ('x', 0)}
printf '%s\\n' '${jsonRec({ pid: ALIVE, token: 'H', g: 1 }).trim()}' > "$CM_VERIFY_LOCK_ROOT/x.gen/${G(1)}/owner.h1"
${change}
lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "R=$?"`,
          CUR(),
        );
        return { r: outVars(r.out).R, g1: endOf(namedChain(p, 'x'), 1), err: r.err };
      };
      // the <lock>'s owner gone (missing): deferred, the generation open
      const missing = await once('r4cm', 'rm -f "$LOCK_PATH/owner"');
      expect({ r: missing.r, g1: missing.g1 }, missing.err).toEqual({ r: '1', g1: null });
      // the <lock> another's: deferred, the generation open
      const other = await once('r4co', `printf '%s\\n' '${jsonRec({ pid: ALIVE, token: 'Q', g: 1 }).trim()}' > "$TMPDIR/o"; mv -f "$TMPDIR/o" "$LOCK_PATH/owner"`);
      expect({ r: other.r, g1: other.g1 }, other.err).toEqual({ r: '1', g1: null });
    },
  },
  {
    id: 'r4/S16: the kv record carries the caller\'s lines, the kv tomb tomb=1',
    covers: ['S16.owner-extra', 'S16.kv-tomb'],
    async run() {
      const p = place('r4kv');
      const chain = namedChain(p, 'k');
      await runBash(
        'head',
        p,
        'ml',
        `machine_lock_use_kv_codec; LOCK_OWNER_EXTRA='label=row-extra'
lock_acquire_path "$CM_VERIFY_LOCK_ROOT/k.lock" "$CM_VERIFY_LOCK_ROOT/k.queue" 0; echo "rc=$?"`,
        CUR(),
      );
      const beacon = fs.readFileSync(path.join(p.root, 'k.lock', 'owner'), 'utf8').split('\n');
      const gen = (gensAt(chain)[0]?.owner ?? '').split('\n');
      expect([beacon.includes('label=row-extra'), gen.includes('label=row-extra')]).toEqual([true, true]);
      // the own owner cannot be linked: the tomb is a kv record with tomb=1 and none of the caller's lines
      const q = place('r4kvt');
      const qc = namedChain(q, 'k');
      await runBash(
        'head',
        q,
        'ml',
        `machine_lock_use_kv_codec; LOCK_OWNER_EXTRA='label=row-extra'
lock_acquire_path "$CM_VERIFY_LOCK_ROOT/k.lock" "$CM_VERIFY_LOCK_ROOT/k.queue" 0; echo "rc=$?"`,
        { ...CUR(), CM_VERIFY_TEST_OBS_FAULT: 'gen-owner-link#1=EIO' },
      );
      const tomb = (gensAt(qc)[0]?.owner ?? '').split('\n');
      expect([tomb.includes('tomb=1'), tomb.includes('label=row-extra')]).toEqual([true, false]);
    },
  },
  {
    id: 'r4/S31: machine-lock.sh\'s release answers the generation\'s deferral (not 0), and the second call judges again',
    covers: ['S31.deferred-keep-mark'],
    async run() {
      const p = place('r4dk');
      const chain = namedChain(p, 'k');
      const grp = liveGroup();
      const r = await runBash(
        'head',
        p,
        'ml',
        `L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0 || exit 0
printf '%s\\n' '${jsonRec({ pid: seamDeadPid(), token: 'H', g: 1, pgid: grp }).trim()}' > "$CM_VERIFY_LOCK_ROOT/k.gen/${G(1)}/owner.h1"
printf '%s\\n' '${jsonRec({ pid: seamDeadPid(), token: 'Q', g: 1 }).trim()}' > "$TMPDIR/o"; mv -f "$TMPDIR/o" "$L/owner"
lock_release_held "$L"; echo "R1=$? $LRH_RESULT"
echo "G1A=$([ -e "$CM_VERIFY_LOCK_ROOT/k.gen/${G(1)}/end" ] && echo end)"
kill -s KILL -- "-${grp}" 2>/dev/null; sleep 0.3
lock_release_held "$L"; echo "R2=$? $LRH_RESULT"`,
        CUR(),
      );
      const v = outVars(r.out);
      expect({ r1: v.R1, g1a: v.G1A ?? '' }, r.err).toEqual({ r1: '1 deferred', g1a: '' });
      // the second call judges again (the holding was kept): the group gone, the hand-off's pid is not this shell's
      expect({ r2: v.R2, g1: endOf(chain, 1) }, r.err).toEqual({ r2: '2 needs-head', g1: null });
    },
  },
];
