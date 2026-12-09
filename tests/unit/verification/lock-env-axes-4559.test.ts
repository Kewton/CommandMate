/**
 * #4559 PR-3c-1: the environment's axes of the lock's bash (I-E1, I-E2). PR-3b's tests went red twice on a machine
 * whose environment chose another branch (a process's own group, the clock's resolution) — the scene had not fixed
 * the value. Here every value that differs by machine is handed by one mouth (lock-env-axes-4559-harness.ts) as a
 * fake command on the bash's PATH, and the table runs the four representative scenes (take, release, reap, hand
 * off) on the default arms, on every arm one axis away from it, and on every pair of date × pgid. The answer is the
 * default's but for the rows of the oracle's DIFFERS (each with its reason); xtrace shows the line of the arm that ran
 * and the calls file counts the fakes called (lock-env-axes-4559.oracle.ts).
 *
 * I-E2: the census of the environment's commands the lock's bash calls (the four sources, not the `.agents` copy)
 * is the oracle's COMMAND_AXIS, and their axes are the table's axes. Controls: a copy with an `uname` added is red
 * (a command without an axis), and a fake with one arm taken out is red (its row no longer answers the oracle).
 *
 * Everything runs under a private directory of os.tmpdir() (bench's `place`: HOME, TMPDIR, CM_VERIFY_LOCK_ROOT, …);
 * every bash and group a row starts is killed in afterEach (bench's I10).
 */
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest, type TableRow } from '../../helpers/table-test';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import {
  AXES,
  AXIS_NAMES,
  COMMAND_AXIS,
  ENV_WORDS,
  KEPT_COMBOS,
  NEUTRAL,
  ROW_COUNT,
  SCENES,
  envAxesOracle,
  envAxesTableOracle,
  keptCombo,
  type ArmsRow,
  type Axis,
  type Obs,
  type Scene,
} from './lock-env-axes-4559.oracle';
import { HOST_OF, armsSeen, callsOf, envFor, fakesOf, type Arms } from './lock-env-axes-4559-harness';
import { ALIVE, G, OLD, REPO, byPathChain, endOf, gensAt, genOfToken, installBench, liveGroup, namedChain, outVars, pathWithout, place, runBash } from './lock-bash-generation-bench-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

installBench();

// ------------------------------------------------------------------------------------------- the scenes

const ownerHost = (owner: string | null): string | null => {
  if (owner === null) return null;
  const json = /"host":"([^"]*)"/.exec(owner)?.[1];
  if (json !== undefined) return json;
  return /^host=(.*)$/m.exec(owner)?.[1] ?? null;
};

interface SceneRun {
  answer: Record<string, string | number | boolean | null>;
  err: string;
  calls: string;
}

/** The PATH's commands of a control: the fakes written, the commands dropped (replaces fakesOf(arms)). */
interface Override {
  fakes: Record<string, string>;
  drop: string[];
}

/** One scene on `arms`; `override` replaces the arm's fake commands (the controls). */
async function runScene(scene: Scene, arms: Arms, override?: Override): Promise<SceneRun> {
  const p = place(`env-${scene}`);
  const f = override ?? fakesOf(arms);
  const groups: Record<number, number> = {};
  let g = 0;
  if (scene === 'handoff') {
    g = liveGroup();
    groups[g] = g;
  }
  const bin = pathWithout(p, f.drop, f.fakes);
  const e = envFor(p, arms, bin, groups);
  switch (scene) {
    case 'acquire': {
      const lock = path.join(p.base, 'other', 'x.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      const chain = byPathChain(p, lock);
      const stale = path.join(`${chain}.tmp`, 'owner.stale-4559');
      fs.mkdirSync(path.dirname(stale), { recursive: true });
      fs.writeFileSync(stale, 'x\n');
      fs.utimesSync(stale, OLD, OLD);
      const r = await runBash('head', p, 'vr', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"; echo "TOKEN=$LOCK_TOKEN"', { ...e.env, L: lock });
      const v = outVars(r.out);
      const holder = genOfToken(chain, v.TOKEN);
      const gen = gensAt(chain).find((x) => x.name === holder);
      return {
        answer: { rc: Number(v.rc), holder, host: ownerHost(gen?.owner ?? null) === e.host ? 'self' : String(ownerHost(gen?.owner ?? null)), staleTmp: fs.existsSync(stale) ? 'kept' : 'removed' },
        err: r.err,
        calls: e.calls,
      };
    }
    case 'release': {
      const lock = path.join(p.base, 'other', 'x.lock');
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      const r = await runBash('head', p, 'ml', 'lock_acquire_path "$L" "${L%.lock}.queue" 0; echo "rc=$?"; lock_release_held "$L"; echo "R=$LRH_RESULT"', { ...e.env, L: lock });
      const v = outVars(r.out);
      return { answer: { rc: Number(v.rc), release: v.R ?? null, beacon: fs.existsSync(lock), end: endOf(byPathChain(p, lock), 1) }, err: r.err, calls: e.calls };
    }
    case 'reap': {
      const chain = namedChain(p, 's');
      const dir = path.join(chain, G(1));
      fs.mkdirSync(dir, { recursive: true });
      // a live pid (this process) whose record's lstart is another's and whose started_at is long ago: reused (§4.1)
      fs.writeFileSync(
        path.join(dir, 'owner'),
        [`pid=${ALIVE}`, `host=${e.host}`, 'token=S', 'started_at=1970-01-01T00:00:01Z', 'v=1', 'label=sup', 'lstart=Thu Jan  1 00:00:00 1970', 'g=1'].join('\n') + '\n',
      );
      const r = await runBash('head', p, 'ml', 'machine_lock_use_kv_codec; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/s.lock" "$CM_VERIFY_LOCK_ROOT/s.queue" 0; echo "TOKEN=$LOCK_TOKEN"', e.env);
      return { answer: { holder: genOfToken(chain, outVars(r.out).TOKEN), end1: endOf(chain, 1) }, err: r.err, calls: e.calls };
    }
    case 'handoff': {
      const r = await runBash(
        'head',
        p,
        'vr',
        // the caller's way (verify-run.sh run_gate_handoff, review r1 (6)): the child is a group only when ps says it leads
        // one (else stage group, nothing handed), then lock_publish_group's call — lock_hand_off <lock> <T0> $$ <G> (written
        // out: lock_publish_group is past the section the bench loads). LHO_STAGE starts unset, so a missing function is not ok.
        `lock_acquire x 0; echo "rc=$?"
if [ "$(lock_obs_pgid handoff-group "$CM_T_G")" != "$CM_T_G" ]; then STAGE=group
else LHO_STAGE=unset; lock_hand_off "$CM_VERIFY_LOCK_ROOT/x.lock" "$LOCK_TOKEN" "$$" "$CM_T_G"; STAGE=\${LHO_STAGE:-ok}; fi
echo "STAGE=$STAGE"`,
        { ...e.env, CM_T_G: String(g) },
      );
      const v = outVars(r.out);
      const gen = gensAt(namedChain(p, 'x')).find((x) => x.name === G(1));
      const beacon = path.join(p.root, 'x.lock', 'owner');
      const pgid = fs.existsSync(beacon) ? (/"pgid":(\d+)/.exec(fs.readFileSync(beacon, 'utf8'))?.[1] ?? null) : null;
      return { answer: { rc: Number(v.rc), stage: v.STAGE ?? null, h: gen?.h ?? -1, beaconPgid: pgid === null ? 'none' : Number(pgid) === g ? 'child' : pgid }, err: r.err, calls: e.calls };
    }
  }
}

const armsOfRow = (row: TableRow): Arms => {
  const a = {} as Record<Axis, string>;
  for (const k of AXIS_NAMES) a[k] = String(row[k]);
  return a as unknown as Arms;
};

async function observe(scene: Scene, arms: Arms, override?: Override): Promise<Obs> {
  const r = await runScene(scene, arms, override);
  const c = callsOf(r.calls);
  return { answer: r.answer, arms: armsSeen(r.err), called: c.called, strays: c.strays };
}

// ------------------------------------------------------------------------------------------- the table

const axes: Record<string, { values: readonly unknown[]; neutral: unknown; alike?: { value: unknown; reason: string }[] }> = {};
for (const a of AXIS_NAMES) axes[a] = { values: AXES[a], neutral: NEUTRAL[a] };
axes.hash.alike = [{ value: 'shasum', reason: 'with both, lock_obs_hash runs shasum first: a machine with shasum alone answers and runs as one with both (a change of that order is red on the both rows)' }];
axes.scene = { values: SCENES, neutral: 'acquire' };

const handle = defineTableTest<Obs>({
  name: '#4559 PR-3c-1: the env axes of the lock bash — each arm runs its line, the answer is the default’s but for the reasoned rows',
  axes,
  exclude: [{ when: (row) => !keptCombo(armsOfRow(row) as unknown as ArmsRow), reason: 'the rows run are the default, one axis away from it, and every pair of date × pgid (the contract’s decision)' }],
  oracle: envAxesTableOracle,
  run: (row) => observe(row.scene as Scene, armsOfRow(row)),
});

describe('#4559 PR-3c-1: the table’s own size', () => {
  it(`the table has ${ROW_COUNT} rows (${KEPT_COMBOS} arms rows × ${SCENES.length} scenes)`, () => {
    expect(handle.rows.length).toBe(ROW_COUNT);
    expect(new Set(handle.rows.map((r) => AXIS_NAMES.map((a) => r[a]).join(','))).size).toBe(KEPT_COMBOS);
  });
});

// ------------------------------------------------------------------------------------------- I-E2: the census

const SOURCES: { file: string; section?: [RegExp, RegExp] }[] = [
  // the lock's section and its continuation: one attempt's group check (run_gate_attempt's ps -o pgid=), the gate under
  // the lock (lock_publish_group, run_gate_handoff), up to the built-in env-clean (review r1 (4): not cut at gate execution)
  { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', section: [/^# --- machine-wide gate lock/m, /^# --- built-in env-clean/m] },
  { file: 'scripts/lib/machine-lock.sh' },
  { file: 'scripts/uat/run-lock.sh' },
  { file: 'scripts/agent-health/product/lib.sh' },
];

/** A bash text without its comments (a `#` at a line's start or after a blank, outside quotes). */
export function withoutComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let q: string | null = null;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q) {
          if (c === q) q = null;
          else if (c === '\\' && q === '"') i++;
          continue;
        }
        if (c === '\\') {
          i++;
          continue;
        }
        if (c === "'" || c === '"') q = c;
        else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

/**
 * The words of ENV_WORDS found at a command's place in `text`: at a line's start, after `$(`, a backquote, `|`, `;`,
 * `&`, `(`, `{`, a case arm's `)`, `then` / `do` / `else` / `elif` / `if` / `while` / `until`, and behind `!`,
 * `command` (`-v` / `-p`), `env`, `exec`, `time` or `VAR=v` — up to a blank, `)`, `;`, `|`, `&`, a closing backquote
 * or the line's end.
 */
export function envCommandsIn(text: string): Map<string, number> {
  const words = ENV_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(
    String.raw`(?:^|[;&|()\x60{]|\$\(|\b(?:then|do|else|elif|if|while|until)\s)\s*(?:(?:!|command(?:\s+-[vVp])?|env|exec|time)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(${words})(?=[\s);|&\x60]|$)`,
    'gm',
  );
  const found = new Map<string, number>();
  for (const m of withoutComments(text).matchAll(re)) found.set(m[1], (found.get(m[1]) ?? 0) + 1);
  return found;
}

function sourceText(root: string, s: (typeof SOURCES)[number]): string {
  const text = fs.readFileSync(path.join(root, s.file), 'utf8');
  if (!s.section) return text;
  const a = s.section[0].exec(text);
  const b = s.section[1].exec(text);
  if (!a || !b) throw new Error(`${s.file}: the lock section's marks are not found`);
  return text.slice(a.index, b.index);
}

/** The census over the four sources under `root`: command → the files calling it. */
export function census(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const s of SOURCES) for (const w of envCommandsIn(sourceText(root, s)).keys()) out.set(w, [...(out.get(w) ?? []), s.file]);
  return out;
}

/** Where the census and the table disagree: commands without an axis, axes without a command (empty: equal). */
export function censusGaps(found: Map<string, string[]>): string[] {
  const gaps: string[] = [];
  for (const [w, files] of found) if (!(w in COMMAND_AXIS)) gaps.push(`no axis: ${w} (${files.join(', ')})`);
  const axesFound = new Set([...found.keys()].filter((w) => w in COMMAND_AXIS).map((w) => COMMAND_AXIS[w]));
  for (const a of AXIS_NAMES) if (!axesFound.has(a)) gaps.push(`no command: axis ${a}`);
  for (const w of Object.keys(COMMAND_AXIS)) if (!found.has(w)) gaps.push(`not called: ${w}`);
  return gaps;
}

let tmp = '';
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = '';
});

/** The four sources copied under a private root (the controls change the copy, never the repository). */
function copySources(): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-env-axes-census-'));
  for (const s of SOURCES) {
    fs.mkdirSync(path.dirname(path.join(tmp, s.file)), { recursive: true });
    fs.copyFileSync(path.join(REPO, s.file), path.join(tmp, s.file));
  }
  return tmp;
}

describe('#4559 PR-3c-1 (I-E2): the environment’s commands the lock’s bash calls are the table’s axes', () => {
  it('the census of the four sources is COMMAND_AXIS, and its axes are the table’s', () => {
    const found = census(REPO);
    expect(censusGaps(found)).toEqual([]);
    expect([...found.keys()].sort()).toEqual(Object.keys(COMMAND_AXIS).sort());
    expect(new Set(Object.values(COMMAND_AXIS))).toEqual(new Set(AXIS_NAMES));
  });

  it('the census reads a command at its place, not a word in a comment, a variable or a text', () => {
    expect([...envCommandsIn('# uname -s\nx=1 # date\nstat=$(ps -o stat= -p 1)\ncase "$stat" in *) ;; esac\necho "the date"').keys()]).toEqual(['ps']);
    expect([...envCommandsIn('if ! command -v realpath >/dev/null; then :; fi').keys()]).toEqual(['realpath']);
    expect([...envCommandsIn('v=$(printf %s "$x" | LC_ALL=C shasum -a 256)').keys()]).toEqual(['shasum']);
    expect([...envCommandsIn('LOCK_HOST=$(hostname 2>/dev/null || echo unknown)').keys()]).toEqual(['hostname']);
    // review r1 (4): behind command / env / time, inside backquotes, in a case arm
    expect([...envCommandsIn('command date +%s').keys()]).toEqual(['date']);
    expect([...envCommandsIn('x=$(env LC_ALL=C stat -f %m -- f)').keys()]).toEqual(['stat']);
    expect([...envCommandsIn('time ps -o etime= -p 1').keys()]).toEqual(['ps']);
    expect([...envCommandsIn('h=`hostname`').keys()]).toEqual(['hostname']);
    expect([...envCommandsIn('case "$k" in\n  a) uname -s;;\n  b) sw_vers ;;\nesac').keys()]).toEqual(['uname', 'sw_vers']);
  });

  it('control: a copy with an `uname` added to one source is red (a command without an axis)', () => {
    const root = copySources();
    const f = path.join(root, 'scripts/lib/machine-lock.sh');
    fs.appendFileSync(f, '\nmachine_lock_os() { uname -s; }\n');
    expect(censusGaps(census(root))).toEqual(['no axis: uname (scripts/lib/machine-lock.sh)']);
  });

  it('control: a copy without the `hostname` call is red (an axis without a command)', () => {
    const root = copySources();
    const f = path.join(root, '.claude/skills/cmate-verify/scripts/verify-run.sh');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('LOCK_HOST=$(hostname 2>/dev/null || echo unknown)', 'LOCK_HOST=unknown'));
    expect(censusGaps(census(root))).toEqual(['no command: axis hostname', 'not called: hostname']);
  });
});

// ------------------------------------------------------------------------------------------- the hand-off's copy

/**
 * Review r2 (2): the handoff scene writes out the product's own decision (it cannot call run_gate_handoff, nor
 * lock_publish_group, past the section the bench loads). These are the product's lines it copies, as they are in the
 * product's files: a line that changes or goes is red here, so the scene's copy is brought along.
 */
export const HANDOFF_COPIED: readonly { file: string; text: string }[] = [
  // run_gate_handoff: the child is a group only when ps says it leads one
  { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', text: '  if [ "$(lock_obs_pgid handoff-group "$rgh_pid")" != "$rgh_pid" ]; then rgh_stage=group; fi\n' },
  // lock_publish_group: the hand-off to the group, from this shell
  { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', text: 'lock_publish_group() { # <lock-path> <T0> <G>\n  LPG_T1="$2-g$3"\n  lock_hand_off "$1" "$2" "$$" "$3"\n  LPG_STAGE=$LHO_STAGE\n}\n' },
  // run_lock_set_pid: the same check, stage group
  {
    file: 'scripts/uat/run-lock.sh',
    text: '    if [ "$(lock_obs_pgid handoff-group "$pgid")" != "$pgid" ]; then\n        RUN_LOCK_ERROR="run-lock: pid $pgid does not lead a process group of its own"\n        RUN_LOCK_STAGE=group\n',
  },
];

/** The copied lines not found as they are in the product's files under `root`. */
export const handoffCopyGone = (root: string): string[] =>
  HANDOFF_COPIED.filter((c) => !fs.readFileSync(path.join(root, c.file), 'utf8').includes(c.text)).map((c) => `${c.file}: ${c.text.split('\n')[0].trim()}`);

describe('#4559 PR-3c-1: the hand-off scene’s copy of the product’s decision is the product’s', () => {
  it('every copied line is in the product’s file as it is', () => {
    expect(handoffCopyGone(REPO)).toEqual([]);
  });
  for (const c of HANDOFF_COPIED) {
    it(`control: a copy of ${c.file} with one character changed in “${c.text.split('\n')[0].trim().slice(0, 40)}…” is red`, () => {
      const root = copySources();
      const f = path.join(root, c.file);
      const text = fs.readFileSync(f, 'utf8');
      const at = text.indexOf(c.text) + c.text.indexOf('handoff-group') + 'handoff'.length;
      expect(text.indexOf(c.text)).toBeGreaterThanOrEqual(0);
      // one character: handoff-group → handoff_group, or (lock_publish_group) "$$" → "$!" (split / join: no `$` patterns)
      const changed = c.text.includes('handoff-group') ? text.slice(0, at) + '_' + text.slice(at + 1) : text.split(c.text).join(c.text.split('"$$"').join('"$!"'));
      expect(changed).not.toBe(text);
      fs.writeFileSync(f, changed);
      expect(handoffCopyGone(root)).toEqual([`${c.file}: ${c.text.split('\n')[0].trim()}`]);
    });
  }
});

// ------------------------------------------------------------------------------------------- I-E1: the controls

/** The fields of an observation that differ from the oracle's: answer, arms.<axis>, called.<command>, strays. */
function diffOf(obs: Obs, exp: Obs): string[] {
  const d: string[] = [];
  if (!isDeepStrictEqual(obs.answer, exp.answer)) d.push('answer');
  for (const a of AXIS_NAMES) if (obs.arms[a] !== exp.arms[a]) d.push(`arms.${a}`);
  for (const c of new Set([...obs.called, ...exp.called])) if (obs.called.includes(c) !== exp.called.includes(c)) d.push(`called.${c}`);
  if (obs.strays.length > 0) d.push('strays');
  return d.sort();
}

/** The fake `cmd` with its arm `from` taken out: the fake answers as the arm `to` (its env read once, at the top). */
const withoutArm = (script: string, envVar: string, from: string, to: string): string => script.replace(/^#!\/bin\/bash\n/, `#!/bin/bash\n[ "$${envVar}" = ${from} ] && ${envVar}=${to}\n`);

describe('#4559 PR-3c-1 (I-E1): a fake with one arm taken out is red — on that axis’s field only, no stray', () => {
  const D: Arms = { ...(NEUTRAL as unknown as Arms) };
  /**
   * Every arm, taken out of its fake (it then answers as another arm, or the command is gone): `diff` is the exact set
   * of fields that change against the oracle (review r1 (5)) — the axis's arm and, where the scene's answer depends on
   * it, the answer and the calls of that axis's commands; nothing else, and no stray.
   */
  const cases: { name: string; scene: Scene; arms: Arms; edit: (o: Override) => void; diff: string[] }[] = [
    { name: 'date: the ms arm (`%3N` prints 3N)', scene: 'acquire', arms: D, edit: (o) => (o.fakes.date = withoutArm(o.fakes.date, 'CM_T_DATE_ARM', 'ms', 'sec')), diff: ['arms.date'] },
    { name: 'date: the sec arm (`%3N` prints ms)', scene: 'acquire', arms: { ...D, date: 'sec' }, edit: (o) => (o.fakes.date = withoutArm(o.fakes.date, 'CM_T_DATE_ARM', 'sec', 'ms')), diff: ['arms.date'] },
    {
      name: 'date: GNU’s parse (`-d <iso>` refused): started_at unread, the reused pid not reaped',
      scene: 'reap',
      arms: D,
      edit: (o) => (o.fakes.date = o.fakes.date.replace('ms:"-u -d "*" +%s") v=$(iso_s "$3") || exit 1; echo "$v";;', 'ms:"-u -d "*" +%s") echo "date: invalid date" >&2; exit 1;;')),
      diff: ['answer'],
    },
    {
      name: 'date: BSD’s parse (`-j -f` refused): started_at unread, the reused pid not reaped',
      scene: 'reap',
      arms: { ...D, date: 'sec' },
      edit: (o) => (o.fakes.date = o.fakes.date.replace('sec:"-u -j -f %Y-%m-%dT%H:%M:%SZ "*" +%s") v=$(iso_s "$5") || exit 1; echo "$v";;', 'sec:"-u -j -f %Y-%m-%dT%H:%M:%SZ "*" +%s") echo "date: illegal time format" >&2; exit 1;;')),
      diff: ['answer'],
    },
    { name: 'stat: the gnu arm (answers as BSD)', scene: 'acquire', arms: D, edit: (o) => (o.fakes.stat = withoutArm(o.fakes.stat, 'CM_T_STAT_ARM', 'gnu', 'bsd')), diff: ['arms.stat'] },
    { name: 'stat: the bsd arm (answers as GNU)', scene: 'acquire', arms: { ...D, stat: 'bsd' }, edit: (o) => (o.fakes.stat = withoutArm(o.fakes.stat, 'CM_T_STAT_ARM', 'bsd', 'gnu')), diff: ['arms.stat'] },
    { name: 'ps: the group arm (answers 1)', scene: 'handoff', arms: D, edit: (o) => (o.fakes.ps = withoutArm(o.fakes.ps, 'CM_T_PGID_ARM', 'group', 'one')), diff: ['answer', 'arms.pgid'] },
    { name: 'ps: the one arm (answers the group)', scene: 'handoff', arms: { ...D, pgid: 'one' }, edit: (o) => (o.fakes.ps = withoutArm(o.fakes.ps, 'CM_T_PGID_ARM', 'one', 'group')), diff: ['answer', 'arms.pgid'] },
    { name: 'hostname: the short arm (prints the dotted name)', scene: 'acquire', arms: D, edit: (o) => (o.fakes.hostname = o.fakes.hostname.replace('echo "$CM_T_HOSTNAME"', `echo ${HOST_OF.dotted}`)), diff: ['answer', 'arms.hostname'] },
    { name: 'hostname: the dotted arm (prints the short name)', scene: 'acquire', arms: { ...D, hostname: 'dotted' }, edit: (o) => (o.fakes.hostname = o.fakes.hostname.replace('echo "$CM_T_HOSTNAME"', `echo ${HOST_OF.short}`)), diff: ['answer', 'arms.hostname'] },
    {
      name: 'hash: both without shasum (sha256sum answers)',
      scene: 'release',
      arms: D,
      edit: (o) => {
        delete o.fakes.shasum;
        o.drop.push('shasum');
      },
      diff: ['arms.hash', 'called.sha256sum', 'called.shasum'],
    },
    {
      name: 'hash: shasum alone, taken out (no hash command: no by-path chain)',
      scene: 'release',
      arms: { ...D, hash: 'shasum' },
      edit: (o) => {
        delete o.fakes.shasum;
        o.drop.push('shasum');
      },
      diff: ['answer', 'arms.hash', 'called.shasum'],
    },
    {
      name: 'hash: sha256sum alone, taken out (no hash command: no by-path chain)',
      scene: 'release',
      arms: { ...D, hash: 'sha256sum' },
      edit: (o) => {
        delete o.fakes.sha256sum;
        o.drop.push('sha256sum');
      },
      diff: ['answer', 'arms.hash', 'called.sha256sum'],
    },
    {
      name: 'realpath: present, taken out (no chain: not taken, nothing handed)',
      scene: 'handoff',
      arms: D,
      edit: (o) => {
        delete o.fakes.realpath;
        o.drop.push('realpath');
      },
      diff: ['answer', 'arms.realpath', 'called.realpath'],
    },
  ];
  it('every arm of every axis has its control', () => {
    const covered = new Set(cases.map((c) => c.name.split(':')[0]));
    expect([...covered].sort()).toEqual(['date', 'hash', 'hostname', 'ps', 'realpath', 'stat']);
    for (const a of AXIS_NAMES) {
      const cmd = a === 'pgid' ? 'ps' : a;
      for (const arm of AXES[a]) expect(cases.some((c) => c.name.startsWith(`${cmd}:`) && c.arms[a] === arm), `${a}=${arm}`).toBe(true);
    }
  });
  for (const c of cases) {
    it(c.name, async () => {
      const base = fakesOf(c.arms);
      const o: Override = { fakes: { ...base.fakes }, drop: [...base.drop] };
      c.edit(o);
      const changed = [...new Set([...Object.keys(o.fakes), ...Object.keys(base.fakes)])].filter((k) => o.fakes[k] !== base.fakes[k]);
      expect(changed.length).toBe(1);
      const obs = await observe(c.scene, c.arms, o);
      expect(obs.strays).toEqual([]);
      expect(diffOf(obs, envAxesOracle(c.arms as unknown as ArmsRow, c.scene))).toEqual([...c.diff].sort());
    });
  }
});
