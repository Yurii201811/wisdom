import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { diagnose } from '../src/setup/doctor.js';
import { HOOKS, hookStates, installHooks, removeHooks } from '../src/team/githooks.js';
import { readPolicy, recordRef, refExists, writePolicy } from '../src/team/gitrefs.js';
import { remindHooks } from '../src/team/reminder.js';
import { marker } from '../src/core/paths.js';
import { observeSession, openSession } from './session.js';

// Issues #10 and #13: a team project whose git hooks are missing or not working here.
const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const absent = { claude: 'wisdom-test-no-such-harness', codex: 'wisdom-test-no-such-harness', pi: () => undefined };

function person(root: string, name: string, origin?: string) {
  const dir = path.join(root, name);
  if (origin) execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir], { windowsHide: true, stdio: 'ignore' });
  else fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!origin) git('init', '-q', '-b', 'main');
  git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\n');
  const real = fs.realpathSync(dir), data = path.join(real, '.wisdom');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, marker), JSON.stringify({ project: real }));
  return { dir: real, data, git };
}
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-hooks-')));
const stateOf = (me: { dir: string; data: string }, name: string) => hookStates(me.dir, me.data).find(hook => hook.name === name)!.state;
const doctor = async (data: string) => (await diagnose(data, absent)).find(check => check.name === 'Git hooks');

/** A terminal that answers `answer` and keeps what it was shown. */
function terminal(answer: boolean, me: { dir: string; data: string }) {
  const said: string[] = [], asked: string[] = [];
  return { said, asked, io: (now?: number) => ({ now, say: (line: string) => { said.push(line); }, ask: async (question: string) => { asked.push(question); return answer; },
    install: () => { installHooks(me.dir, me.data); } }) };
}

test('doctor names each missing hook and what it costs, and is quiet in local mode', { skip: !hasGit }, async () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    assert.equal(await doctor(me.data), undefined, 'local mode needs no hooks');
    writePolicy(me.dir);
    const none = await doctor(me.data);
    assert.equal(none?.level, 'problem');
    assert.equal(none?.fix, 'wisdom team hooks on');
    for (const name of HOOKS) assert.match(none!.detail, new RegExp(name));
    installHooks(me.dir, me.data);
    assert.equal((await doctor(me.data))?.level, 'ok');
    const costs = { 'prepare-commit-msg': /no Wisdom-Record line/, 'post-commit': /no guide/, 'post-rewrite': /not linked/, 'pre-push': /not sent to the team/ };
    for (const name of HOOKS) {
      fs.rmSync(path.join(me.dir, '.git', 'hooks', name));
      const check = await doctor(me.data);
      assert.equal(check?.level, 'problem');
      assert.match(check!.detail, new RegExp(`^${name} missing, so`));
      assert.match(check!.detail, costs[name]);
      for (const other of HOOKS) if (other !== name) assert.doesNotMatch(check!.detail, costs[other]);
      installHooks(me.dir, me.data);
    }
    removeHooks(me.dir);
    assert.equal((await doctor(me.data))?.level, 'problem', 'turned off is a problem too');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a hook that is there but cannot do its work counts as broken; one that works another way does not', { skip: !hasGit }, () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    writePolicy(me.dir);
    const file = path.join(me.dir, '.git', 'hooks', 'pre-push');
    const change = (edit: (text: string) => string) => { installHooks(me.dir, me.data); fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8'))); return stateOf(me, 'pre-push'); };
    const slash = (text: string) => text.replaceAll('\\', '/');
    const node = slash(process.execPath), gone = slash(path.join(root, 'gone'));
    assert.equal(change(text => text), 'ok');
    assert.equal(change(text => text.replaceAll('\n', '\r\n')), 'ok');
    // beta.2's pre-push did not hand git's list on.
    assert.equal(change(text => text.replace('input=$(cat)\n', '').replace(`printf '%s\\n' "$input" | "${node}"`, `"${node}"`)), 'broken');
    assert.equal(change(text => text.replace(`"${node}"`, `"${gone}"`)), 'broken');
    assert.equal(change(text => text.replace(slash(bin), gone)), 'broken');
    assert.equal(change(text => text.replace(slash(me.data), gone)), 'broken');
    assert.equal(change(text => text.split('\n').map(line => line.includes('githook') ? `# ${line}` : line).join('\n')), 'broken');
    assert.equal(change(() => '#!/bin/sh\necho mine\n'), 'missing');
    const otherNode = path.join(root, 'node-other'); fs.writeFileSync(otherNode, '');
    assert.equal(change(text => text.replace(`"${node}"`, `"${slash(otherNode)}"`)), 'ok', 'another Node that exists');
    const otherCopy = path.join(root, 'bin.js'); fs.writeFileSync(otherCopy, '');
    assert.equal(change(text => text.replace(slash(bin), slash(otherCopy))), 'other');
    if (process.platform !== 'win32') { installHooks(me.dir, me.data); fs.chmodSync(file, 0o644); assert.equal(stateOf(me, 'pre-push'), 'broken'); }

    // A folder the repository tracks: the line Wisdom printed, in the person's own hook.
    installHooks(me.dir, me.data);
    const line = fs.readFileSync(path.join(me.dir, '.git', 'hooks', 'post-commit'), 'utf8').split('\n').find(text => text.includes('githook'))!;
    fs.mkdirSync(path.join(me.dir, '.husky'));
    fs.writeFileSync(path.join(me.dir, '.husky', 'post-commit'), `#!/bin/sh\nnpm test\n${line}\n`, { mode: 0o755 });
    me.git('add', '.husky'); me.git('config', 'core.hooksPath', '.husky');
    assert.equal(stateOf(me, 'post-commit'), 'ok');
    assert.equal(stateOf(me, 'pre-push'), 'missing');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the question comes once a day, a no is never remembered, and a yes sets the hooks up', { skip: !hasGit }, async () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    const start = Date.parse('2026-12-03T10:00:00Z'), hour = 3_600_000;
    const no = terminal(false, me);
    await remindHooks(me.dir, me.data, no.io(start));
    assert.deepEqual([no.said, no.asked], [[], []], 'local mode: nothing');

    writePolicy(me.dir);
    await remindHooks(me.dir, me.data, no.io(start));
    assert.equal(no.asked.length, 1);
    assert.match(no.asked[0], /Anyone who can read this repository can read them/);
    assert.match(no.said.join('\n'), /not sent to the team/);
    const before = no.said.length;
    await remindHooks(me.dir, me.data, no.io(start + 23 * hour));
    assert.equal(no.asked.length, 1, 'not again the same day');
    assert.equal(no.said.length, before + 1, 'one line instead');
    assert.match(no.said.at(-1)!, /Fix: wisdom team hooks on$/);
    await remindHooks(me.dir, me.data, no.io(start + 25 * hour));
    assert.equal(no.asked.length, 2, 'asked again the next day');
    await remindHooks(me.dir, me.data, no.io(start));
    assert.equal(no.asked.length, 3, 'a clock set back does not silence it');
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'missing'), 'a no changes nothing');

    const yes = terminal(true, me);
    await remindHooks(me.dir, me.data, yes.io(start + 50 * hour));
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'ok'));
    await remindHooks(me.dir, me.data, yes.io(start + 100 * hour));
    assert.equal(yes.asked.length, 1, 'nothing to ask once they work');

    // Only post-rewrite missing (an upgrade): nothing new would be sent, so it does not say so.
    fs.rmSync(path.join(me.dir, '.git', 'hooks', 'post-rewrite'));
    await remindHooks(me.dir, me.data, yes.io(start + 150 * hour));
    assert.doesNotMatch(yes.asked[1], /Anyone who can read/);
    assert.equal(stateOf(me, 'post-rewrite'), 'ok');

    // A team file nobody can read never stops a command.
    fs.writeFileSync(path.join(me.dir, 'wisdom-team.yaml'), 'version: [');
    await remindHooks(me.dir, me.data, yes.io(start + 200 * hour));
    assert.equal(yes.asked.length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('with no terminal, commands neither ask nor remind', { skip: !hasGit }, () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    writePolicy(me.dir);
    const env = { ...process.env }; for (const key of ['WISDOM_SESSION', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CI', 'WISDOM_DATA_DIR']) delete env[key];
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args, '--cwd', me.dir], { encoding: 'utf8', env, windowsHide: true });
    const usage = run('usage');
    assert.match(usage.stderr, /not running/, 'the command itself ran');
    assert.doesNotMatch(usage.stdout + usage.stderr, /team project|Set them up/);
    assert.equal(fs.existsSync(path.join(me.data, 'hooks-asked.json')), false);
    run('team', 'hooks', 'on');
    assert.match(run('team', 'hooks', 'off').stdout, /asks once a day/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a team file that came with a pull: doctor says so, and once the hooks are in, the next push sends the commits made before', { skip: !hasGit }, async () => {
  const root = temp();
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const alice = person(root, 'alice');
  alice.git('remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\ntwo\n');
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', 'origin', 'main');
  const bob = person(root, 'bob', origin);
  const daemon = await startDaemon(bob.data, 0);
  try {
    writePolicy(alice.dir);
    alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'team mode'); alice.git('push', '-q', 'origin', 'main');
    bob.git('pull', '-q');
    const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'bob-session-1', workspaceRoot: bob.dir, source: null });
    const send = (type: string, extra: Record<string, unknown>) => observeSession(daemon.connection, id, { observationId: randomUUID(), type, ...extra });
    await send('input', { data: { text: 'Make two say TWO.' } });
    await send('tool_started', { toolCallId: 'e1', toolName: 'edit', data: { input: { path: 'a.ts' } } });
    fs.writeFileSync(path.join(bob.dir, 'a.ts'), 'one\nTWO\n');
    await send('tool_finished', { toolCallId: 'e1', toolName: 'edit', isError: false, data: { content: 'ok' } });
    bob.git('commit', '-q', '-am', 'shout');
    const sha = bob.git('rev-parse', 'HEAD');
    for (let waited = 0; !refExists(bob.dir, recordRef(sha)) && waited < 20_000; waited += 200) await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(refExists(bob.dir, recordRef(sha)), 'the daemon kept its record');
    bob.git('push', '-q', 'origin', 'main');
    const remote = () => bob.git('ls-remote', origin, 'refs/wisdom/*');
    assert.equal(remote(), '', 'the bug: nothing reached the team');
    assert.match((await doctor(bob.data))!.detail, /pre-push missing/);

    const yes = terminal(true, bob);
    await remindHooks(bob.dir, bob.data, yes.io());
    assert.equal((await doctor(bob.data))?.level, 'ok');
    fs.writeFileSync(path.join(bob.dir, 'b.ts'), 'three\n');
    bob.git('add', '-A'); bob.git('commit', '-q', '-m', 'by hand'); bob.git('push', '-q', 'origin', 'main');
    const base = `refs/wisdom/${readPolicy(bob.dir)!.repoId}`;
    assert.match(remote(), new RegExp(`${base}/records/${sha}`));
    assert.match(remote(), new RegExp(`${base}/sessions/`));
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
