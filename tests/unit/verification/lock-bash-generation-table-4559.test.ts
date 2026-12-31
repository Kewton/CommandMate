/**
 * #4559 PR-3b (the bash of the generation chain): the table of the S rows (S01–S44) and the re-entry rows
 * (R1–R5), each run on the bash of this repository (`head`) and on the copies before PR-3b (`pre`:
 * tests/fixtures/machine-lock-legacy/7c8f5aa9b, the positive control — the same scenario without the chain).
 * The expectation is the oracle's (lock-bash-generation-table-4559.oracle.ts); one table (tests/helpers/table-test),
 * axes `row` × `impl`.
 *
 * Each row runs real bash processes: verify-run.sh's lock section (cut the way scripts/lib/machine-lock.sh cuts
 * it), scripts/lib/machine-lock.sh, scripts/uat/run-lock.sh or scripts/agent-health/product/lib.sh, under a
 * private directory of os.tmpdir() (HOME, CM_VERIFY_LOCK_ROOT, CM_RUN_LOCK_DIR, TMPDIR, PRODUCT_BASE — made here,
 * never copied from process.env: nothing of ~/.commandmate, /tmp/commandmate-run.lock or a tmux of the machine).
 * The life and death of a holder is decided by the pids handed in (the test process: alive; a reaped child: dead),
 * and faults by the test seam CM_VERIFY_TEST_OBS_FAULT (`<point>=<ERRNO>`, `<point>#<n>=<ERRNO>` counted per point).
 * Every bash and every child group a row starts is killed in afterEach (I10), and the private directory removed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { defineTableTest, type TableRow } from '../../helpers/table-test';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import * as tsCore from '../../../src/lib/verification/machine-lock-sync-core.generated';
import { IMPLS, PRE_EXCLUDED, ROW_IDS, bashGenTableOracle, type Impl, type Obs, type RowId } from './lock-bash-generation-table-4559.oracle';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

import {
  installBench,
  REPO,
  seamDeadPid,
  ALIVE,
  HEAD,
  PRE,
  place,
  startBash,
  runBash,
  untilOr,
  untilReached,
  outVars,
  namedPoint,
  G,
  namedChain,
  byPathChain,
  gensAt,
  endOf,
  genOfToken,
  jsonRec,
  kvRec,
  mkGen,
  mkBeacon,
  OLD,
  pathWithout,
  liveGroup,
  type Place,
} from './lock-bash-generation-bench-4559';

installBench();

// ------------------------------------------------------------------------------------------- the rows

const VR_ACQ = (name: string, budget = 0): string => `lock_acquire ${name} ${budget}; echo "rc=$?"; echo "TOKEN=$LOCK_TOKEN"`;

const RUNS: Record<RowId, (impl: Impl) => Promise<Obs>> = {
  async S01(impl) {
    const p = place('s01');
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const token = outVars(r.out).TOKEN;
    const named = namedChain(p, 'x');
    const byPath = path.join(p.root, 'by-path');
    const chain = fs.existsSync(named) ? 'named' : fs.existsSync(byPath) && fs.readdirSync(byPath).length > 0 ? 'by-path' : 'none';
    return { chain, gens: gensAt(named).length, ownerIsHolder: genOfToken(named, token) === G(1) };
  },
  async S02(impl) {
    const p = place('s02');
    const lock = path.join(p.base, 'other', 'x.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    await runBash(impl, p, 'vr', `lock_acquire_path "${lock}" "${lock.replace(/\.lock$/, '.queue')}" 0`);
    const byPath = path.join(p.root, 'by-path');
    const chain = fs.existsSync(namedChain(p, 'x')) ? 'named' : fs.existsSync(byPath) && fs.readdirSync(byPath).length > 0 ? 'by-path' : 'none';
    return { chain, hashIsJs: gensAt(byPathChain(p, lock)).length === 1 };
  },
  async S03(impl) {
    const p = place('s03');
    const other = path.join(p.base, 'other', 'X.LOCK');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    await runBash(impl, p, 'vr', `lock_acquire AbC 0; lock_acquire ÉB 0; lock_acquire_path "${other}" "${path.join(path.dirname(other), 'X.queue')}" 0`);
    const names = fs.readdirSync(p.root).filter((n) => n.endsWith('.gen'));
    return {
      named: names.includes('abc.gen') ? 'abc.gen' : null,
      nonAscii: names.includes('Éb.gen') ? 'Éb.gen' : null,
      byPathLower: gensAt(byPathChain(p, other)).length === 1,
    };
  },
  async S04(impl) {
    const p = place('s04');
    const lock = path.join(p.base, 'o ther é', 'y.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    await runBash(impl, p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0', { L: lock });
    return { hashIsJs: gensAt(byPathChain(p, lock)).length === 1 };
  },
  async S04b(impl) {
    const p = place('s04b');
    const lock = path.join(p.base, 'other', 'x.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const r = await runBash(impl, p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"', { L: lock, PATH: pathWithout(p, ['shasum', 'sha256sum']) });
    const byPath = path.join(p.root, 'by-path');
    return { rc: Number(outVars(r.out).rc), named: namedPoint(r.err), byPathDirs: fs.existsSync(byPath) ? fs.readdirSync(byPath).filter((n) => n.endsWith('.gen')).length : 0 };
  },
  async S05(impl) {
    const p = place('s05');
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: `gen-realpath@@${p.root}=EIO` });
    const q = place('s05b');
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'), { PATH: pathWithout(q, ['realpath']) });
    return {
      injected: { rc: Number(outVars(a.out).rc), namesRoot: a.err.includes(`point=gen-realpath path=${p.root} errno=EIO`) },
      noCommand: { rc: Number(outVars(b.out).rc), named: namedPoint(b.err) },
    };
  },
  async S06(impl) {
    const p = place('s06');
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-root-mkdir=EACCES' });
    return { rc: Number(outVars(r.out).rc), named: namedPoint(r.err) };
  },
  async S07(impl) {
    const p = place('s07');
    const fault = { CM_VERIFY_TEST_OBS_FAULT: 'gen-realpath=EIO' };
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'), fault);
    const beacon = fs.existsSync(path.join(p.root, 'x.lock', 'owner'));
    const q = place('s07d5');
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T' }));
    const d5 = await runBash(impl, q, 'vr', `lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"`, fault);
    const s = place('s07d6');
    mkBeacon(path.join(s.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T' }));
    const d6 = await runBash(impl, s, 'vr', `lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2; echo "R=$LRO_RESULT"`, fault);
    return {
      acquire: Number(outVars(a.out).rc),
      beacon,
      d5: outVars(d5.out).R,
      d5Beacon: fs.existsSync(path.join(q.root, 'x.lock', 'owner')),
      d6: outVars(d6.out).R,
      d6Beacon: fs.existsSync(path.join(s.root, 'x.lock', 'owner')),
    };
  },
  async S08(impl) {
    const p = place('s08');
    const chain = namedChain(p, 'x');
    mkGen(chain, 9, { end: 'released t\n' });
    mkGen(chain, 10, { end: 'released t\n' });
    for (const junk of ['g10', 'gx', 'g0000000000099']) fs.mkdirSync(path.join(chain, junk));
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'));
    return { gen: genOfToken(chain, outVars(r.out).TOKEN) };
  },
  async S09(impl) {
    const p = place('s09');
    mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'L', g: 1 }) });
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const q = place('s09b');
    mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'L', g: 1 }), end: 'released L\n' });
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'));
    return { openRc: Number(outVars(a.out).rc), ended: genOfToken(namedChain(q, 'x'), outVars(b.out).TOKEN) };
  },
  async S10(impl) {
    const p = place('s10');
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-mkdir#1=EEXIST' });
    const count = path.join(p.pause, 'gen-mkdir.obs');
    return {
      rc: Number(outVars(r.out).rc),
      gen: genOfToken(namedChain(p, 'x'), outVars(r.out).TOKEN),
      mkdirReached: fs.existsSync(count) ? fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0,
    };
  },
  async S11(impl) {
    const p = place('s11');
    const chain = namedChain(p, 'x');
    const b = startBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-owner-tmp#1' });
    if (await untilOr(b, () => b.reached('gen-owner-tmp#1'))) {
      fs.writeFileSync(path.join(chain, G(1), 'owner'), jsonRec({ pid: seamDeadPid(), token: 'tomb-x', g: 1, tomb: 1 }));
      b.go('gen-owner-tmp#1');
    }
    await b.exited;
    if (outVars(b.out()).rc !== '0' || (impl === 'head' && endOf(chain, 1) !== 'dead')) console.error(`S11 ${impl} bash stderr: ${b.err()}`);
    return { rc: Number(outVars(b.out()).rc), gen: genOfToken(chain, outVars(b.out()).TOKEN), g1end: endOf(chain, 1) };
  },
  async S12(impl) {
    const p = place('s12');
    const chain = namedChain(p, 'x');
    const b = startBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-postlist#1' });
    if (await untilOr(b, () => b.reached('gen-postlist#1'))) {
      mkGen(chain, 2, { owner: jsonRec({ pid: ALIVE, token: 'N', g: 2 }) });
      b.go('gen-postlist#1');
    }
    await b.exited;
    return { rc: Number(outVars(b.out()).rc), gens: gensAt(chain).map((g) => g.name) };
  },
  async S13(impl) {
    const p = place('s13');
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-postlist=EIO' });
    return { rc: Number(outVars(r.out).rc), g1end: endOf(namedChain(p, 'x'), 1), named: namedPoint(r.err) };
  },
  async S14(impl) {
    const p = place('s14');
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-verify-owner=EIO' });
    return { rc: Number(outVars(r.out).rc), g1end: endOf(namedChain(p, 'x'), 1), named: namedPoint(r.err) };
  },
  async S15(impl) {
    const p = place('s15a');
    mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'B' }));
    await runBash(impl, p, 'vr', VR_ACQ('x', 1));
    const q = place('s15b');
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'B' }));
    const b = startBash(impl, q, 'vr', `trap 'exit 143' TERM; trap lock_cleanup_on_exit EXIT; ${VR_ACQ('x', 30)}`);
    await untilOr(b, () => fs.existsSync(path.join(namedChain(q, 'x'), G(1), 'owner')), 5000);
    b.child.kill('SIGTERM');
    await b.exited;
    const s = place('s15c');
    mkBeacon(path.join(s.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'B' }));
    const c = await runBash(impl, s, 'vr', VR_ACQ('x', 1), { CM_VERIFY_TEST_OBS_FAULT: 'end-link=EIO' });
    return { deadline: endOf(namedChain(p, 'x'), 1), signal: endOf(namedChain(q, 'x'), 1), endFailNamed: c.err.includes('machine-lock-gen-end-failed') };
  },
  async S16(impl) {
    const p = place('s16');
    await runBash(impl, p, 'vr', VR_ACQ('x'));
    const beacon = fs.readFileSync(path.join(p.root, 'x.lock', 'owner'), 'utf8');
    const gen1 = gensAt(namedChain(p, 'x'))[0]?.owner ?? '';
    const q = place('s16kv');
    await runBash(impl, q, 'ml', 'machine_lock_use_kv_codec; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/k.lock" "$CM_VERIFY_LOCK_ROOT/k.queue" 0');
    const kv = fs.readFileSync(path.join(q.root, 'k.lock', 'owner'), 'utf8');
    const reserved = async (line: string): Promise<string> => {
      const s = place('s16r');
      const r = await runBash(impl, s, 'ml', `machine_lock_use_kv_codec; LOCK_OWNER_EXTRA='${line}'; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/k.lock" "$CM_VERIFY_LOCK_ROOT/k.queue" 0`);
      return /machine-lock-owner-field-reserved \S+ key=(\S*)/.exec(r.err)?.[1] ?? '';
    };
    return {
      jsonG: beacon.includes('"g":1') && gen1.includes('"g":1'),
      kvG: kv.split('\n').includes('g=1'),
      reservedTomb: await reserved('tomb=1'),
      reservedG: await reserved('g=5'),
    };
  },
  async S17(impl) {
    const p = place('s17');
    const chain = namedChain(p, 'x');
    const b = startBash(impl, p, 'vr', `${VR_ACQ('x')}; lock_release "$LOCK_PATH" "$LOCK_TOKEN"`, { CM_VERIFY_TEST_HANDOFF: 'pause:release-end' });
    let beaconAtEnd: boolean | null = null;
    let endAtEnd: boolean | null = null;
    if (await untilOr(b, () => b.reached('release-end'))) {
      beaconAtEnd = fs.existsSync(path.join(p.root, 'x.lock'));
      endAtEnd = endOf(chain, 1) !== null;
      b.go('release-end');
    }
    await b.exited;
    return { beaconAtEnd, endAtEnd, end: endOf(chain, 1) };
  },
  async S18(impl) {
    const p = place('s18');
    const grp = liveGroup();
    const r = await runBash(
      impl,
      p,
      'vr',
      `${VR_ACQ('x')}
CM_VERIFY_TEST_OBS_FAULT=handoff-publish=EIO
lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ ${grp}
echo "STAGE=$LHO_STAGE"
CM_VERIFY_TEST_OBS_FAULT=
lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "REL=$?"`,
    );
    return { stage: outVars(r.out).STAGE, release: Number(outVars(r.out).REL), beacon: fs.existsSync(path.join(p.root, 'x.lock', 'owner')), end: endOf(namedChain(p, 'x'), 1) };
  },
  async S19(impl) {
    const tree = impl === 'head' ? HEAD : PRE;
    const writers = new Set<string>();
    for (const file of [tree.vr, tree.ml, tree.rl, tree.lib]) {
      let fn = '<top>';
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const def = /^([A-Za-z_][A-Za-z0-9_]*)\(\) \{/.exec(line);
        if (def) fn = def[1];
        if (/^\s*#/.test(line)) continue;
        if (/\block_gen_link_into\s+\S+\s+end\b/.test(line) || /[>]\s*"[^"]*\/end"/.test(line)) writers.add(fn);
      }
    }
    return { endWriters: [...writers].sort() };
  },
  async S20(impl) {
    const p = place('s20');
    const a = await runBash(impl, p, 'vr', `${VR_ACQ('x')}; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "REL=$?"`, { CM_VERIFY_TEST_OBS_FAULT: 'end-link#1=ENOENT end-tmp#99=EIO' });
    const count = path.join(p.pause, 'end-tmp.obs');
    const q = place('s20b');
    const b = await runBash(impl, q, 'vr', `${VR_ACQ('x')}; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; echo "REL=$?"`, { CM_VERIFY_TEST_OBS_FAULT: 'end-link=ENOENT' });
    return {
      once: { rc: Number(outVars(a.out).REL), end: endOf(namedChain(p, 'x'), 1), endTmps: fs.existsSync(count) ? fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0 },
      always: { rc: Number(outVars(b.out).REL), eagain: b.err.includes('point=end-link errno=EAGAIN') },
    };
  },
  async S21(impl) {
    const p = place('s21');
    const chain = namedChain(p, 'x');
    await runBash(impl, p, 'vr', `${VR_ACQ('x')}; mkdir -p "$CM_VERIFY_LOCK_ROOT/x.gen/${G(2)}"; lock_release "$LOCK_PATH" "$LOCK_TOKEN"`);
    const q = place('s21d5');
    const qc = namedChain(q, 'x');
    mkGen(qc, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'released O\n' });
    mkGen(qc, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'T', g: 2 }) });
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'T', g: 1 }));
    const d5 = await runBash(impl, q, 'vr', `lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2 T; echo "R=$LRAH_RESULT"`);
    return { g1end: endOf(chain, 1), g2end: endOf(chain, 2), d5: outVars(d5.out).R, d5g2end: endOf(qc, 2) };
  },
  async S22(impl) {
    const p = place('s22');
    mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'A', g: 1 }), 'owner.h1': jsonRec({ pid: seamDeadPid(), token: 'A-g1', g: 1 }), 'owner.h2': jsonRec({ pid: ALIVE, token: 'A-g2', g: 1 }) });
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const q = place('s22b');
    mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'A', g: 1 }), 'owner.h1': jsonRec({ pid: seamDeadPid(), token: 'A-g1', g: 1 }), 'owner.h2': jsonRec({ pid: seamDeadPid(), token: 'A-g2', g: 1 }) });
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'));
    return { h2AliveRc: Number(outVars(a.out).rc), allDead: genOfToken(namedChain(q, 'x'), outVars(b.out).TOKEN) };
  },
  async S23(impl) {
    const p = place('s23');
    const chain = namedChain(p, 'x');
    mkGen(chain, 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }) });
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'end-link#1=ENOENT' });
    return { gen: genOfToken(chain, outVars(r.out).TOKEN), g1end: endOf(chain, 1) };
  },
  async S24(impl) {
    const p = place('s24');
    mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'D', g: 1 }), fields: '{bad' });
    const r = await runBash(impl, p, 'vr', VR_ACQ('x'));
    return { rc: Number(outVars(r.out).rc), named: namedPoint(r.err) };
  },
  async S25(impl) {
    const p = place('s25');
    const chain = namedChain(p, 'x');
    fs.utimesSync(mkGen(chain, 1), OLD, OLD);
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const owner1 = gensAt(chain)[0]?.owner ?? '';
    const q = place('s25y');
    mkGen(namedChain(q, 'x'), 1);
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'));
    const s = place('s25t');
    mkGen(namedChain(s, 'x'), 1, { owner: jsonRec({ pid: ALIVE, token: 'tomb-a', g: 1, tomb: 1 }) });
    const c = await runBash(impl, s, 'vr', VR_ACQ('x'));
    return {
      old: genOfToken(chain, outVars(a.out).TOKEN),
      oldTomb: owner1.includes('"tomb":1') && endOf(chain, 1) === 'dead',
      youngRc: Number(outVars(b.out).rc),
      tombAlive: genOfToken(namedChain(s, 'x'), outVars(c.out).TOKEN),
    };
  },
  async S26(impl) {
    const p = place('s26');
    const chain = namedChain(p, 'x');
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-owner-link=EIO' });
    const q = place('s26b');
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_OBS_FAULT: 'gen-owner-link#1=ENOENT' });
    return {
      rc: Number(outVars(a.out).rc),
      tomb: (gensAt(chain)[0]?.owner ?? '').includes('"tomb":1'),
      end: endOf(chain, 1),
      named: namedPoint(a.err),
      absentRc: Number(outVars(b.out).rc),
      absentTomb: (gensAt(namedChain(q, 'x'))[0]?.owner ?? '').includes('"tomb":1'),
    };
  },
  async S27(impl) {
    const p = place('s27');
    const chain = namedChain(p, 'x');
    for (const n of [1, 2, 3]) mkGen(chain, n, { end: 'released t\n' });
    const tmp = `${chain}.tmp`;
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'old.g000000000001.end.1'), 'x');
    fs.utimesSync(path.join(tmp, 'old.g000000000001.end.1'), OLD, OLD);
    fs.writeFileSync(path.join(tmp, 'new.g000000000001.end.1'), 'x');
    await runBash(impl, p, 'vr', VR_ACQ('x'));
    return { gens: gensAt(chain).map((g) => g.name), oldTmp: fs.existsSync(path.join(tmp, 'old.g000000000001.end.1')), newTmp: fs.existsSync(path.join(tmp, 'new.g000000000001.end.1')) };
  },
  async S28(impl) {
    const p = place('s28');
    const r = await runBash(
      impl,
      p,
      'vr',
      `${VR_ACQ('x')}
lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ 1111; echo "FIRST=$LHO_STAGE"
lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ 2222; echo "SECOND=$LHO_STAGE"`,
    );
    const v = outVars(r.out);
    const g1 = path.join(namedChain(p, 'x'), G(1));
    const has = (f: string, t: string): boolean => fs.existsSync(path.join(g1, f)) && fs.readFileSync(path.join(g1, f), 'utf8').includes(`"token":"${t}"`);
    return { first: v.FIRST, second: v.SECOND, h1: has('owner.h1', `${v.TOKEN}-g1111`), h2: has('owner.h2', `${v.TOKEN}-g2222`) };
  },
  async S29(impl) {
    const p = place('s29');
    const b = startBash(impl, p, 'vr', `${VR_ACQ('x')}; lock_test_pause acquired; lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ 3333; lock_test_pause handed`, { CM_VERIFY_TEST_HANDOFF: 'pause:acquired,pause:handed' });
    let mirrored = false;
    let handoffMirrored = false;
    if (await untilReached(b, 'acquired', 'TOKEN')) {
      const token = outVars(b.out()).TOKEN;
      const beacon = fs.readFileSync(path.join(p.root, 'x.lock', 'owner'), 'utf8');
      mirrored = beacon.includes(`"token":"${token}"`) && beacon.includes('"g":1') && genOfToken(namedChain(p, 'x'), token) === G(1);
      b.go('acquired');
      if (await untilOr(b, () => b.reached('handed'))) {
        const after = fs.readFileSync(path.join(p.root, 'x.lock', 'owner'), 'utf8');
        handoffMirrored = after.includes(`"token":"${token}-g3333"`) && after.includes('"g":1') && fs.existsSync(path.join(namedChain(p, 'x'), G(1), 'owner.h1'));
        b.go('handed');
      }
    }
    await b.exited;
    return { mirrored, handoffMirrored };
  },
  async S30(impl) {
    const p = place('s30');
    const queue = path.join(p.root, 'x.queue');
    const b = startBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-mkdir#1' });
    let ticketAtGen: boolean | null = null;
    if (await untilOr(b, () => b.reached('gen-mkdir#1'), 5000)) {
      const tickets = fs.readdirSync(queue).filter((n) => /^\d{12}$/.test(n));
      ticketAtGen = tickets.some((t) => !fs.readFileSync(path.join(queue, t), 'utf8').includes('"done":true'));
      b.go('gen-mkdir#1');
    }
    await b.exited;
    const left = fs.readdirSync(queue).filter((n) => /^\d{12}$/.test(n));
    return { ticketAtGen, ticketAfter: left.length === 1 && fs.readFileSync(path.join(queue, left[0]), 'utf8').includes('"done":true') ? 'done' : 'live' };
  },
  async S31(impl) {
    const p = place('s31');
    const faults = path.join(p.base, 'faults');
    fs.writeFileSync(faults, 'end-link=EIO');
    const b = startBash(
      impl,
      p,
      'ml',
      `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0
lock_release_held "$L"; echo "FIRST=$LRH_RESULT"; lock_test_pause first
lock_release_held "$L"; echo "SECOND=$LRH_RESULT"
lock_release_held "$L"; echo "THIRD=$LRH_RESULT"`,
      { CM_VERIFY_TEST_OBS_FAULT_FILE: faults, CM_VERIFY_TEST_HANDOFF: 'pause:first' },
    );
    let beaconAfterFirst: boolean | null = null;
    if (await untilOr(b, () => b.reached('first'))) {
      beaconAfterFirst = fs.existsSync(path.join(p.root, 'k.lock'));
      fs.writeFileSync(faults, '');
      b.go('first');
    }
    await b.exited;
    const v = outVars(b.out());
    return { first: v.FIRST, beaconAfterFirst, second: v.SECOND, third: v.THIRD, end: endOf(namedChain(p, 'k'), 1) };
  },
  async S32(impl) {
    const p = place('s32');
    const grp = liveGroup();
    const r = await runBash(
      impl,
      p,
      'ml',
      `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0
lock_hand_off "$L" "$LOCK_TOKEN" ${grp} ${grp}
lock_release_held "$L"; echo "LRH=$LRH_RESULT"`,
    );
    return { lrh: outVars(r.out).LRH, beacon: fs.existsSync(path.join(p.root, 'k.lock', 'owner')), end: endOf(namedChain(p, 'k'), 1), gens: gensAt(namedChain(p, 'k')).length };
  },
  async S33(impl) {
    const labelOf = (err: string): string => /label (L-[a-z]+)/.exec(err)?.[1] ?? '';
    const setup = (p: Place): void => {
      const gen = byPathChain(p, p.runLock);
      mkGen(gen, 1, { owner: kvRec({ pid: ALIVE, token: 'GT', label: 'L-gen', g: 1 }) });
      mkBeacon(p.runLock, kvRec({ pid: ALIVE, token: 'BT', label: 'L-beacon' }));
    };
    const p = place('s33');
    setup(p);
    const a = await runBash(impl, p, 'rl', 'run_lock_acquire mine $$ tok; echo "RC=$?"; printf "ERR=%s\\n" "$RUN_LOCK_ERROR"');
    const q = place('s33f');
    setup(q);
    const b = await runBash(impl, q, 'rl', 'run_lock_acquire mine $$ tok; echo "RC=$?"; printf "ERR=%s\\n" "$RUN_LOCK_ERROR"', { CM_VERIFY_TEST_OBS_FAULT: 'gen-list=EIO' });
    return { label: labelOf(outVars(a.out).ERR ?? ''), failLabel: labelOf(outVars(b.out).ERR ?? '') };
  },
  async S34(impl) {
    const p = place('s34');
    mkGen(byPathChain(p, path.join(p.product, 'supervisor.lock')), 1, { owner: kvRec({ pid: ALIVE, token: 'ST', label: 'sup-gen', g: 1 }) });
    const r = await runBash(impl, p, 'lib', 'product_lock_acquire mine; echo "RC=$?"; echo "KIND=$PRODUCT_LOCK_KIND"; echo "LABEL=${LPO_LABEL:-}"');
    const v = outVars(r.out);
    return { kind: v.KIND, label: v.LABEL ?? '' };
  },
  async S35() {
    const doc = fs.readFileSync(path.join(REPO, 'docs/design/machine-lock-generation-4559.md'), 'utf8');
    const start = doc.indexOf('### 6.5');
    const section = doc.slice(start, doc.indexOf('\n## ', start));
    const rows = section
      .split('\n')
      .filter((l) => /^\| (OLD-W-|OLD-PUTBACK-OVERLAP)/.test(l))
      .map((l) => l.split('|').map((c) => c.trim()));
    const text = (id: string): string => rows.find((r) => r[1] === id)?.[5] ?? '';
    const until = '新版の bash（PR-3）が入り、旧い写し（cmate-verify・汎用シェル）が無くなるまで残る';
    return {
      sameText: text('OLD-PUTBACK-OVERLAP').endsWith(until) && text('OLD-W-MV').endsWith(until),
      rows: rows.map((r) => r[1]).sort(),
      oneState: new Set(rows.map((r) => r[4])).size === 1,
      state: [...new Set(rows.map((r) => r[4]))].join(','),
    };
  },
  async S36(impl) {
    const p = place('s36');
    const lockPath = path.join(p.root, 'x.lock');
    const b = startBash(impl, p, 'vr', `${VR_ACQ('x')}; lock_test_pause held; lock_release "$LOCK_PATH" "$LOCK_TOKEN"`, { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    const saved = { has: 'CM_VERIFY_LOCK_ROOT' in process.env, v: process.env.CM_VERIFY_LOCK_ROOT };
    process.env.CM_VERIFY_LOCK_ROOT = p.root;
    try {
      let sameDir = false;
      let jsBusy = false;
      if (await untilReached(b, 'held', 'TOKEN')) {
        const token = outVars(b.out()).TOKEN;
        const js = lockSync.genDirOf(lockPath);
        const ts = tsCore.genDirOf(lockPath);
        sameDir = js === ts && genOfToken(js, token) === G(1);
        const busy = lockSync.acquireMachineLockSync('x', { lockPath, timeoutMs: 0 });
        jsBusy = !busy.acquired;
        if (busy.acquired) busy.release();
        b.go('held');
      }
      await b.exited;
      const after = lockSync.acquireMachineLockSync('x', { lockPath, timeoutMs: 2000, pollMs: 20 });
      const jsAfter = after.gen ?? null;
      if (after.acquired) after.release();
      return { sameDir, jsBusy, jsAfter };
    } finally {
      if (saved.has) process.env.CM_VERIFY_LOCK_ROOT = saved.v;
      else delete process.env.CM_VERIFY_LOCK_ROOT;
    }
  },
  async S37(impl) {
    const p = place('s37');
    const a = await runBash(
      impl,
      p,
      'ml',
      `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0
( lock_release_as_head "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 2 "$LOCK_HELD_TOKEN"; echo "SUB=$LRAH_RESULT" )`,
    );
    const q = place('s37m');
    const b = await runBash(
      impl,
      q,
      'ml',
      `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0
T0=$LOCK_HELD_TOKEN; /bin/sleep 0 & C=$!; wait $C
lock_hand_off "$L" "$T0" $C $C
lock_release_held "$L" "$T0" >/dev/null 2>&1
lock_release_as_head "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 2 "$T0" "$LHO_TOKEN"; echo "MAIN=$LRAH_RESULT"`,
    );
    return {
      sub: outVars(a.out).SUB,
      beacon: fs.existsSync(path.join(p.root, 'k.lock', 'owner')),
      end: endOf(namedChain(p, 'k'), 1),
      gens: gensAt(namedChain(p, 'k')).length,
      main: outVars(b.out).MAIN,
      mainEnd: endOf(namedChain(q, 'k'), 1),
    };
  },
  async S38(impl) {
    const p = place('s38');
    mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'OLDB' }));
    const r = await runBash(impl, p, 'vr', VR_ACQ('x', 1));
    return { gens: gensAt(namedChain(p, 'x')).length, end: endOf(namedChain(p, 'x'), 1), legacyNamed: r.err.includes('machine-lock-legacy-writer') };
  },
  async S39(impl) {
    const p = place('s39');
    mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'released O\n' });
    mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'F', g: 7 }));
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const q = place('s39b');
    mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'P', g: 1 }), end: 'released P\n' });
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'P', g: 1 }));
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'));
    return { notOverRc: Number(outVars(a.out).rc), overRc: Number(outVars(b.out).rc) };
  },
  async S40(impl) {
    const p = place('s40');
    mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: ALIVE, token: 'LIVE' }));
    const a = await runBash(impl, p, 'vr', VR_ACQ('x'));
    const q = place('s40b');
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'DEAD' }));
    const b = await runBash(impl, q, 'vr', VR_ACQ('x'));
    return { aliveNamed: a.err.includes(`machine-lock-legacy-writer ${path.join(p.root, 'x.lock')} pid=${ALIVE}`), aliveRc: Number(outVars(a.out).rc), deadRc: Number(outVars(b.out).rc) };
  },
  async S41(impl) {
    const p = place('s41');
    mkGen(namedChain(p, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), 'owner.h1': jsonRec({ pid: ALIVE, token: 'O-g1', g: 1 }) });
    mkBeacon(path.join(p.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }));
    const a = await runBash(impl, p, 'vr', 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2; echo "R=$LRO_RESULT"');
    const q = place('s41b');
    mkGen(namedChain(q, 'x'), 1, { owner: jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }), end: 'dead x\n' });
    mkBeacon(path.join(q.root, 'x.lock'), jsonRec({ pid: seamDeadPid(), token: 'O', g: 1 }));
    const b = await runBash(impl, q, 'vr', 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 2; echo "R=$LRO_RESULT"');
    return { open: outVars(a.out).R, ended: outVars(b.out).R };
  },
  async S42(impl) {
    const p = place('s42');
    const r = await inherit(impl, p);
    return { how: r.how, end: r.end };
  },
  async S43(impl) {
    const p = place('s43');
    const chain = namedChain(p, 's');
    mkGen(chain, 1, { owner: kvRec({ pid: ALIVE, token: 'S', label: 'sup', g: 1, extra: ['lstart=Thu Jan  1 00:00:00 1970'] }).replace('started_at=2026-01-01T00:00:00Z', 'started_at=1970-01-01T00:00:01Z') });
    // macOS date has no %3N (lock_now_ms in whole seconds): an observation across a second's edge is ECLOCK (machine-lock-owner-atomic-4288.md:77, F65), not taken at budget 0 — the now is fixed
    const r = await runBash(
      impl,
      p,
      'ml',
      'lock_now_ms() { echo 1796748934000; }; machine_lock_use_kv_codec; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/s.lock" "$CM_VERIFY_LOCK_ROOT/s.queue" 0; echo "TOKEN=$LOCK_TOKEN"',
    );
    return { gen: genOfToken(chain, outVars(r.out).TOKEN) };
  },
  async S44(impl) {
    const p = place('s44');
    await runBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_LOCK_ROOT: '   ' });
    return { under: fs.existsSync(path.join(p.home, '.commandmate', 'locks', 'x.gen')) ? 'home' : 'none' };
  },
  async R1(impl) {
    const p = place('r1');
    const r = await inherit(impl, p);
    return { how: r.how, gens: r.gens };
  },
  async R2(impl) {
    const p = place('r2');
    const r = await runBash(
      impl,
      p,
      'ml',
      `machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"
trap 'lock_release_held "$L"; echo "SECOND=$LRH_RESULT"' EXIT
lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0
lock_release_held "$L"; echo "FIRST=$LRH_RESULT"`,
      { CM_VERIFY_TEST_OBS_FAULT: 'end-tmp#99=EIO' },
    );
    const count = path.join(p.pause, 'end-tmp.obs');
    const v = outVars(r.out);
    return { first: v.FIRST, second: v.SECOND, endPuts: fs.existsSync(count) ? fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0 };
  },
  async R3(impl) {
    const p = place('r3');
    const chain = namedChain(p, 'x');
    const b = startBash(impl, p, 'vr', VR_ACQ('x'), { CM_VERIFY_TEST_HANDOFF: 'pause:gen-postlist#1' });
    if (await untilOr(b, () => b.reached('gen-postlist#1'))) {
      mkGen(chain, 2, { owner: jsonRec({ pid: seamDeadPid(), token: 'E', g: 2 }), end: 'released E\n' });
      b.go('gen-postlist#1');
    }
    await b.exited;
    return { gen: genOfToken(chain, outVars(b.out()).TOKEN), gens: gensAt(chain).map((g) => g.name) };
  },
  async R4(impl) {
    const p = place('r4');
    const body = 'machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0';
    const pa = { ...p, pause: path.join(p.base, 'pa') };
    const pb = { ...p, pause: path.join(p.base, 'pb') };
    fs.mkdirSync(pa.pause);
    fs.mkdirSync(pb.pause);
    const a = startBash(impl, pa, 'ml', `${body}; lock_release_held "$L"; echo "FIRST=$LRH_RESULT"; lock_test_pause again; lock_release_held "$L"; echo "SECOND=$LRH_RESULT"`, { CM_VERIFY_TEST_HANDOFF: 'pause:again', CM_VERIFY_TEST_HANDOFF_DIR: pa.pause });
    let bHeld = false;
    let bGenOpen = false;
    if (await untilOr(a, () => a.reached('again'))) {
      const b = startBash(impl, pb, 'ml', `${body}; echo "TOKEN=$LOCK_TOKEN"; lock_test_pause held`, { CM_VERIFY_TEST_HANDOFF: 'pause:held', CM_VERIFY_TEST_HANDOFF_DIR: pb.pause });
      if (await untilReached(b, 'held', 'TOKEN')) {
        a.go('again');
        await a.exited;
        const token = outVars(b.out()).TOKEN;
        bHeld = fs.existsSync(path.join(p.root, 'k.lock', 'owner')) && fs.readFileSync(path.join(p.root, 'k.lock', 'owner'), 'utf8').includes(`token=${token}`);
        const g = genOfToken(namedChain(p, 'k'), token);
        bGenOpen = g !== null && gensAt(namedChain(p, 'k')).find((x) => x.name === g)?.end === null;
        b.go('held');
      }
      await b.exited;
    }
    await a.exited;
    return { second: outVars(a.out()).SECOND, bHeld, bGenOpen };
  },
  async R5(impl) {
    const p = place('r5');
    const r = await runBash(impl, p, 'ml', 'machine_lock_use_kv_codec; L="$CM_VERIFY_LOCK_ROOT/k.lock"; lock_acquire_path "$L" "$CM_VERIFY_LOCK_ROOT/k.queue" 0\n( lock_release_held "$L"; echo "SUB=$LRH_RESULT" )');
    return { sub: outVars(r.out).SUB, end: endOf(namedChain(p, 'k'), 1), gens: gensAt(namedChain(p, 'k')).length };
  },
};

/** run-lock's D8: the parent holds; a child under CM_RUN_LOCK_TOKEN inherits (and releases nothing of its own) — the
 * chain as the child leaves it, before the parent releases (its `end` then is the parent's). */
async function inherit(impl: Impl, p: Place): Promise<{ how: string; end: string | null; gens: number }> {
  const b = startBash(impl, p, 'rl', 'run_lock_acquire parent $$ T0; echo "RC=$?"; lock_test_pause held; run_lock_release T0', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
  let how = '';
  let end: string | null = null;
  let gens = 0;
  if (await untilOr(b, () => b.reached('held'))) {
    const c = await runBash(impl, p, 'rl', 'run_lock_acquire child $$ T9; echo "HOW=$RUN_LOCK_HOW"; run_lock_release T9', { CM_RUN_LOCK_TOKEN: 'T0' });
    how = outVars(c.out).HOW ?? '';
    end = endOf(byPathChain(p, p.runLock), 1);
    gens = gensAt(byPathChain(p, p.runLock)).length;
    b.go('held');
  }
  await b.exited;
  return { how, end, gens };
}

defineTableTest<Obs>({
  name: '#4559 PR-3b: the bash generation chain, S01–S44 and R1–R5 (head vs the copies before PR-3b)',
  axes: {
    row: { values: [...ROW_IDS], neutral: 'S01' },
    impl: { values: [...IMPLS], neutral: 'head' },
  },
  exclude: Object.entries(PRE_EXCLUDED).map(([id, reason]) => ({ when: (r: TableRow) => r.row === id && r.impl === 'pre', reason: reason as string })),
  oracle: bashGenTableOracle,
  run: (r) => RUNS[r.row as RowId](r.impl as Impl),
});

/** Every row of the oracle has its run (checked when the file is collected). */
for (const id of ROW_IDS) {
  if (typeof RUNS[id] !== 'function') throw new Error(`no run for ${id}`);
}
