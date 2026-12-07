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
    entries: ['lock_acquire', 'lock_acquire_path'],
    bash: 'released',
    js: 'withdrawn',
    sources: {
      bash: 'verify-run.sh:3221 `lock_gen_give_up released` (design machine-lock-generation-4559 §6.1: the beacon wait past its deadline ends the generation `released`)',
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
  ) => { result: string; unknown: string | null; thrown?: boolean };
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
export function runJsScene(scene: Scene, plan: { point: string; k: number; code: string } | null): Answer & { reach: Map<string, number>; warned: string[] } {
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
      return plan && plan.point === point && plan.k === k ? plan.code : undefined;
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
