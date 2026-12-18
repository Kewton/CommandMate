/**
 * Issue #4857 — `file_uid` in scripts/agent-health/product/lib.sh must return the owner's uid as digits only,
 * with GNU coreutils' `stat` (Linux) and BSD's (macOS) alike, and `reclaim_tmux` must not leave a socket
 * `unknown` without a line on stderr.
 *
 * GNU `stat -f` is the file system's status, not a format: `stat -f %u <file>` prints a paragraph, which never
 * equals `id -u`, and the tmux resource became `unknown` silently.
 *
 * Invariants (worker brief): I-a `file_uid` prints one line of digits or nothing; I-b a `reclaim_tmux` that
 * leaves a socket `unknown` writes exactly one `product_log` line naming `tmux <id>` and the socket's path.
 *
 * Rows U1–U5 put a fake `stat` (a small sh that answers by its first argument) first on PATH; U6 uses the
 * machine's own; U7 calls `reclaim_tmux` with `ledger` replaced after source (its arguments go to a file) and a
 * no-op `tmux` on PATH (no tmux server is started). Everything lives under os.tmpdir().
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const LIB_SH = path.join(REPO_ROOT, 'scripts/agent-health/product/lib.sh');
const UID = String(process.getuid?.() ?? spawnSync('id', ['-u'], { encoding: 'utf8' }).stdout.trim());

/** Answers `-c …` (GNU) and `-f …` (BSD) by FAKE_STAT_MODE. */
const FAKE_STAT = `#!/bin/sh
mode=$FAKE_STAT_MODE
for last; do :; done
paragraph() {
  printf '  File: "%s"\\n    ID: 0        Namelen: 255     Type: ext2/ext3\\nBlock size: 4096       Fundamental block size: 4096\\nBlocks: Total: 1  Free: 1  Available: 1\\n' "$1"
}
case "$1" in
  -c)
    case "$mode" in
      gnu) echo 1234; exit 0 ;;
      bsd) echo "stat: illegal option -- c" >&2; exit 1 ;;
      fail) echo "stat: cannot stat" >&2; exit 1 ;;
      nonnum) echo '?'; exit 0 ;;
      empty) exit 0 ;;
      both) echo 1234; exit 0 ;;
      cfail-fempty | realgnu) echo "stat: cannot stat" >&2; exit 1 ;;
    esac
    ;;
  -f)
    case "$mode" in
      gnu) paragraph "$last"; exit 0 ;;
      bsd) echo 1234; exit 0 ;;
      fail) echo "stat: cannot stat" >&2; exit 1 ;;
      nonnum) paragraph "$last"; exit 0 ;;
      empty) echo 1234; exit 0 ;;
      both) echo 5678; exit 0 ;;
      cfail-fempty) exit 0 ;;
      # GNU's real \`stat -f %u <file>\`: -f takes no argument, %u is a file name — the paragraph of <file>,
      # an error for %u, status 1.
      realgnu) paragraph "$last"; echo "stat: cannot read file system information for '%u'" >&2; exit 1 ;;
    esac
    ;;
esac
echo "fake stat: unexpected arguments: $*" >&2
exit 3
`;

const FAKE_TMUX = `#!/bin/sh
exit 0
`;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-uid-4857-'));
  dirs.push(dir);
  return dir;
}

/** A bin dir with the fake tmux, and the fake stat when asked. */
function binDir(root: string, withStat: boolean): string {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), FAKE_TMUX, { mode: 0o755 });
  if (withStat) fs.writeFileSync(path.join(bin, 'stat'), FAKE_STAT, { mode: 0o755 });
  return bin;
}

function runBash(script: string, env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env, LIB: LIB_SH },
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** file_uid's stdout and its status (the bash's, file_uid being its last command). */
function fileUid(mode: string | null): { stdout: string; status: number | null } {
  const root = tmp();
  const file = path.join(root, 'target');
  fs.writeFileSync(file, '');
  const bin = binDir(root, mode !== null);
  const r = runBash('. "$LIB"; file_uid "$F"', {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    F: file,
    FAKE_STAT_MODE: mode ?? '',
  });
  expect(r.stderr).not.toContain('fake stat: unexpected arguments');
  return { stdout: r.stdout, status: r.status };
}

// The status: 0 only when a uid was printed, anything else when nothing was.
describe('#4857 file_uid (I-a)', () => {
  it('U1: GNU stat (-c %u is the uid, -f %u is a paragraph) — exactly the uid, 0', () => {
    expect(fileUid('gnu')).toEqual({ stdout: '1234\n', status: 0 });
  });

  it('U2: BSD stat (-c is an illegal option, -f %u is the uid) — exactly the uid, 0', () => {
    expect(fileUid('bsd')).toEqual({ stdout: '1234\n', status: 0 });
  });

  it('U3: both forms fail — nothing, not 0', () => {
    const r = fileUid('fail');
    expect(r.stdout).toBe('');
    expect(r.status).not.toBe(0);
  });

  it('U4: neither form prints digits only — nothing, not 0', () => {
    const r = fileUid('nonnum');
    expect(r.stdout).toBe('');
    expect(r.status).not.toBe(0);
  });

  it("U4b: real GNU form (-c fails; -f %u: a paragraph, an error for '%u', 1) — nothing, not 0", () => {
    const r = fileUid('realgnu');
    expect(r.stdout).toBe('');
    expect(r.status).not.toBe(0);
  });

  it('U5: -c %u prints nothing, -f %u the uid — exactly the uid, 0', () => {
    expect(fileUid('empty')).toEqual({ stdout: '1234\n', status: 0 });
  });

  it(`U6: the machine's own stat (${process.platform}) — the uid of id -u, 0`, () => {
    expect(fileUid(null)).toEqual({ stdout: `${UID}\n`, status: 0 });
  });

  it('U8: both forms print digits (-c 1234, -f 5678) — exactly the -c uid on one line, 0', () => {
    expect(fileUid('both')).toEqual({ stdout: '1234\n', status: 0 });
  });

  it('U9: -c fails, -f %u prints nothing with 0 — nothing (not even a newline), not 0', () => {
    const r = fileUid('cfail-fempty');
    expect(r.stdout).toBe('');
    expect(r.status).not.toBe(0);
  });
});

describe('#4857 reclaim_tmux leaves unknown only with a log line (I-b)', () => {
  const ID = 'tmux-4857';

  function reclaim(row: 'uid-unread' | 'run-dir-differs' | 'matches'): {
    status: number | null;
    ledger: string[];
    logLines: string[];
    sock: string;
  } {
    const root = tmp();
    const runDir = path.join(root, 'run');
    fs.mkdirSync(runDir);
    const sockDir = path.join(root, 'cmuat-4857-1');
    fs.mkdirSync(sockDir);
    const sock = path.join(sockDir, 'tmux.sock');
    fs.writeFileSync(sock, '');
    fs.writeFileSync(
      path.join(sockDir, 'run-dir'),
      row === 'run-dir-differs' ? path.join(root, 'another-run') : runDir,
    );
    const bin = binDir(root, row === 'uid-unread');
    const ledgerLog = path.join(root, 'ledger.log');
    const r = runBash(
      [
        '. "$LIB"',
        'ledger() { printf \'%s\\n\' "$*" >> "$LEDGER_LOG"; }',
        'reclaim_tmux "$LEDGER_FILE" "$ID" acquired "$SOCK" "$RUN_DIR"',
      ].join('\n'),
      {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FAKE_STAT_MODE: 'fail',
        LEDGER_LOG: ledgerLog,
        LEDGER_FILE: path.join(root, 'ledger.json'),
        ID,
        SOCK: sock,
        RUN_DIR: runDir,
        PRODUCT_LOG_NAME: 'product',
      },
    );
    const ledger = fs.existsSync(ledgerLog) ? fs.readFileSync(ledgerLog, 'utf8').split('\n').filter(Boolean) : [];
    const logLines = r.stderr.split('\n').filter((l) => l.startsWith('product: '));
    return { status: r.status, ledger, logLines, sock };
  }

  it.each(['uid-unread', 'run-dir-differs'] as const)(
    'U7 (%s): 1, one unknown mark, exactly one product_log line naming tmux <id> and the socket',
    (row) => {
      const r = reclaim(row);
      expect(r.status).toBe(1);
      expect(r.ledger.filter((l) => / unknown /.test(` ${l} `) && l.startsWith('mark '))).toHaveLength(1);
      expect(r.logLines).toHaveLength(1);
      expect(r.logLines[0]).toContain(`tmux ${ID}`);
      expect(r.logLines[0]).toContain(r.sock);
    },
  );

  it('U7 (matches, positive control): 0, released stopped, no unknown', () => {
    const r = reclaim('matches');
    expect(r.status).toBe(0);
    expect(r.ledger.some((l) => l.startsWith('mark ') && l.includes(' released stopped'))).toBe(true);
    expect(r.ledger.filter((l) => l.includes(' unknown'))).toHaveLength(0);
  });
});
