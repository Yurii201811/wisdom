import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { agentsToRecord, chooseTeam, offerSync, unattended, type Asker, type SetupIO } from '../src/setup/setup.js';
import { POLICY_FILE, writePolicy } from '../src/team/gitrefs.js';
import { syncOn, workflowFile } from '../src/team/relink.js';

// wisdom connect's questions (policy 5.30, 5.31), answered as a person at a terminal would.
const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const ENTER = Symbol('enter');
type Answer = number | boolean | string | typeof ENTER;

/** A person who answers in this order; ENTER takes the recommended answer, as the terminal does. */
function person(...answers: Answer[]) {
  const asked: { question: string; recommended: unknown; options?: string[] }[] = [], said: string[] = [];
  const next = <T>(recommended: T): T => { const answer = answers.shift(); assert.notEqual(answer, undefined, 'asked more than expected'); return answer === ENTER ? recommended : answer as T; };
  const ask: Asker = {
    yes: async (question, recommended) => { asked.push({ question, recommended }); return next(recommended); },
    choose: async (question, options, recommended) => { asked.push({ question, recommended, options: options.map(option => option.label) }); return next(recommended); },
  };
  const io: SetupIO = { say: line => { said.push(line); }, ask };
  return { io, asked, said, left: () => answers.length };
}

function repo(remote: boolean) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-setup-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  if (remote) git('remote', 'add', 'origin', path.join(dir, '..', 'nowhere.git'));
  return { dir, git, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('agents: every installed agent is recorded, not asked; only wisdom.yaml turns one off by hand', () => {
  assert.deepEqual(agentsToRecord(['claude-code', 'codex', 'pi'], { version: 1 }), { on: ['claude-code', 'codex', 'pi'], off: [] });
  assert.deepEqual(agentsToRecord(['claude-code', 'codex'], { version: 1, harnesses: { claude: false, pi: false } }), { on: ['codex'], off: ['claude-code'] });
  assert.deepEqual(agentsToRecord([], { version: 1 }), { on: [], off: [] }, 'an agent not installed is not recorded');
});

test('team: no remote asks nothing; "No, just me" is recommended and writes nothing', { skip: !hasGit }, async () => {
  const lone = repo(false);
  try {
    const nobody = person();
    assert.equal(await chooseTeam(lone.dir, nobody.io, async () => assert.fail('no deploy')), 'local');
    assert.deepEqual([nobody.asked, nobody.said], [[], []]);
  } finally { lone.done(); }
  const shared = repo(true);
  try {
    const enter = person(ENTER);
    assert.equal(await chooseTeam(shared.dir, enter.io, async () => assert.fail('no deploy')), 'local');
    assert.deepEqual(enter.asked, [{ question: 'Share sessions with a team through this repo?', recommended: 0, options: ['No, just me', 'Yes, I maintain this repo'] }]);
    assert.equal(fs.existsSync(path.join(shared.dir, POLICY_FILE)), false);
    assert.equal(await chooseTeam(shared.dir, { say: () => {}, ask: unattended }, async () => assert.fail('no deploy')), 'local', 'no one to ask: just me');
  } finally { shared.done(); }
});

test('team: a maintainer starts team mode, told what is shared; the CI check is recommended, the dashboard is not', { skip: !hasGit }, async () => {
  const { dir, done } = repo(true);
  try {
    const maintainer = person(1, ENTER, ENTER);
    assert.equal(await chooseTeam(dir, maintainer.io, async () => assert.fail('the dashboard was not chosen')), 'started');
    assert.equal(maintainer.left(), 0);
    assert.ok(fs.existsSync(path.join(dir, POLICY_FILE)));
    assert.ok(maintainer.said.includes('! Team mode: the sessions behind every commit are pushed with it, and anyone who can read the repo can read them.'));
    assert.deepEqual(maintainer.asked.slice(1).map(({ recommended }) => recommended), [false, true]);
    assert.match(maintainer.asked[1]!.question, /Commits dashboard on Vercel/);
    assert.match(maintainer.asked[2]!.question, /CI check that keeps records linked after merges/);
    assert.ok(fs.existsSync(workflowFile(dir)), 'Enter wrote the CI check');
  } finally { done(); }
  const second = repo(true);
  try {
    let deployed = false;
    const maintainer = person(1, true);
    await chooseTeam(second.dir, maintainer.io, async () => { deployed = true; });
    assert.ok(deployed, 'the dashboard writes the CI file itself, so the CI check is not asked');
    assert.equal(maintainer.asked.length, 2);
  } finally { second.done(); }
});

test('team: joining a team repo is a notice, not a question; git pull bringing records is recommended', { skip: !hasGit }, async () => {
  const { dir, done } = repo(true);
  try {
    writePolicy(dir);
    const member = person();
    assert.equal(await chooseTeam(dir, member.io, async () => assert.fail('no deploy')), 'joined');
    assert.deepEqual(member.asked, []);
    assert.deepEqual(member.said, ['! This repo is in team mode: the sessions behind your commits are pushed with them, and anyone who can read the repo can read them.']);

    const nobody = { say: (line: string) => { lines.push(line); }, ask: unattended }, lines: string[] = [];
    await offerSync(dir, nobody);
    assert.equal(syncOn(dir).on, false, 'no one to ask: .git/config is not changed');
    assert.match(lines[0]!, /wisdom team sync on$/);

    const pulling = person(ENTER);
    await offerSync(dir, pulling.io);
    assert.deepEqual(pulling.asked.map(({ recommended }) => recommended), [true]);
    assert.match(pulling.asked[0]!.question, /^Bring teammates' records when you git pull\?/);
    assert.equal(syncOn(dir).on, true, 'Enter turned it on');
    await offerSync(dir, person().io);
  } finally { done(); }
});
