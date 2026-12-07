/**
 * #4559 PR-3b (design v4 §2.8 kv, redirect 13): the key=value owner's codec — bash (scripts/lib/machine-lock.sh
 * `machine_lock_use_kv_codec`) against the TS reader (src/lib/agent-health/run-lock.ts `KV_CODEC`, the codec the sync JS
 * core is given for run-lock and supervisor.lock).
 *
 * 1. The same key twice: for every key bash reads, {an empty first line then a value, a value then another}, bash and
 *    the TS read the same — the FIRST line of the key, empty included (design run-lock-machine-lock-4288.md F10).
 * 2. The writers never write a key twice: bash `lock_format_owner` (with and without pgid, g, tomb and the caller's
 *    lines) and the TS `KV_CODEC.format`; a reserved key in the caller's lines is refused (bash
 *    `lock_owner_extra_reserved`, the JS `RESERVED_OWNER_FIELDS` — g and tomb included).
 *
 * `KV_CODEC` is not exported: lock-bash-fault-kv-4559.ts reads its object literal out of run-lock.ts as it is and compiles
 * it with esbuild, so the rows run the reader the TS runs. Temporary roots only (os.tmpdir()).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { loadKvCodec, type KvCodec } from './lock-bash-fault-kv-4559';

const REPO = path.resolve(__dirname, '../../..');
const ML = path.join(REPO, 'scripts/lib/machine-lock.sh');
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-fault-kv-'));
afterAll(() => fs.rmSync(BASE, { recursive: true, force: true }));

const KV: KvCodec = loadKvCodec(REPO);

/** Runs `body` in bash with machine-lock.sh loaded and the kv codec on; one JSON line per `emit`. */
function bash(body: string, env: Record<string, string> = {}): string[] {
  const home = fs.mkdtempSync(path.join(BASE, 'h-'));
  const r = spawnSync('/bin/bash', ['-c', `. "$CM_T_ML" || exit 90; machine_lock_load || exit 91; machine_lock_use_kv_codec\n${body}`], {
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: home, LANG: 'C', CM_VERIFY_LOCK_ROOT: path.join(home, 'locks'), CM_T_ML: ML, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`bash exit ${r.status}: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}

// ------------------------------------------------------------------------------- 1. the same key twice

/** The keys bash's reader sets, as each side shows the one read (null: not read). */
const READ: Record<string, { bashVar: string; ts: (r: Record<string, unknown>) => unknown; bash: (v: string, rc: number) => unknown }> = {
  pid: { bashVar: 'LPO_PID', ts: (r) => r.pid ?? null, bash: (v) => (v === '' ? null : Number(v)) },
  host: { bashVar: 'LPO_HOST', ts: (r) => (r.host === os.hostname() ? '<self>' : r.host), bash: (v) => v },
  token: { bashVar: 'LPO_TOKEN', ts: (r) => r.token ?? null, bash: (v) => (v === '' ? null : v) },
  lstart: { bashVar: 'LPO_LSTART', ts: (r) => r.lstart ?? null, bash: (v) => v },
  started_at: { bashVar: 'LPO_STARTED_AT', ts: (r) => r.acquiredAt ?? null, bash: (v) => (Number.isNaN(Date.parse(v)) ? null : Date.parse(v)) },
  v: { bashVar: 'LPO_V', ts: (r) => r.v ?? null, bash: (v) => (/^[0-9]+$/.test(v) ? Number(v) : null) },
  g: { bashVar: 'LPO_G', ts: (r) => r.g ?? null, bash: (v) => (/^[0-9]+$/.test(v) ? Number(v) : null) },
  tomb: { bashVar: 'LPO_TOMB', ts: (r) => r.tomb ?? null, bash: (v) => (v === '1' ? 1 : null) },
  pgid: {
    bashVar: 'LPO_PGID',
    ts: (r) => (!('pgid' in r) ? null : Number.isNaN(r.pgid) ? 'invalid' : r.pgid),
    bash: (v, rc) => (rc === 2 ? 'invalid' : v === '' ? null : Number(v)),
  },
};
/** Per key: the two lines of each case — an empty first line then a value, and a value then another. */
const PAIRS: Record<string, [[string, string], [string, string]]> = {
  pid: [
    ['', '42'],
    ['41', '42'],
  ],
  host: [
    ['', 'other-host'],
    ['host-a', 'host-b'],
  ],
  token: [
    ['', 'T2'],
    ['T1', 'T2'],
  ],
  lstart: [
    ['', 'Mon Dec  7 10:00:00 2026'],
    ['Mon Dec  7 10:00:00 2026', 'Tue Dec  8 10:00:00 2026'],
  ],
  started_at: [
    ['', '2026-12-07T01:00:00Z'],
    ['2026-12-07T01:00:00Z', '2026-12-07T02:00:00Z'],
  ],
  v: [
    ['', '1'],
    ['1', '2'],
  ],
  g: [
    ['', '5'],
    ['5', '7'],
  ],
  tomb: [
    ['', '1'],
    ['0', '1'],
  ],
  pgid: [
    ['', '7'],
    ['7', '8'],
  ],
};
const CASES = Object.entries(PAIRS).flatMap(([key, pairs]) =>
  pairs.map(([a, b], i) => ({
    key,
    name: `${key}: ${i === 0 ? 'an empty first line, then a value' : 'a value, then another'}`,
    text: [...(key === 'pid' ? [] : ['pid=1']), `${key}=${a}`, `${key}=${b}`].join('\n'),
  })),
);

describe('kv: the same key twice — bash reads what the TS KV_CODEC.parse reads (the first line, F10)', () => {
  const vars = Object.values(READ).map((r) => r.bashVar);
  const bashRead = (() => {
    const body = CASES.map(
      (c) =>
        `lock_parse_owner_text "$(printf '%b' ${JSON.stringify(c.text)})"; rc=$?; [ "$LPO_HOST" = "$LOCK_HOST" ] && LPO_HOST='<self>'; printf '{"rc":%s${vars.map((v) => `,"${v}":"%s"`).join('')}}\\n' "$rc" ${vars.map((v) => `"$${v}"`).join(' ')}`,
    ).join('\n');
    return bash(body).map((l) => JSON.parse(l) as Record<string, string | number>);
  })();

  it('the cases are every key bash reads × the two orders', () => {
    const src = fs.readFileSync(ML, 'utf8');
    const reader = /\n {2}lock_parse_owner_text\(\) \{[\s\S]*?\n {2}\}\n/.exec(src)?.[0] ?? '';
    const keys = [...new Set([...reader.matchAll(/(?:^|[\s|])([a-z_]+)=\*(?=[|)])/gm)].map((m) => m[1]))].sort();
    expect(keys).toEqual(Object.keys(READ).sort());
    expect(CASES).toHaveLength(keys.length * 2);
  });

  /** G5: the reader's two case blocks of a text — the dispatch's patterns (but the catch-all) and the value arms */
  const readerArms = (src: string): { dispatch: string[]; valueArms: string[] } => {
    const reader = /\n {2}lock_parse_owner_text\(\) \{[\s\S]*?\n {2}\}\n/.exec(src)?.[0] ?? '';
    const block = (head: string): string[] => {
      const at = reader.indexOf(head);
      if (at <= 0) return [];
      return reader
        .slice(at + head.length, reader.indexOf('esac', at))
        .split('\n')
        .map((l) => /^\s*([^\s()][^()]*)\)/.exec(l)?.[1])
        .filter((x): x is string => x !== undefined);
    };
    return {
      dispatch: block('case "$lpo_line" in')
        .flatMap((a) => a.split('|'))
        .filter((a) => a !== '*'),
      valueArms: block('case "$lpo_key" in'),
    };
  };
  /** G5: the arms are the table's keys (pgid is read in the dispatch, so it has no value arm) */
  const armsAreKeys = (src: string): boolean => {
    const { dispatch, valueArms } = readerArms(src);
    const tableKeys = Object.keys(READ).sort();
    return (
      JSON.stringify(dispatch.map((a) => a.replace(/=\*$/, '')).sort()) === JSON.stringify(tableKeys) &&
      JSON.stringify([...valueArms, 'pgid'].sort()) === JSON.stringify(tableKeys) &&
      dispatch.length === tableKeys.length
    );
  };

  it("G5: the reader's case arms are the table's keys — the dispatch's patterns and the value arms, counted from the case", () => {
    const src = fs.readFileSync(ML, 'utf8');
    const { dispatch, valueArms } = readerArms(src);
    expect(dispatch.length).toBeGreaterThan(0);
    expect(valueArms.length).toBeGreaterThan(0);
    expect(armsAreKeys(src)).toBe(true);
  });

  it('G5 negative control (redirect 23 P3): a copy with one more arm (a key the table does not read) is red', () => {
    const src = fs.readFileSync(ML, 'utf8');
    const more = src.replace('        pid=*|host=*|token=*|', '        pid=*|host=*|token=*|extra=*|');
    expect(more).not.toBe(src);
    expect(armsAreKeys(more)).toBe(false);
    const moreValue = src.replace('        pid) LPO_PID=$lpo_val;;\n', '        pid) LPO_PID=$lpo_val;;\n        extra) :;;\n');
    expect(moreValue).not.toBe(src);
    expect(armsAreKeys(moreValue)).toBe(false);
  });

  it.each(CASES.map((c, i) => [c.name, i] as const))('%s', (_name, i) => {
    const c = CASES[i];
    const r = READ[c.key];
    const b = bashRead[i];
    expect({ key: c.key, read: r.bash(String(b[r.bashVar]), Number(b.rc)) }).toEqual({ key: c.key, read: r.ts(KV.parse(c.text)) });
  });
});

// ------------------------------------------------------------------------------- 2. the writers

const keysTwice = (text: string): string[] => {
  const seen = new Map<string, number>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) seen.set(line.slice(0, at), (seen.get(line.slice(0, at)) ?? 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([k]) => k);
};

describe('kv: the writers never write a key twice', () => {
  const combos: Array<{ pgid: string; g: string; tomb: string; extra: string }> = [];
  for (const pgid of ['', '7'])
    for (const g of ['', '3'])
      for (const tomb of ['', '1']) for (const extra of ['', 'label=uat\nlstart=Mon Dec  7 10:00:00 2026\nrun_dir=/r']) combos.push({ pgid, g, tomb, extra });

  it('bash lock_format_owner: with and without pgid, g, tomb and the caller’s lines', () => {
    const body = combos
      .map(
        (c) =>
          `LOCK_OWNER_EXTRA=${JSON.stringify(c.extra)}; LOCK_OWNER_EXTRA=$(printf '%b' "$LOCK_OWNER_EXTRA"); lock_format_owner 123 T 1765000000000 "${c.pgid}" "${c.g}" "${c.tomb}" | tr '\\n' '\\t'; echo`,
      )
      .join('\n');
    const out = bash(body);
    expect(out).toHaveLength(combos.length);
    out.forEach((line, i) => expect({ combo: combos[i], twice: keysTwice(line.replace(/\t/g, '\n')) }).toEqual({ combo: combos[i], twice: [] }));
  });

  it('TS KV_CODEC.format: with and without pgid, g, tomb, label and run_dir', () => {
    for (const c of combos) {
      const record: Record<string, unknown> = { pid: 123, host: 'h', token: 'T', acquiredAt: 1765000000000, v: 1 };
      if (c.pgid) record.pgid = Number(c.pgid);
      if (c.g) record.g = Number(c.g);
      if (c.tomb) record.tomb = 1;
      if (c.extra) Object.assign(record, { label: 'uat', runDir: '/r', lstart: 'Mon Dec  7 10:00:00 2026' });
      expect({ combo: c, twice: keysTwice(KV.format(record)) }).toEqual({ combo: c, twice: [] });
    }
  });

  const RESERVED_BASH = ['pid', 'host', 'token', 'started_at', 'pgid', 'v', 'g', 'tomb', 'done', 'acquiredAt'];
  it('bash: a reserved key in the caller’s lines is refused (lock_owner_extra_reserved), g and tomb included; a second lstart too', () => {
    const body = [
      ...RESERVED_BASH.map((k) => `LOCK_OWNER_EXTRA=$(printf 'label=x\\n${k}=5'); lock_owner_extra_reserved || echo none`),
      `LOCK_OWNER_EXTRA=$(printf 'lstart=a\\nlstart=b'); lock_owner_extra_reserved || echo none`,
      `LOCK_OWNER_EXTRA=$(printf 'label=x\\nlstart=a'); lock_owner_extra_reserved || echo none`,
    ].join('\n');
    expect(bash(body)).toEqual([...RESERVED_BASH, 'lstart', 'none']);
  });

  it('JS: RESERVED_OWNER_FIELDS has g and tomb, and an acquisition with either in ownerFields is refused before anything is written', () => {
    const reserved = (lockSync as unknown as { RESERVED_OWNER_FIELDS: string[] }).RESERVED_OWNER_FIELDS;
    expect(reserved).toEqual(expect.arrayContaining(['g', 'tomb', 'pgid', 'v', 'pid', 'host', 'token', 'started_at', 'lstart', 'done', 'acquiredAt']));
    const acquire = (lockSync as unknown as { acquireMachineLockSync: (n: string, o: Record<string, unknown>) => { acquired: boolean; unknown?: { point: string } } })
      .acquireMachineLockSync;
    for (const key of ['g', 'tomb']) {
      const root = fs.mkdtempSync(path.join(BASE, 'j-'));
      const r = acquire('x', { root, timeoutMs: 0, warn: () => {}, ownerFields: { [key]: 5 } });
      expect({ key, acquired: r.acquired, point: r.unknown?.point, entries: fs.readdirSync(root) }).toEqual({ key, acquired: false, point: 'owner-fields', entries: [] });
    }
  });
});
