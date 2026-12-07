/**
 * #4559 PR-3b (redirect 5 §1-2, 7): the shared generator of the bash fault tables — the normal table
 * (lock-bash-fault-table-4559.test.ts: k = 1 and the last k) and the heavy one (lock-bash-fault-table-full-4559.test.ts:
 * every k). One scene per entry (the only hand-written part), a discovery run that counts the reaches (`<point>#0=EIO`
 * turns the per-point counting on and never fires), then one row per (entry, point, k, value). Each row runs the bash
 * entry and — for an entry of ENTRY_MAP — the sync JS core on a copy of the same scene with the same (point, k, errno),
 * and compares the answers (result, the unknown named, the disk's change). Temporary roots only (os.tmpdir()).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { enumerate, type Enumeration, type EntryRow } from './lock-bash-fault-enum-4559';
import { independentValues } from './lock-bash-fault-values-4559';
import { loadKvCodec } from './lock-bash-fault-kv-4559';
import { acquireRunLock } from '../../../src/lib/agent-health/run-lock';

export const REPO = path.resolve(__dirname, '../../..');
const HOST = os.hostname();
/** a pid past any pid_max: dead for kill -0 (bash) and process.kill (JS) */
export const DEAD = 2147480001;
const core = lockSync as unknown as Record<string, (...a: unknown[]) => unknown>;

// ------------------------------------------------------------------------------------------- the answer

export interface Answer {
  result: string;
  /** `<point> <errno>` (the errno through bash's vocabulary), or null */
  unknown: string | null;
  /** the disk's change, as names */
  disk: string[];
  /** the JS threw (#4288's form at the <lock>'s stage, read as not acquired by `jsThrown`) */
  thrown?: boolean;
  /** the JS's / TS's refusal text, where a row's rule reads it (ROW_RULES form-4288) */
  text?: string;
}

/** bash names an injected errno through lock_errno_text: a name without a text arm there is EUNKNOWN (#4288's vocabulary). */
export const BASH_TEXT_ERRNOS: Set<string> = (() => {
  const src = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8');
  const body = /\nlock_errno_text\(\) \{[^\n]*\n([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  return new Set([...body.matchAll(/^\s+(E[A-Z]+)\)/gm)].map((m) => m[1]));
})();
export const bashErrno = (code: string): string => (BASH_TEXT_ERRNOS.has(code) ? code : 'EUNKNOWN');

/** The disk as the rows compare it: each generation's owner token and end, the <lock>'s owner, the moved-aside records. */
interface DiskState {
  gens: Map<string, string>;
  lock: string;
  gone: string[];
  /** dot entries (temporaries) under the root, relative */
  tmps: Set<string>;
}
function diskState(root: string, lockName: string, known: Set<string>): DiskState {
  const gens = new Map<string, string>();
  const token = (file: string): string => {
    try {
      const t = fs.readFileSync(file, 'utf8');
      const m = /"token":"([^"]*)"/.exec(t) ?? /^token=(.*)$/m.exec(t);
      if (!m) return 'unreadable';
      return known.has(m[1]) ? m[1] : 'caller';
    } catch {
      return 'none';
    }
  };
  const chains: string[] = [];
  const tmps = new Set<string>();
  const walk = (d: string, rel: string): void => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith('.')) tmps.add(r);
      if (e.isDirectory() && e.name.endsWith('.gen') && (rel === '' || rel === 'by-path')) chains.push(path.join(d, e.name));
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(root, '');
  for (const c of chains) {
    for (const g of fs.readdirSync(c).filter((n) => /^g\d{12}$/.test(n))) {
      let end = 'open';
      try {
        end =
          fs
            .readFileSync(path.join(c, g, 'end'), 'utf8')
            .trim()
            .split(/\s+/)[0] || 'end';
      } catch {
        end = 'open';
      }
      gens.set(`${path.basename(c)}/${g}`, `${token(path.join(c, g, 'owner'))} ${end}`);
    }
  }
  const lockDir = path.dirname(path.join(root, lockName));
  const base = path.basename(lockName);
  let gone: string[] = [];
  try {
    gone = fs
      .readdirSync(lockDir)
      .filter((n) => n.startsWith(`${base}.gone-`))
      .map((n) => token(path.join(lockDir, n, 'owner')))
      .sort();
  } catch {
    gone = [];
  }
  return { gens, lock: token(path.join(root, lockName, 'owner')), gone, tmps };
}
function changes(pre: DiskState, now: DiskState): string[] {
  const out = new Set<string>();
  for (const [g, v] of now.gens) if (pre.gens.get(g) !== v) out.add(`${g.split('/')[1]} ${pre.gens.get(g) ?? 'new'} -> ${v}`);
  for (const g of pre.gens.keys()) if (!now.gens.has(g)) out.add(`${g.split('/')[1]} gone`);
  if (pre.lock !== now.lock) out.add(`lock ${pre.lock} -> ${now.lock}`);
  if (pre.gone.join(',') !== now.gone.join(',')) out.add(`aside [${pre.gone.join(',')}] -> [${now.gone.join(',')}]`);
  return [...out].sort();
}
/** The temporaries a run left (dot entries that were not there before), as names without their tokens. */
function tmpLeft(pre: DiskState, now: DiskState): string[] {
  return [...now.tmps]
    .filter((t) => !pre.tmps.has(t))
    .map((t) => t.replace(/g\d{12}/g, 'g<N>').replace(/(^|\/)(\.[a-z]+)[-.][^/]*$/, '$1$2*'))
    .sort();
}

/**
 * The unknown named by bash and by the JS are the same: one point, and one errno — or bash's EUNKNOWN for a name its
 * vocabulary has no text for (the seam reads an injected name back through lock_errno_text; #4288's 14 names).
 */
export function sameUnknown(bash: string | null, js: string | null): boolean {
  if (bash === js) return true;
  if (!bash || !js) return false;
  const [bp, be] = bash.split(' ');
  const [jp, je] = js.split(' ');
  return bp === jp && be === 'EUNKNOWN' && !BASH_TEXT_ERRNOS.has(je);
}
/**
 * §2's mapping, permanent rows (redirect 12 (1), the PM's disposition of redirect 10's divergence 1): where the JS throws
 * at the <lock>'s stage of an acquisition (#4288's known form, `jsThrown`), the generation it gave up ends `withdrawn`
 * in the JS and `released` in bash — both by design, and no reader tells the two words apart (both read `end`'s
 * presence only). Only this pair, only in this direction, only for these entries: never a general rewording.
 */
export const END_WORD_MAP: ReadonlyArray<{
  entries: readonly string[];
  bash: string;
  js: string;
  sources: { bash: string; js: string };
}> = [
  {
    // run_lock_acquire (redirect 14 D-1): bash's is lock_acquire_path, the TS's acquireRunLock is the core's
    // acquireMachineLockSync and takes its throw (run-lock.ts:302〜316) — the same pair from the same two places
    entries: ['lock_acquire', 'lock_acquire_path', 'run_lock_acquire'],
    bash: 'released',
    js: 'withdrawn',
    sources: {
      bash: 'verify-run.sh:3232 `lock_gen_give_up released` (design machine-lock-generation-4559 §6.1: the beacon wait past its deadline ends the generation `released`)',
      js: "machine-lock-sync.mjs:1979 `giveUpGen('withdrawn')` (design :77: an exception or an abort — the procedure's `finally` writes `withdrawn`)",
    },
  },
];

/** The JS disk's change read through END_WORD_MAP: only when the row's entry is listed and the JS threw. */
export function mappedJsDisk(entry: string | undefined, j: Answer): string[] {
  const m = entry === undefined || !j.thrown ? undefined : END_WORD_MAP.find((x) => x.entries.includes(entry));
  if (!m) return j.disk;
  return j.disk.map((d) => (d.endsWith(` ${m.js}`) && / new -> caller /.test(d) ? `${d.slice(0, -m.js.length)}${m.bash}` : d));
}

export const sameAnswer = (b: Answer, j: Answer, entry?: string): boolean =>
  b.result === j.result && sameUnknown(b.unknown, j.unknown) && JSON.stringify(b.disk) === JSON.stringify(mappedJsDisk(entry, j));

// ------------------------------------------------------------------------------------------- the scenes

/** Where the entry is defined and how a scene's bash loads it. */
export type Load = 'core' | 'ml' | 'rl' | 'lib';
const PREAMBLE: Record<Load, string> = {
  core: `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$CM_T_REPO/.claude/skills/cmate-verify/scripts/verify-run.sh")"`,
  ml: '. "$CM_T_REPO/scripts/lib/machine-lock.sh" || exit 90; machine_lock_load || exit 91',
  rl: '. "$CM_T_REPO/scripts/uat/run-lock.sh" || exit 90',
  lib: '. "$CM_T_REPO/scripts/agent-health/product/lib.sh" || exit 90',
};

export interface Scene {
  load: Load;
  /** the lock's path under the root (default x.lock) */
  lock?: string;
  /** the scene's tokens (anything else on disk is the caller's) */
  tokens: string[];
  prepare: (root: string) => void;
  /**
   * the bash, after the load; calls `fault_on` where the entry starts (the injection — and the counting of the reaches —
   * is off before it: a scene's own setup, an acquisition, is not the entry's) and prints R=<result>
   */
  bash: string;
  /** the JS counterpart (ENTRY_MAP), on its own copy; `arm` starts the injection, as fault_on does */
  js?: (
    root: string,
    fault: (point: string, target?: string) => string | undefined,
    warn: (line: string) => void,
    arm: () => void,
  ) => { result: string; unknown: string | null; thrown?: boolean; text?: string };
}

const ownerText = (kv: boolean, owner: Record<string, unknown>): string =>
  kv
    ? `${Object.entries({ host: HOST, ...owner })
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\nstarted_at=2026-12-07T00:00:00Z\nv=1\n`
    : JSON.stringify({ host: HOST, acquiredAt: 0, v: 1, ...owner });
const gen = (root: string, chain: string, n: number, owner: Record<string, unknown> | null, kv = false): void => {
  const d = path.join(root, chain, `g${String(n).padStart(12, '0')}`);
  fs.mkdirSync(d, { recursive: true });
  if (owner) fs.writeFileSync(path.join(d, 'owner'), ownerText(kv, { ...owner, g: n }));
};
const beacon = (dir: string, owner: Record<string, unknown>, kv = false): void => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), ownerText(kv, owner));
};
/** A dead holder D of generation 1 (the JSON codec: the verify gate's; kv: run-lock's and supervisor.lock's). */
const deadHolder =
  (lock = 'x.lock', kv = false) =>
  (root: string): void => {
    gen(root, lock.replace(/\.lock$/, '.gen'), 1, { pid: DEAD, token: 'D' }, kv);
    beacon(path.join(root, lock), { pid: DEAD, token: 'D', g: 1 }, kv);
  };
const jsAnswer = (r: { acquired?: boolean; result?: string; unknown?: { point: string; code: string } }): { result: string; unknown: string | null } => ({
  result: r.result ?? (r.acquired ? 'acquired' : 'not acquired'),
  unknown: r.unknown ? `${r.unknown.point} ${r.unknown.code}` : null,
});
const UNKNOWN_LINE = /point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/;
/** #4288's known form: the JS throws on the <lock>'s points where bash answers not acquired and names the point. */
const jsThrown = (err: unknown): { result: string; unknown: string | null; thrown: true } => {
  const u = UNKNOWN_LINE.exec((err as Error).message ?? '');
  return {
    result: 'not acquired',
    unknown: u ? `${u[1]} ${u[2]}` : `throws ${(err as NodeJS.ErrnoException).code}`,
    thrown: true,
  };
};
const withRoot = <T>(root: string, f: () => T): T => {
  const was = process.env.CM_VERIFY_LOCK_ROOT;
  process.env.CM_VERIFY_LOCK_ROOT = root;
  try {
    return f();
  } finally {
    if (was === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
    else process.env.CM_VERIFY_LOCK_ROOT = was;
  }
};
type Handle = {
  acquired: boolean;
  release: () => string;
  handOff: (pid: number, pgid: number) => { ok: boolean; stage?: string };
  unknown?: { point: string; code: string };
};
const acquire = (root: string, opts: Record<string, unknown>, fault: (p: string, t?: string) => string | undefined, warn: (l: string) => void): Handle =>
  core.acquireMachineLockSync('x', {
    root,
    timeoutMs: 0,
    pollMs: 10,
    warn,
    hooks: { fault },
    ...opts,
  }) as Handle;
const jsAcquire =
  (opts: Record<string, unknown> = {}) =>
  (
    root: string,
    fault: (p: string, t?: string) => string | undefined,
    warn: (line: string) => void,
    arm: () => void,
  ): { result: string; unknown: string | null; thrown?: boolean } =>
    withRoot(root, () => {
      arm();
      try {
        return jsAnswer(acquire(root, opts, fault, warn));
      } catch (err) {
        return jsThrown(err);
      }
    });
/**
 * A JS release() that throws (a delete or an `end` that failed: machine-lock-sync.mjs `release`, named in the thrown
 * text) is read as its TS caller reads it — `deferred` (run-lock.ts `release`, "nothing was claimed released") — with
 * the point and errno the text names.
 */
const jsRelease = (h: Handle): { result: string; unknown: string | null } => {
  try {
    return { result: h.release(), unknown: null };
  } catch (err) {
    const p = /\(point=([a-z0-9-]+)\)/.exec((err as Error).message ?? '');
    return {
      result: 'deferred',
      unknown: p ? `${p[1]} ${(err as NodeJS.ErrnoException).code}` : null,
    };
  }
};
/** The JS holds the lock first (no injection), then the entry runs armed. */
const jsHeld =
  (then: (h: Handle) => { result: string; unknown: string | null }, opts: Record<string, unknown> = {}) =>
  (root: string, fault: (p: string, t?: string) => string | undefined, warn: (line: string) => void, arm: () => void): { result: string; unknown: string | null } =>
    withRoot(root, () => {
      const h = acquire(root, opts, fault, warn);
      if (!h.acquired) return { result: 'setup: not acquired', unknown: null };
      arm();
      return then(h);
    });
const R = (v: string): string => `echo "R=${v}"`;
const RC = 'R=$?; echo "R=rc$R"';
let kvCodec: ReturnType<typeof loadKvCodec> | null = null;
const KV = (): ReturnType<typeof loadKvCodec> => (kvCodec ??= loadKvCodec(REPO));
/** this shell's process group, for a hand-off to a group that is alive */
const MY_PGID = 'MY_PGID=$(ps -o pgid= -p $$ | tr -d " ")';
/** this process's group, for the JS's hand-off */
const MY_JS_PGID = Number(
  spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], {
    encoding: 'utf8',
  }).stdout.trim(),
);

export const BASH_SCENARIOS: Record<string, Scene> = {
  // -------------------------------------------------------------------- core: the verify gate's section
  lock_acquire: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_acquire x 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    js: jsAcquire(),
  },
  lock_acquire_path: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    js: (root, fault, warn, arm) => jsAcquire({ lockPath: path.join(root, 'x.lock') })(root, fault, warn, arm),
  },
  lock_recover_only: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; ${R('${LRO_RESULT:-rc$?}')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.recoverIfDead(path.join(root, 'x.lock'), {
            timeoutMs: 0,
            warn,
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  lock_release_as_head: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 D; ${R('$LRAH_RESULT')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.releaseAsHead(path.join(root, 'x.lock'), ['D'], {
            timeoutMs: 0,
            warn,
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  lock_release: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; fault_on; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; ${RC}`,
    // the core's lock_release answers its return code only (0: released, or nothing of this run's is left; 1: kept):
    // the JS's word is read the same way
    js: jsHeld((h) => {
      const r = jsRelease(h);
      return { ...r, result: ['released', 'kept', 'none'].includes(r.result) ? 'rc0' : 'rc1' };
    }),
  },
  lock_hand_off: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${MY_PGID}; lock_acquire x 0 || { ${R('setup')}; exit 0; }; fault_on; lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ "$MY_PGID"; ${R('${LHO_STAGE:-ok}')}`,
    js: jsHeld((h) => {
      const r = h.handOff(process.pid, MY_JS_PGID);
      return { result: r.ok ? 'ok' : (r.stage ?? 'failed'), unknown: null };
    }),
  },
  lock_cleanup_on_exit: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; fault_on; lock_cleanup_on_exit; ${R('done')}`,
  },
  lock_process_undrained: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; LOCK_UNDRAINED="$LOCK_PATH$LOCK_TAB$LOCK_TOKEN$LOCK_TAB${DEAD}
"; fault_on; lock_process_undrained; [ -z "$LOCK_UNDRAINED" ] && R=released || R=kept; ${R('$R')}`,
  },
  lock_release_own_gone: {
    load: 'core',
    tokens: ['T'],
    prepare: (root) => beacon(path.join(root, 'x.lock.gone-T-1'), { pid: DEAD, token: 'T' }),
    bash: `fault_on; lock_release_own_gone "$CM_VERIFY_LOCK_ROOT/x.lock" T; ${R('done')}`,
  },
  lock_recover_judged: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_recover_judged "$CM_VERIFY_LOCK_ROOT/x.lock" D ${DEAD} lock-owner; ${R('$LRC_RESULT')}`,
  },
  lock_reclaim_gone: {
    load: 'core',
    tokens: ['D'],
    prepare: (root) => {
      fs.mkdirSync(path.join(root, 'x.lock'), { recursive: true });
      fs.utimesSync(path.join(root, 'x.lock'), new Date(0), new Date(0));
      beacon(path.join(root, 'x.lock.gone-D-1'), { pid: DEAD, token: 'D' });
    },
    bash: `fault_on; lock_reclaim_gone "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.lock.gone-D-1" D 1; R=$?; ${R('rc$R${LRG_HALF:+ $LRG_HALF}')}`,
  },
  lock_ticket_retirable: {
    load: 'core',
    tokens: [],
    prepare: (root) => {
      fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'x.queue', '000000000001'),
        JSON.stringify({
          token: 'Q',
          host: HOST,
          pid: DEAD,
          createdAt: 0,
          deadline: 0,
        }),
      );
    },
    bash: `fault_on; W=$(lock_ticket_retirable "$CM_VERIFY_LOCK_ROOT/x.queue/000000000001" "$(lock_now_ms)") || W=no; ${R('$W')}`,
  },
  lock_take_ticket: {
    load: 'core',
    tokens: [],
    prepare: (root) => fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true }),
    bash: `LOCK_TOKEN=Q; T="$CM_VERIFY_LOCK_ROOT/x.queue/.t-Q"; printf '{"token":"Q","host":"%s","pid":%s}\\n' "$LOCK_HOST" $$ > "$T"; fault_on; lock_take_ticket "$CM_VERIFY_LOCK_ROOT/x.queue" "$T"; RC=$?; rm -f "$T"; ${R('rc$RC${LOCK_TICKET:+ ticket}${LTT_UNKNOWN:+ unknown $LTT_UNKNOWN}')}`,
  },
  lock_collect_garbage: {
    load: 'core',
    tokens: [],
    prepare: (root) => {
      const q = path.join(root, 'x.queue');
      fs.mkdirSync(q, { recursive: true });
      fs.writeFileSync(path.join(q, '000000000001'), '{"done":true,"token":"A","doneAt":0}\n');
      fs.writeFileSync(path.join(q, '000000000002'), '{"done":true,"token":"B","doneAt":0}\n');
    },
    bash: `fault_on; lock_collect_garbage "$CM_VERIFY_LOCK_ROOT/x.queue"; ${R('$(ls "$CM_VERIFY_LOCK_ROOT/x.queue" | tr "\\n" " ")')}`,
  },
  lock_drain_group: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_drain_group ${DEAD} 0; ${RC}`,
  },
  lock_stop_gate: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_stop_gate ${DEAD} ""; ${RC}`,
  },
  lock_wait_head: {
    load: 'core',
    tokens: [],
    prepare: (root) => fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true }),
    bash: `LOCK_TOKEN=Q; fault_on; lock_wait_head "$CM_VERIFY_LOCK_ROOT/x.queue" 0; RC=$?; lock_retire_own_ticket; ${R('rc$RC${LWH_BLOCKER:+ blocked}')}`,
  },
  lock_child_wait: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `G="$CM_VERIFY_LOCK_ROOT/go"; A="$CM_VERIFY_LOCK_ROOT/ack"; mkdir "$G"; fault_on; lock_child_wait "$G" "$A" $(( $(date +%s) + 5 )) $$; ${RC}`,
  },
  // -------------------------------------------------------------------- ml: scripts/lib/machine-lock.sh (D12)
  lock_release_held: {
    load: 'ml',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 || { ${R('setup')}; exit 0; }; fault_on; lock_release_held "$CM_VERIFY_LOCK_ROOT/x.lock"; ${R('$LRH_RESULT')}`,
    js: (root, fault, warn, arm) =>
      jsHeld(jsRelease, {
        lockPath: path.join(root, 'x.lock'),
      })(root, fault, warn, arm),
  },
  // -------------------------------------------------------------------- rl: scripts/uat/run-lock.sh
  run_lock_acquire: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; run_lock_acquire t $$ T0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    js: (root, fault, _warn, arm) =>
      withRoot(root, () => {
        arm();
        const r = acquireRunLock({
          label: 't',
          token: 'T0',
          env: {
            CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
            CM_VERIFY_LOCK_ROOT: root,
          },
          fault: (p) => fault(p),
        });
        const u = r.ok ? null : UNKNOWN_LINE.exec(r.error);
        return {
          result: r.ok ? 'acquired' : 'not acquired',
          unknown: u ? `${u[1]} ${u[2]}` : null,
          ...(r.ok ? {} : { text: r.error }),
          // the TS takes the core's throw and answers it as a refusal (run-lock.ts:314〜316: "ロックを作れない（<dir>）: <the thrown text>")
          ...(!r.ok && r.error.startsWith('ロックを作れない（') ? { thrown: true } : {}),
        };
      }),
  },
  run_lock_set_pid: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    // the protected process: a child that leads its own group (job control), stopped when the scene ends
    bash: `run_lock_acquire t $$ T0 || { ${R('setup')}; exit 0; }; set -m; sleep 30 & CH=$!; set +m; fault_on; run_lock_set_pid T0 $CH $CH "$CM_VERIFY_LOCK_ROOT/go"; R=$?; kill -9 $CH 2>/dev/null; wait $CH 2>/dev/null; ${R('rc$R${RUN_LOCK_STAGE:+ $RUN_LOCK_STAGE}')}`,
  },
  run_lock_release: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    bash: `run_lock_acquire t $$ T0 || { ${R('setup')}; exit 0; }; fault_on; run_lock_release T0; ${R('$RUN_LOCK_RESULT')}`,
    js: (root, fault, _warn, arm) =>
      withRoot(root, () => {
        let armed = false;
        const r = acquireRunLock({
          label: 't',
          token: 'T0',
          env: {
            CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
            CM_VERIFY_LOCK_ROOT: root,
          },
          fault: (p) => (armed ? fault(p) : undefined),
        });
        if (!r.ok) return { result: 'setup', unknown: null };
        arm();
        armed = true;
        return { result: r.release(), unknown: null };
      }),
  },
  run_lock_release_as_head: {
    load: 'rl',
    tokens: ['D'],
    prepare: deadHolder('x.lock', true),
    bash: `RUN_LOCK_HEAD_BUDGET=0; fault_on; run_lock_release_as_head D; ${R('$RUN_LOCK_RESULT')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.releaseAsHead(path.join(root, 'x.lock'), ['D'], {
            timeoutMs: 0,
            warn,
            ownerCodec: KV(),
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  // -------------------------------------------------------------------- lib: scripts/agent-health/product/lib.sh
  product_lock_acquire: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; product_lock_acquire t; ${R('$PRODUCT_LOCK_RESULT')}`,
  },
  product_lock_release: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: [],
    prepare: () => {},
    bash: `product_lock_acquire t || { ${R('setup')}; exit 0; }; fault_on; product_lock_release; ${R('$PRODUCT_LOCK_RESULT')}`,
  },
  product_lock_recover_only: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: ['D'],
    prepare: deadHolder('supervisor.lock', true),
    bash: `PRODUCT_LOCK_GUARD_BUDGET_SEC=0; fault_on; product_lock_recover_only; ${R('$PRODUCT_LOCK_RESULT')}`,
  },
};

// ------------------------------------------------------------------------------------------- the runs

export interface Run extends Answer {
  reach: Map<string, number>;
  err: string;
  /** the temporaries this run left (§2.4.4) */
  tmpLeft: string[];
}

function freshBase(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lock-bash-fault-${tag}-`));
}

/** One bash run of `scene` with `spec` (CM_VERIFY_TEST_OBS_FAULT_FILE, written by fault_on where the entry starts). */
export function runBashScene(scene: Scene, spec: string): Run {
  const b = freshBase('b');
  try {
    const root = path.join(b, 'locks');
    const pause = path.join(b, 'pause');
    for (const d of [root, pause, path.join(b, 'home'), path.join(b, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(b, 'spec'), spec);
    scene.prepare(root);
    const lock = scene.lock ?? 'x.lock';
    const known = new Set(scene.tokens);
    const pre = diskState(root, lock, known);
    const script = `${PREAMBLE[scene.load]}\nfault_on() { cat "$CM_T_SPEC" > "$CM_VERIFY_TEST_OBS_FAULT_FILE"; }\n${scene.bash}\necho "U=$LOCK_UNKNOWN"`;
    const r = spawnSync('/bin/bash', ['-c', script], {
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(b, 'home'),
        TMPDIR: path.join(b, 'tmp'),
        LANG: 'C',
        CM_VERIFY_LOCK_ROOT: root,
        CM_VERIFY_TEST_HANDOFF_DIR: pause,
        CM_VERIFY_TEST_OBS_FAULT_FILE: path.join(b, 'armed'),
        CM_T_SPEC: path.join(b, 'spec'),
        CM_T_REPO: REPO,
        CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
        PRODUCT_BASE: root,
      },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const reach = new Map<string, number>();
    for (const f of fs.readdirSync(pause)) if (f.endsWith('.obs')) reach.set(f.slice(0, -4), fs.readFileSync(path.join(pause, f), 'utf8').split('\n').filter(Boolean).length);
    const result = /^R=(.*)$/m.exec(r.stdout)?.[1] ?? `exit ${r.status}`;
    // the unknown named: the section's LOCK_UNKNOWN, else the first line of stderr that names a point and an errno
    // (D5/D6 name theirs in the deferred / kept lines, as the JS's warn)
    const u =
      /^U=point=([a-z0-9-]+) path=.* errno=([A-Z]+)$/m.exec(r.stdout) ??
      /point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/.exec(r.stderr) ??
      /unknown: ([a-z0-9-]+) ([A-Z]+)\)/.exec(r.stderr) ??
      /unknown:([a-z0-9-]+):([A-Z]+)/.exec(r.stderr);
    const now = diskState(root, lock, known);
    return {
      result,
      unknown: u ? `${u[1]} ${u[2]}` : null,
      disk: changes(pre, now),
      reach,
      err: r.stderr,
      tmpLeft: tmpLeft(pre, now),
    };
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

/** The JS counterpart on a copy of the scene, the k-th `point` (counted once armed) answering `code`. */
export function runJsScene(
  scene: Scene,
  plan: { point: string; k: number; code: string; span?: number } | null,
): Answer & { reach: Map<string, number>; warned: string[] } {
  const b = freshBase('j');
  try {
    const root = path.join(b, 'locks');
    fs.mkdirSync(root, { recursive: true });
    scene.prepare(root);
    const lock = scene.lock ?? 'x.lock';
    const known = new Set(scene.tokens);
    const pre = diskState(root, lock, known);
    const reach = new Map<string, number>();
    let armed = false;
    const fault = (point: string): string | undefined => {
      if (!armed) return undefined;
      const k = (reach.get(point) ?? 0) + 1;
      reach.set(point, k);
      // a REREAD row (ROW_RULES) injects the JS's every read of the same judgement: k … k + span − 1
      return plan && plan.point === point && k >= plan.k && k < plan.k + (plan.span ?? 1) ? plan.code : undefined;
    };
    const warned: string[] = [];
    const a = (scene.js as NonNullable<Scene['js']>)(
      root,
      fault,
      (line) => warned.push(String(line)),
      () => {
        armed = true;
      },
    );
    // the unknown named: the result's, else the first warn line that names a point and an errno (as bash's stderr is read)
    const w = a.unknown ? null : warned.map((l) => UNKNOWN_LINE.exec(l)).find(Boolean);
    return {
      ...a,
      unknown: a.unknown ?? (w ? `${w[1]} ${w[2]}` : null),
      disk: changes(pre, diskState(root, lock, known)),
      reach,
      warned,
    };
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------- the rows

let enumCache: Enumeration | null = null;
export const ENUM = (): Enumeration => (enumCache ??= enumerate(REPO));

/** The values to inject at a point reached from `row` (R3): the enumerator's ∪ the independent reading, over its sites. */
export function valuesOf(row: EntryRow, point: string): string[] {
  const e = ENUM();
  const sites = row.sites.filter((s) => s[3] === point);
  const ind = independentValues(REPO, sites);
  const v = new Set<string>();
  for (const s of sites) {
    for (const x of e.values.get(s.join('|')) ?? ['EIO']) v.add(x);
    for (const x of ind.get(s.join('|')) ?? []) v.add(x);
  }
  if (v.size === 0) v.add('EIO');
  return [...v].sort();
}

export interface FaultRow {
  entry: string;
  point: string;
  k: number;
  code: string;
}

/** The discovery spec: every point counted, none fired. */
export const discoverySpec = (): string =>
  ENUM()
    .points.map((p) => `${p}#0=EIO`)
    .join(' ');

/** The rows of `entry`: every reached (point, k) — `ks: 'ends'` keeps k = 1 and the last k (the normal table). */
export function rowsOf(entry: string, reach: Map<string, number>, ks: 'ends' | 'all'): FaultRow[] {
  const row = ENUM().rows.find((r) => r.entry === entry);
  if (!row) throw new Error(`no entry ${entry}`);
  const out: FaultRow[] = [];
  for (const [point, n] of [...reach].sort()) {
    const kk = ks === 'all' ? Array.from({ length: n }, (_, i) => i + 1) : [...new Set([1, n])];
    for (const k of kk) for (const code of valuesOf(row, point)) out.push({ entry, point, k, code });
  }
  return out;
}

/**
 * The working-only named divergences from the JS of this tree (redirect 9/10): taken out by the leader's rebase after
 * PR-3a2 is merged; never in the tree that is merged.
 */
export const KNOWN_DIVERGENCE: Array<{
  entry: string;
  when: (r: FaultRow) => boolean;
  why: string;
}> = [
  {
    entry: 'lock_release_as_head',
    when: () => false,
    why: 'D5 self: JS releaseAsHead judges the <lock> without the self rule (fixed by PR-3a2)',
  },
  {
    entry: '*',
    when: (r) => r.point === 'list-queue',
    why: 'JS takeTicket lists the queue again and names nothing (before PR-3a2 B, 340a49f1e)',
  },
];

// ------------------------------------------------------------------------------------------- the rows' rules

/** machine-lock-sync.mjs's RELEASE_READ_TRIES, read from the source (a change of it is followed). */
export const RELEASE_READ_TRIES: number = (() => {
  const m = /\nconst RELEASE_READ_TRIES = (\d+);/.exec(fs.readFileSync(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'), 'utf8'));
  if (!m) throw new Error('RELEASE_READ_TRIES not found in machine-lock-sync.mjs');
  return Number(m[1]);
})();

/** The holding of a scene whose entry was to release it, left as it was: the generation open, the <lock> the caller's. */
export const HOLDING_KEPT = ['g000000000001 new -> caller open', 'lock none -> caller'];

export type RowRuleKind = 'form-4288' | 'unnamed-4795' | 'reread' | 'bash-only';
export interface RowRule {
  entry: string;
  points: readonly string[];
  kind: RowRuleKind;
  why: string;
  sources: readonly string[];
  /** unnamed-4795: the way each point is reached, the ground of the cause (redirect 15: #4795's rows are cut by the cause) */
  reached?: Readonly<Record<string, string>>;
  /** with REREAD's injection of the JS (every read of the judgement) */
  reread?: boolean;
  /** bash-only: the disk the row must leave (default HOLDING_KEPT) and the answer */
  expect?: { result?: string; disk: readonly string[] };
}

/**
 * The rows read by a rule of their own (redirect 14, the PM's disposition of D-2 … D-5). Each is for its entry and its
 * points only; every other row is compared by `sameAnswer` (and END_WORD_MAP).
 */
export const ROW_RULES: readonly RowRule[] = [
  {
    entry: 'run_lock_acquire',
    points: ['owner-pid'],
    kind: 'form-4288',
    why: "D-2: the TS run-lock's refusal at owner-pid is #4288's form — not taken, the disk unchanged, the text \"pid N is not this process\". owner-pid is a comparison in the core (ownerPid against process.pid), not an observation: the one unknown that occurs is EINVAL (another pid); EIO / ENOENT occur only by injection. Every value is still run (the answer and the disk compared).",
    sources: [
      'machine-lock-sync.mjs:1753〜1755 (owner-pid: the comparison)',
      'run-lock.ts:318〜320 (the TS text)',
      'docs/design/machine-lock-generation-4559.md:381 (naming is required of the chain\'s points; #4288\'s keep #4288\'s answer)',
      'docs/design/verify-lock-holder-group-4288.md:323 (owner-pid is #4288\'s point)',
    ],
  },
  {
    entry: 'run_lock_release',
    points: ['end-link', 'end-tmp', 'gen-tmp-mkdir', 'holder-read', 'release-owner'],
    kind: 'unnamed-4795',
    // redirect 15 (D-7): release-owner is in #4795 too — the same cause; injected at every read (REREAD, D-4)
    reread: true,
    reached: {
      'end-link': "release() → finishEnd (the generation's end): the throw → run-lock.ts:336〜342 deferred, no warn",
      'end-tmp': "release() → finishEnd → the end's tmp: deferred, warned to the core's default warn (run-lock.ts:302〜313 passes none)",
      'gen-tmp-mkdir': "release() → finishEnd → the generation's tmp dir: deferred, warned to the default warn",
      'holder-read': "release() → readGenRecords (§4.2's judgement of the holding): deferred, warned to the default warn",
      'release-owner': "release() → the owner's read, RELEASE_READ_TRIES times: deferred, warned to the default warn",
    },
    why: "D-3 (#4795, the TS's defect, P3): the TS run-lock names nothing of the chain's unknown on its release — acquireRunLock passes no warn to the core and its release turns a throw into deferred. Fixed here as it is: the answer and the disk must match bash's, and the TS must name nothing (when #4795 names them, these rows go red and are rewritten there).",
    sources: ['run-lock.ts:302〜313 (no warn passed)', 'machine-lock-sync.mjs:1706 (the core\'s default warn does nothing)', 'run-lock.ts:336〜342 (release: a throw is deferred)'],
  },
  ...(['lock_release', 'lock_release_held'] as const).map(
    (entry): RowRule => ({
      entry,
      points: ['release-owner'],
      kind: 'reread',
      why: "D-4 (REREAD, design v4 §2.4.1): the JS's release() reads release-owner up to RELEASE_READ_TRIES times in one call (#4558); bash reads it once. The JS is injected at every read of the judgement (k … k + RELEASE_READ_TRIES − 1): both answer deferred, the <lock> and the generation kept, the point named.",
      sources: ['machine-lock-sync.mjs:2077〜2078 (the reads)', 'machine-lock-sync.mjs:94 (RELEASE_READ_TRIES)'],
    }),
  ),
  {
    entry: 'lock_release_held',
    points: ['pid'],
    kind: 'bash-only',
    why: "D-5: kill -0 of the caller's own $$ (machine-lock.sh:357, the main shell removes its own record only when it is shown alive): the JS compares process.pid and observes nothing. The bash row is checked by the general rule: the holder is not mistaken, the <lock> and the generation stay (HOLDING_KEPT), no second holder.",
    sources: ['scripts/lib/machine-lock.sh:357'],
  },
  {
    entry: 'run_lock_release',
    points: ['pid'],
    kind: 'bash-only',
    why: "D-6 (redirect 15 and its follow-up): the same observation (machine-lock.sh:357) through run_lock_release. needs-head, then run_lock_release releases its own record as the head (D5, RUN_LOCK_RELEASING): released, the <lock> gone, the generation ended `dead` — D5's word, as the JS's D5 ends its own with endDeadGen (releaseAsHead). Fixed with that word: a field left open would be a hole in the table.",
    sources: ['scripts/lib/machine-lock.sh:357', 'scripts/uat/run-lock.sh:577〜584 (needs-head → lock_release_as_head)', 'machine-lock-sync.mjs releaseAsHead → endDeadGen'],
    expect: { result: 'released', disk: ['g000000000001 new -> caller dead'] },
  },
];
export const ruleOf = (r: { entry: string; point: string }): RowRule | undefined => ROW_RULES.find((x) => x.entry === r.entry && x.points.includes(r.point));
/** How many of the JS's reads a row injects (REREAD: every read of the judgement). */
export const jsSpan = (r: { entry: string; point: string }): number => {
  const rule = ruleOf(r);
  return rule?.kind === 'reread' || (rule?.reread && r.point === 'release-owner') ? RELEASE_READ_TRIES : 1;
};

/** A row's verdict: the bash run against the JS's (null for a bash-only row or entry), through the row's rule. */
export function judgeRow(r: FaultRow, b: Answer, j: Answer | null): { ok: boolean; why: string } {
  const rule = ruleOf(r);
  const same = (x: Answer, y: Answer): boolean => x.result === y.result && JSON.stringify(x.disk) === JSON.stringify(mappedJsDisk(r.entry, y));
  switch (rule?.kind) {
    case 'bash-only': {
      const want = rule.expect ?? { disk: HOLDING_KEPT };
      return {
        ok: JSON.stringify(b.disk) === JSON.stringify(want.disk) && (want.result === undefined || b.result === want.result),
        why: `${rule.kind}: ${b.result} disk ${JSON.stringify(b.disk)}`,
      };
    }
    case 'form-4288':
      if (!j) return { ok: false, why: 'form-4288 without the JS' };
      return {
        ok: same(b, j) && b.result === 'not acquired' && b.unknown?.split(' ')[0] === r.point && /\bpid \d+ is not this process\b/.test(j.text ?? ''),
        why: `form-4288: bash ${b.result}|${b.unknown} js ${j.result}|${j.text ?? ''}`,
      };
    case 'unnamed-4795':
      if (!j) return { ok: false, why: 'unnamed-4795 without the JS' };
      if (b.unknown === null) return { ok: sameAnswer(b, j, r.entry), why: 'unnamed-4795 (bash names nothing: compared as any row)' };
      return { ok: same(b, j) && b.unknown.split(' ')[0] === r.point && j.unknown === null, why: `unnamed-4795: bash ${b.unknown} js ${j.unknown}` };
    default:
      if (!j) return { ok: false, why: 'no JS to compare with' };
      return { ok: sameAnswer(b, j, r.entry), why: `bash ${b.result}|${b.unknown}|${JSON.stringify(b.disk)} js ${j.result}|${j.unknown}|${JSON.stringify(j.disk)}` };
  }
}

// ------------------------------------------------------------------------------------------- one row, run and checked

/** bash named <point> and <code> somewhere it answers: R, LOCK_UNKNOWN or a line of stderr (the forms differ by function). */
export function bashNamed(b: Run, point: string, code: string): boolean {
  const p = point.replace(/[-]/g, '\\-');
  const c = code === 'EIO' || BASH_TEXT_ERRNOS.has(code) ? code : `(?:${code}|EUNKNOWN)`;
  const re = new RegExp(`(^|[^a-z-])${p}([^a-z-][^\\n]*)?\\b${c}\\b`, 'm');
  return [b.result, b.unknown ?? '', b.err].some((t) => re.test(t));
}

export interface RowFailure {
  /** the kind of the failure (the red list groups by it with the point and the entry) */
  kind: 'not-hit' | 'no-answer' | 'sh-error' | 'tmp-left' | 'rule' | 'diff' | 'known' | 'unnamed';
  detail: string;
}
export interface RowResult {
  row: FaultRow;
  bash: { result: string; unknown: string | null; disk: string[]; tmpLeft: string[]; reach: number };
  js: { result: string; unknown: string | null; disk: string[]; reach: number } | null;
  failures: RowFailure[];
}

/** Runs one row (bash, and the JS where the entry has a pair and the row's rule compares with it) and checks it. */
export function runRow(r: FaultRow): RowResult {
  const sc = BASH_SCENARIOS[r.entry];
  const b = runBashScene(sc, `${discoverySpec()} ${r.point}#${r.k}=${r.code}`);
  const f: RowFailure[] = [];
  if ((b.reach.get(r.point) ?? 0) < r.k) f.push({ kind: 'not-hit', detail: `reached ${b.reach.get(r.point) ?? 0} < k` });
  if (b.result.startsWith('exit ')) f.push({ kind: 'no-answer', detail: b.result });
  if (/command not found|syntax error|unbound variable/.test(b.err)) f.push({ kind: 'sh-error', detail: b.err.split('\n').find((l) => /command not found|syntax error|unbound variable/.test(l)) ?? '' });
  if (b.tmpLeft.length) f.push({ kind: 'tmp-left', detail: b.tmpLeft.join(',') });
  const rule = ruleOf(r);
  let j: (Answer & { reach: Map<string, number> }) | null = null;
  if (sc.js && rule?.kind !== 'bash-only') j = runJsScene(sc, { ...r, span: jsSpan(r) });
  if (rule) {
    const v = judgeRow(r, b, j);
    if (!v.ok) f.push({ kind: 'rule', detail: `${rule.kind}: ${v.why}` });
  } else if (j) {
    if (!sameAnswer(b, j, r.entry)) {
      const kd = KNOWN_DIVERGENCE.find((x) => (x.entry === '*' || x.entry === r.entry) && x.when(r));
      f.push({
        kind: kd ? 'known' : 'diff',
        detail: `bash ${b.result}|${b.unknown}|${JSON.stringify(b.disk)} js ${j.result}|${j.unknown}|${JSON.stringify(j.disk)}${(j.reach.get(r.point) ?? 0) >= r.k ? '' : ' (js not reached)'}`,
      });
    }
  } else if (r.code === 'EIO' && !bashNamed(b, r.point, r.code)) {
    f.push({ kind: 'unnamed', detail: `R=${b.result} U=${b.unknown} disk=${JSON.stringify(b.disk)}` });
  }
  return {
    row: r,
    bash: { result: b.result, unknown: b.unknown, disk: b.disk, tmpLeft: b.tmpLeft, reach: b.reach.get(r.point) ?? 0 },
    js: j ? { result: j.result, unknown: j.unknown, disk: j.disk, reach: j.reach.get(r.point) ?? 0 } : null,
    failures: f,
  };
}
