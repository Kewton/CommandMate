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

/** What the skill says to add when a person has agreed. */
const VALUE = shortId(1);
const agreed = {
  check: (line: string): string => line.replace('./scripts/check-open-tasks.sh;', `CM_REBUILD_OVER_TASKS=${VALUE} ./scripts/check-open-tasks.sh;`),
  rebuild: (line: string): string => line.replace('cd {TARGET_DIR} && ', `cd {TARGET_DIR} && export CM_REBUILD_OVER_TASKS=${VALUE} && `),
  noBuild: (line: string): string => line.replace('./scripts/restart-nobuild.sh', `CM_REBUILD_OVER_TASKS=${VALUE} ./scripts/restart-nobuild.sh`),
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
const flow = (box: Box, line: string): Ran =>
  run(box, `unset CM_PORT; ${line.replaceAll('{TARGET_DIR}', box.project).replaceAll('{port}', PORT)}`, {
    listeners: [4111],
    holders: [4111],
    env: { CM_PORT: '' },
  });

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

  it('tells how to add the consent the way these tests add it', () => {
    expect(SKILL).toContain('export CM_REBUILD_OVER_TASKS=<値> &&');
    expect(SKILL).toContain('cd {TARGET_DIR} && CM_REBUILD_OVER_TASKS=<値> ./scripts/restart-nobuild.sh');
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

  it('with the consent: the check, then Step 2, to the start, which does not get the value', () => {
    const box = withTask(form);
    expect(flow(box, agreed.check(checkLine(form))).code).toBe(0);
    const ran = flow(box, agreed.rebuild(rebuildLine(form)));
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain('承知で進めます');
    expect(names(box)).toEqual(['stop.sh', 'build-and-start.sh']);
    expect(consents(box)).toEqual(['unset', 'unset']);
  });

  it('with the consent: the check, then the road without a build, to the start', () => {
    const box = withTask(form);
    expect(flow(box, agreed.check(checkLine(form))).code).toBe(0);
    const ran = flow(box, agreed.noBuild(noBuildLine(form)));
    expect(ran.code, ran.stderr).toBe(0);
    expect(names(box)).toEqual(['stop-server.sh', 'start.sh']);
    expect(consents(box)).toEqual(['unset', 'unset']);
  });

  it('an older branch without the script: one warning, then as before, and the value is not passed on', () => {
    const box = withTask(form);
    fs.rmSync(path.join(box.project, 'scripts/check-open-tasks.sh'));
    for (const line of [checkLine(form), agreed.rebuild(rebuildLine(form))]) {
      const ran = flow(box, line);
      expect(ran.code, ran.stderr).toBe(0);
      expect(ran.stderr).toBe('WARNING: scripts/check-open-tasks.sh is not in this branch; continuing without the check.\n');
    }
    expect(names(box)).toEqual(['stop.sh', 'build-and-start.sh']);
    expect(consents(box)).toEqual(['unset', 'unset']);
  });

  it('M10b without the unset the start gets the value', () => {
    const box = withTask(form);
    const line = rebuildLine(form);
    expect(line).toContain('&& unset CM_REBUILD_OVER_TASKS ');
    flow(box, agreed.rebuild(line.replace('&& unset CM_REBUILD_OVER_TASKS ', '')));
    expect(consents(box)).toEqual([VALUE, VALUE]);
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
