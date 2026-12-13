/**
 * #4559 PR-3c-1 (I-E1): the one mouth of the environment's values for the lock's bash scenes.
 *
 * A value that differs by machine — the clock's resolution (`date +%s%3N`: GNU prints milliseconds, BSD prints
 * `<s>3N`), stat's dialect (GNU `-c`, BSD `-f`), a process's group (`ps -o pgid=`: a container's processes are all
 * in group 1), the host's name (`hostname`), the sha256 command (`shasum` / `sha256sum`) and `realpath` — is never
 * read from the machine by a scene: it is handed here, explicitly. A scene picks one arm of every axis; the arm
 * is a fake command on the PATH of the bash (bench's `pathWithout`, widened to take fakes), and the fake answers
 * only in the form the product reads (the digits or the `3N` of `%3N`, the number of a group, the dialect's
 * stat line, the host's name, the hash line). Every call of a fake is written to the calls file (counted by the
 * test), and the bash runs under xtrace (BASH_ENV) so the test sees which arm's line ran.
 *
 * `HOST` is the one `os.hostname()` of the lock's tests (tests/unit/guards/lock-scene-env-4559.test.ts): a scene
 * that runs the machine's own `hostname` (no fake) writes its records with this name.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Place } from './lock-bash-generation-bench-4559';

/** The machine's host name — the one read of it for the scenes that run the machine's `hostname` (I-E3). */
export const HOST = os.hostname();

export type DateArm = 'ms' | 'sec';
export type StatArm = 'gnu' | 'bsd';
export type PgidArm = 'group' | 'one';
export type HostArm = 'short' | 'dotted';
export type HashArm = 'both' | 'shasum' | 'sha256sum';
export type RealpathArm = 'present';

export interface Arms {
  date: DateArm;
  stat: StatArm;
  pgid: PgidArm;
  hostname: HostArm;
  hash: HashArm;
  realpath: RealpathArm;
}

/** The host name each `hostname` arm prints. */
export const HOST_OF: Record<HostArm, string> = { short: 'cm4559-host', dotted: 'cm4559-host.example.test' };

/**
 * The clock of the fake date: the start of the second in which envFor was called, plus 1 ms per call of `date` made
 * before in the same scene — so a scene's reads never step back, a `sec` arm stays inside the one second for its first
 * 999 calls, and nothing waits on the machine's clock. Taken at each envFor (review r1 (8): per scene, not once per
 * file — a long file never runs a scene on a clock seconds behind its files' mtimes), and handed to the fake.
 */
export const clockStartMs = (): number => Math.floor(Date.now() / 1000) * 1000;

const FIND_IN = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/sbin', '/usr/sbin'];
/** The machine's own command `name` (the fakes hand the parts they do not fake to it), or ''. */
export function machineCommand(name: string): string {
  for (const d of FIND_IN) {
    const f = path.join(d, name);
    if (fs.existsSync(f)) return f;
  }
  return '';
}

const HEADER = (name: string): string =>
  `#!/bin/bash\n# fake ${name} of the env axes (#4559 PR-3c-1)\nprintf '%s\\n' "${name} $*" >> "$CM_T_ENV_CALLS"\nstray() { printf 'STRAY ${name} %s\\n' "$*" >> "$CM_T_ENV_CALLS"; echo "fake ${name}: not faked: $*" >&2; exit 2; }\n`;

/**
 * The fake commands, by name: each reads its arm from the env (CM_T_*_ARM). A call the fake does not know is a
 * STRAY line in the calls file (exit 2) — a test reads none.
 */
export const FAKES: Record<string, string> = {
  date: `${HEADER('date')}n=$(grep -c '^date ' "$CM_T_ENV_CALLS")
ms=$(( CM_T_NOW_MS + n - 1 ))
s=$(( ms / 1000 ))
real=$CM_T_REAL_DATE
if "$real" -u -d @0 +%s >/dev/null 2>&1; then gnu=1; else gnu=""; fi
iso_s() { if [ -n "$gnu" ]; then "$real" -u -d "$1" +%s; else "$real" -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$1" +%s; fi; }
fmt_s() { # <u|-> <s> <+fmt>
  if [ "$1" = u ]; then set -- -u "$2" "$3"; else set -- "" "$2" "$3"; fi
  if [ -n "$gnu" ]; then "$real" $1 -d "@$2" "$3"; else "$real" $1 -r "$2" "$3"; fi
}
case "$CM_T_DATE_ARM:$*" in
  ms:+%s%3N) echo "$ms";;
  sec:+%s%3N) echo "\${s}3N";;
  *:+%s) echo "$s";;
  sec:"-u -j -f %Y-%m-%dT%H:%M:%SZ "*" +%s") v=$(iso_s "$5") || exit 1; echo "$v";;
  ms:"-u -j -f "*) echo "date: invalid option -- 'j'" >&2; exit 1;;
  ms:"-u -d @"*) v=\${3#@}; case "$v" in ''|*[!0-9]*) stray "$@";; esac; fmt_s u "$v" "$4";;
  ms:"-u -d "*" +%s") v=$(iso_s "$3") || exit 1; echo "$v";;
  sec:"-u -d "*) echo "date: illegal option -- d" >&2; exit 1;;
  sec:"-u -r "*) case "$3" in ''|*[!0-9]*) stray "$@";; esac; fmt_s u "$3" "$4";;
  ms:"-u -r "*) echo "date: $3: No such file or directory" >&2; exit 1;;
  *:"-u +"*) fmt_s u "$s" "$2";;
  *) stray "$@";;
esac
`,
  stat: `${HEADER('stat')}case "$1" in -c|-f) dialect=$1; fmt=$2; shift 2;; *) stray "$@";; esac
[ "\${1:-}" = -- ] && shift
[ $# = 1 ] || stray "$dialect" "$fmt" "$@"
if [ "$CM_T_STAT_ARM:$dialect" = bsd:-c ]; then echo "stat: illegal option -- c" >&2; echo "usage: stat [-FLnq] [-f format | -l | -r | -s | -x] [-t timefmt] [file ...]" >&2; exit 1; fi
if [ "$CM_T_STAT_ARM:$dialect" = gnu:-f ]; then
  # GNU's -f is the file system's status; the product reaches it only after -c failed (a missing path)
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then echo "stat: cannot read file system information for '$1': No such file or directory" >&2; exit 1; fi
  stray "$dialect" "$fmt" "$@"
fi
exec "$CM_T_REAL_PERL" -e '
  my ($arm, $fmt, $p) = @ARGV;
  my @s = lstat($p);
  if (!@s) {
    my $e = "$!";
    print STDERR ($arm eq "gnu" ? "stat: cannot statx '"'"'$p'"'"': $e\\n" : "stat: $p: stat: $e\\n");
    exit 1;
  }
  my $kind = -l _ ? "link" : -d _ ? "dir" : -f _ ? "file" : "other";
  my %gnu = (link => "symbolic link", dir => "directory", file => ($s[7] == 0 ? "regular empty file" : "regular file"), other => "fifo");
  my %bsd = (link => "Symbolic Link", dir => "Directory", file => "Regular File", other => "Fifo File");
  my %v = $arm eq "gnu" ? ("%F" => $gnu{$kind}, "%s" => $s[7], "%Y" => $s[9], "%u" => $s[4])
                        : ("%HT" => $bsd{$kind}, "%z" => $s[7], "%m" => $s[9], "%u" => $s[4]);
  my $out = $fmt;
  $out =~ s/(%HT|%[FsYzmu])/exists $v{$1} ? $v{$1} : die "fake stat: $1\\n"/ge;
  print "$out\\n";
' "$CM_T_STAT_ARM" "$fmt" "$1"
`,
  ps: `${HEADER('ps')}case " $* " in
  *" -o pgid= -p "*)
    [ "$1 $2 $3" = "-o pgid= -p" ] && [ $# = 4 ] || stray "$@"
    if [ "$CM_T_PGID_ARM" = one ]; then printf '%5s\\n' 1; exit 0; fi
    for m in \${CM_T_PGIDS:-}; do
      if [ "\${m%%:*}" = "$4" ]; then printf '%5s\\n' "\${m#*:}"; exit 0; fi
    done
    stray "$@";;
esac
exec "$CM_T_REAL_PS" "$@"
`,
  hostname: `${HEADER('hostname')}[ $# = 0 ] || stray "$@"
echo "$CM_T_HOSTNAME"
`,
  // the hash commands: the line `<64 hex>  -` of stdin, made by the machine's own (whichever it has)
  shasum: `${HEADER('shasum')}[ "$*" = "-a 256" ] || stray "$@"
exec "$CM_T_REAL_SHA" $CM_T_REAL_SHA_ARGS
`,
  sha256sum: `${HEADER('sha256sum')}[ $# = 0 ] || stray "$@"
exec "$CM_T_REAL_SHA" $CM_T_REAL_SHA_ARGS
`,
  realpath: `${HEADER('realpath')}[ "$1" = -- ] && [ $# = 2 ] || stray "$@"
if [ -d "$2" ]; then (cd -P -- "$2" 2>/dev/null && pwd -P) || { echo "realpath: $2: Permission denied" >&2; exit 1; }; exit 0; fi
if [ -e "$2" ]; then d=$(cd -P -- "$(dirname -- "$2")" && pwd -P) || exit 1; echo "$d/\${2##*/}"; exit 0; fi
echo "realpath: $2: No such file or directory" >&2
exit 1
`,
};

/** The commands of the env axes the bash may find on its PATH: the fakes of the arm (the others dropped). */
export function fakesOf(arms: Arms): { fakes: Record<string, string>; drop: string[] } {
  const fakes: Record<string, string> = { date: FAKES.date, stat: FAKES.stat, ps: FAKES.ps, hostname: FAKES.hostname, realpath: FAKES.realpath };
  const drop: string[] = [];
  if (arms.hash === 'both' || arms.hash === 'shasum') fakes.shasum = FAKES.shasum;
  else drop.push('shasum');
  if (arms.hash === 'both' || arms.hash === 'sha256sum') fakes.sha256sum = FAKES.sha256sum;
  else drop.push('sha256sum');
  return { fakes, drop };
}

/** The machine's sha256 command and its arguments (the fakes' backend). */
function machineSha(): { cmd: string; args: string } {
  const shasum = machineCommand('shasum');
  if (shasum) return { cmd: shasum, args: '-a 256' };
  const sha = machineCommand('sha256sum');
  if (sha) return { cmd: sha, args: '' };
  throw new Error('the machine has neither shasum nor sha256sum (the fakes need one to make the hash line)');
}

export interface EnvRun {
  /** the env to hand to runBash / startBash (PATH, the arms, the calls file, BASH_ENV for xtrace) */
  env: Record<string, string>;
  calls: string;
  /** the host name the scene's `hostname` prints */
  host: string;
  /** the fake clock's start (ms since the epoch) */
  nowMs: number;
}

/**
 * The env of a scene on `arms`: `bin` is bench's PATH with the fakes (`pathWithout(p, fakesOf(arms).drop,
 * fakesOf(arms).fakes)`), then the arms, the clock, the groups (`pgids`: pid → group, what the fake ps answers under
 * the `group` arm), the calls file and xtrace.
 */
export function envFor(p: Place, arms: Arms, bin: string, pgids: Record<number, number> = {}): EnvRun {
  const calls = path.join(p.base, 'env-calls');
  fs.writeFileSync(calls, '');
  const trace = path.join(p.base, 'trace-on');
  // BASH_ENV: xtrace on in the scene's own bash only (unset here, so no child bash — a fake, the kill -0 shim — reads it)
  fs.writeFileSync(trace, 'if [ "${CM_T_TRACE_TOP:-}" = 1 ]; then unset CM_T_TRACE_TOP BASH_ENV; set -x; fi\n');
  const sha = machineSha();
  const host = HOST_OF[arms.hostname];
  const nowMs = clockStartMs();
  return {
    calls,
    host,
    nowMs,
    env: {
      PATH: bin,
      BASH_ENV: trace,
      CM_T_TRACE_TOP: '1',
      CM_T_ENV_CALLS: calls,
      CM_T_DATE_ARM: arms.date,
      CM_T_STAT_ARM: arms.stat,
      CM_T_PGID_ARM: arms.pgid,
      CM_T_HOSTNAME: host,
      CM_T_NOW_MS: String(nowMs),
      CM_T_PGIDS: Object.entries(pgids)
        .map(([pid, g]) => `${pid}:${g}`)
        .join(' '),
      CM_T_REAL_DATE: machineCommand('date'),
      CM_T_REAL_PS: machineCommand('ps'),
      CM_T_REAL_PERL: machineCommand('perl'),
      CM_T_REAL_SHA: sha.cmd,
      CM_T_REAL_SHA_ARGS: sha.args,
    },
  };
}

/** The fake commands called (sorted names, each counted once or more) and the STRAY lines, from the calls file. */
export function callsOf(file: string): { called: string[]; counts: Record<string, number>; strays: string[] } {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const counts: Record<string, number> = {};
  const strays: string[] = [];
  for (const l of lines) {
    if (l.startsWith('STRAY ')) {
      strays.push(l);
      continue;
    }
    const name = l.split(' ')[0];
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return { called: Object.keys(counts).sort(), counts, strays };
}

/**
 * The arm of every axis whose line ran, read from the xtrace lines of the bash's stderr (`+` lines): '-' when no
 * line of the axis ran, the arms joined with '+' when lines of more than one ran.
 *   date      lock_now_ms's `lnm=` — digits (ms) or digits and `3N` (sec, then seconds * 1000)
 *   stat      lock_obs_stat's lock_stat_line — GNU's lower-case type (gnu) or BSD's `%HT` (bsd)
 *   pgid      lock_obs_pgid's `lop_out=` after the blanks are cut — 1 (one) or a group above 1 (group)
 *   hostname  `LOCK_HOST=` — the short name or the dotted one
 *   hash      the hash command the by-path chain ran — `shasum -a 256` or `sha256sum`
 *   realpath  lock_obs_realpath's `realpath --` (present)
 */
export function armsSeen(stderr: string): Record<keyof Arms, string> {
  const lines = stderr.split('\n').filter((l) => /^\++ /.test(l));
  const has = (re: RegExp): boolean => lines.some((l) => re.test(l));
  const join = (arms: [string, boolean][]): string => arms.filter(([, on]) => on).map(([a]) => a).join('+') || '-';
  const pgids = lines.map((l) => /^\++ lop_out=([0-9]+)$/.exec(l)?.[1]).filter((v): v is string => v !== undefined);
  const hosts = lines.map((l) => /^\++ LOCK_HOST=(\S+)$/.exec(l)?.[1]).filter((v): v is string => v !== undefined);
  return {
    date: join([
      ['ms', has(/^\++ lnm=[0-9]+$/)],
      ['sec', has(/^\++ lnm=[0-9]+3N$/)],
    ]),
    stat: join([
      ['gnu', has(/^\++ lock_stat_line '(regular|directory|symbolic|fifo)/)],
      ['bsd', has(/^\++ lock_stat_line '(Regular|Directory|Symbolic|Fifo)/)],
    ]),
    pgid: join([
      ['group', pgids.some((g) => Number(g) > 1)],
      ['one', pgids.some((g) => g === '1')],
    ]),
    hostname: join([
      ['short', hosts.some((h) => h === HOST_OF.short)],
      ['dotted', hosts.some((h) => h === HOST_OF.dotted)],
    ]),
    hash: join([
      ['shasum', has(/^\++ shasum -a 256$/)],
      ['sha256sum', has(/^\++ sha256sum$/)],
    ]),
    realpath: join([['present', has(/^\++ realpath -- /)]]),
  };
}
