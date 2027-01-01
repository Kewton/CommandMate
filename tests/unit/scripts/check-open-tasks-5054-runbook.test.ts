/**
 * Issue #5054: the lines of the rebuild skill, taken from SKILL.md and run against stand-ins for the stop and
 * the start. The check comes before the stop, gets the port, and the consent goes no further than the check.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  PORT,
  REPO_ROOT,
  addRebuildFakes,
  calledOf,
  contentsOf,
  lsofCallsOf,
  makeBox,
  run,
  shortId,
  writeDb,
  type Box,
  type Ran,
} from './check-open-tasks-5054-helpers';

const SKILL = fs.readFileSync(path.join(REPO_ROOT, '.claude/skills/rebuild/SKILL.md'), 'utf8');

/** The bash blocks between two headings, each on one line. */
function blocks(from: string, to: string): string[] {
  const start = SKILL.indexOf(from);
  const end = SKILL.indexOf(to);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return [...SKILL.slice(start, end).matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1].trim());
}

const FORMS = ['plain', 'withPort'] as const;
type Form = (typeof FORMS)[number];
const pick = (list: string[], form: Form): string => {
  expect(list).toHaveLength(2);
  return list[form === 'plain' ? 0 : 1];
};
const checkLine = (form: Form): string => pick(blocks('### Step 1.5', '### Step 2'), form);
const rebuildLine = (form: Form): string => pick(blocks('### Step 2', '## 完了報告形式'), form);
/** The two lines of the block without a build: without a port, and with one. */
const noBuildLine = (form: Form): string =>
  pick(blocks('## ⚠️ 最初に決めること', '## ⚠️ 継いだ')[0].split('\n').map((line) => line.replace(/\s+#.*$/, '')), form);

/** The one rule of the skill: right before the check (without a build, before restart-nobuild.sh). */
const VALUE = shortId(1);
const agreed = (line: string): string => {
  const added = line.replace(/\.\/scripts\/(check-open-tasks\.sh;|restart-nobuild\.sh)/, `CM_REBUILD_OVER_TASKS=${VALUE} $&`);
  expect(added).not.toBe(line);
  return added;
};

/** Without a port on the line `.env` says it; with one, `.env` says another, so that only the line gets it right. */
function withTask(form: Form): Box {
  const box = makeBox();
  addRebuildFakes(box);
  fs.writeFileSync(path.join(box.project, '.env'), `CM_PORT=${form === 'plain' ? PORT : '39111'}\n`);
  writeDb(box, [{ n: 1, status: 'running', baseline: true }]);
  return box;
}

/** As an agent runs it: nothing in the environment says the port, the database is in use. */
const flow = (box: Box, line: string, env: Record<string, string> = {}): Ran =>
  run(box, `unset CM_PORT; ${line.replaceAll('{TARGET_DIR}', box.project).replaceAll('{port}', PORT)}`, {
    listeners: [4111],
    holders: [4111],
    env: { CM_PORT: '', ...env },
  });
/** Inherited by the shell the line is typed in, not written on it. */
const INHERITED = { CM_REBUILD_OVER_TASKS: VALUE };

const portsLookedAt = (box: Box): string[] => [
  ...new Set(lsofCallsOf(box).flatMap((line) => /-iTCP:(\d+)/.exec(line)?.[1] ?? [])),
];
const names = (box: Box): string[] => calledOf(box).map((line) => line.split('|')[0]);
const consents = (box: Box): string[] => calledOf(box).map((line) => line.split('|')[2]);

describe('Issue #5054: where the skill puts the check', () => {
  it('has it after Step 1 and before Step 2, and says both roads pass it', () => {
    const at = ['### Step 1:', '### Step 1.5', '### Step 2'].map((heading) => SKILL.indexOf(heading));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThanOrEqual(0);
    expect(SKILL.slice(at[1], at[2])).toContain('しない道');
    expect(SKILL.slice(0, at[0])).toContain('Step 1.5 の確認の後で');
  });

  it('tells one way to add the consent, for the three roads: the way these tests add it', () => {
    expect(SKILL).toContain(
      '`then` の後の呼び出し `./scripts/check-open-tasks.sh` の直前（`[ -f … ]` の中ではない）に `CM_REBUILD_OVER_TASKS=<値>` を足す。' +
        'ビルドしない道は `./scripts/restart-nobuild.sh` の直前に足す。行に在る `CM_PORT={port}` は残す'
    );
    expect(SKILL).not.toContain('export CM_REBUILD_OVER_TASKS');
    expect(SKILL).not.toContain('CM_REBUILD_OVER_TASKS=<値> ./scripts/restart-nobuild.sh');
  });
});

describe.each(FORMS)('Issue #5054: the lines of the skill (%s)', (form) => {
  it.each([
    ['Step 1.5', checkLine],
    ['Step 2', rebuildLine],
    ['without a build', noBuildLine],
  ] as const)('%s: stops nothing while a task is open, and looks at the port of the line', (_step, line) => {
    const box = withTask(form);
    const before = contentsOf(box);
    const ran = flow(box, line(form));
    expect(ran.code, ran.stderr).toBe(1);
    expect(ran.stderr).toContain(shortId(1));
    expect(calledOf(box)).toEqual([]);
    expect(portsLookedAt(box)).toEqual([PORT]);
    expect(contentsOf(box)).toEqual(before);
  });

  const passed = (names: string[], port: string): string[] => names.map((name) => `${name}|${port}|unset`);
  const STARTS = ['stop.sh', 'build-and-start.sh'];
  const NO_BUILD = ['stop-server.sh', 'start.sh'];
  // Without a port on the line, the stop and the start of restart-nobuild.sh read .env themselves.
  const noBuildPort = form === 'plain' ? 'unset' : PORT;

  it.each([
    ['Step 1.5', checkLine, [] as string[]],
    ['Step 2', rebuildLine, passed(STARTS, PORT)],
    ['without a build', noBuildLine, passed(NO_BUILD, noBuildPort)],
  ] as const)('with the consent, %s: looks at the port of the line, and the value goes no further', (_step, line, called) => {
    const box = withTask(form);
    const ran = flow(box, agreed(line(form)));
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain('承知で進めます');
    expect(portsLookedAt(box)).toEqual([PORT]);
    expect(calledOf(box)).toEqual(called);
  });

  it('with the consent: the check, then Step 2, to the start', () => {
    const box = withTask(form);
    expect(flow(box, agreed(checkLine(form))).code).toBe(0);
    expect(flow(box, agreed(rebuildLine(form))).code).toBe(0);
    expect(calledOf(box)).toEqual(passed(STARTS, PORT));
  });

  it('an older branch without the script: one warning, then as before, and an inherited value is not passed on', () => {
    const box = withTask(form);
    fs.rmSync(path.join(box.project, 'scripts/check-open-tasks.sh'));
    for (const line of [checkLine(form), rebuildLine(form)]) {
      const ran = flow(box, line, INHERITED);
      expect(ran.code, ran.stderr).toBe(0);
      expect(ran.stderr).toBe('WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.\n');
    }
    expect(names(box)).toEqual(STARTS);
    expect(consents(box)).toEqual(['unset', 'unset']);
  });

  it('M10b without the unset the start gets an inherited value', () => {
    const line = rebuildLine(form);
    expect(line).toContain('&& unset CM_REBUILD_OVER_TASKS ');
    const right = withTask(form);
    expect(flow(right, line, INHERITED).code).toBe(0);
    expect(consents(right)).toEqual(['unset', 'unset']);
    const wrong = withTask(form);
    flow(wrong, line.replace('&& unset CM_REBUILD_OVER_TASKS ', ''), INHERITED);
    expect(consents(wrong)).toEqual([VALUE, VALUE]);
  });
});

describe('Issue #5054: the wording before, on the road without a build', () => {
  it('left CM_PORT off the line, and so looked at the port of .env', () => {
    const box = withTask('withPort');
    flow(box, `cd {TARGET_DIR} && CM_REBUILD_OVER_TASKS=${VALUE} ./scripts/restart-nobuild.sh`);
    expect(portsLookedAt(box)).toEqual(['39111']);
  });
});

describe('Issue #5054: M12 a line that does not give the script the port', () => {
  it.each([checkLine, rebuildLine])('looks at another one', (line) => {
    const box = withTask('withPort');
    const wrong = line('withPort').replace('CM_PORT={port} ./scripts/check-open-tasks.sh', './scripts/check-open-tasks.sh');
    expect(wrong).not.toBe(line('withPort'));
    flow(box, wrong);
    expect(portsLookedAt(box)[0]).toBe('39111');
  });
});
