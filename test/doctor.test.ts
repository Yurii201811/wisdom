import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { startDashboard } from '../src/service/dashboard.js';
import { diagnose, formatChecks } from '../src/setup/doctor.js';
import { hookState } from '../src/harnesses/launch.js';
import { connectClaudeCode, installClaudeCode } from '../src/harnesses/claude-code/launch.js';
import { connectPi } from '../src/harnesses/pi/launch.js';
import { marker, spoolDir } from '../src/core/paths.js';
import { welcome } from '../src/setup/welcome.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const absent = { claude: 'wisdom-test-no-such-harness', codex: 'wisdom-test-no-such-harness', pi: () => undefined };

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-doctor-'));
  const data = path.join(root, '.wisdom');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, marker), JSON.stringify({ project: root }));
  return { root, data };
}
const named = (checks: Awaited<ReturnType<typeof diagnose>>, name: string) => checks.find(check => check.name === name)!;

test('doctor reports a stopped daemon and never starts one', async () => {
  const { root, data } = project();
  try {
    const checks = await diagnose(data, absent);
    assert.equal(named(checks, 'Daemon').level, 'note');
    assert.match(named(checks, 'Daemon').detail, /not running/);
    assert.equal(named(checks, 'Claude Code').detail, 'not installed');
    assert(!fs.existsSync(path.join(data, 'daemon.json')), 'no daemon was started');
    assert(!fs.existsSync(path.join(data, 'harnesses')), 'no hooks were written');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('doctor notes an mcp line in wisdom.yaml, which does nothing since 0.7.0', async () => {
  const { root, data } = project();
  try {
    fs.writeFileSync(path.join(root, 'wisdom.yaml'), 'version: 1\nmcp: true\n');
    const settings = named(await diagnose(data, absent), 'Settings');
    assert.equal(settings.level, 'note');
    assert.match(settings.detail, /mcp setting does nothing since 0\.7\.0/);
    assert.equal(settings.fix, 'remove the mcp line from wisdom.yaml');
    fs.writeFileSync(path.join(root, 'wisdom.yaml'), 'version: 1\n');
    assert.equal(named(await diagnose(data, absent), 'Settings').level, 'ok');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('doctor names hooks that lost their copy of Wisdom, and the command that repairs them', async () => {
  const { root, data } = project();
  try {
    connectClaudeCode(data); connectPi(data);
    assert.equal(hookState(data, 'claude-code', 'project'), 'current');
    assert.equal(hookState(data, 'codex', 'project'), 'none');
    const file = path.join(root, '.claude', 'settings.local.json');
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replaceAll('integrations/claude-code/hook.mjs', 'gone/integrations/claude-code/hook.mjs'));
    assert.equal(hookState(data, 'claude-code', 'project'), 'stale');
    const checks = await diagnose(data, absent);
    const claude = named(checks, 'Claude Code');
    assert.equal(claude.level, 'problem');
    assert.equal(claude.fix, 'wisdom connect');
    const output = formatChecks(root, checks);
    assert.match(output, /problem\s+Claude Code\s+its hooks point to a copy of Wisdom that has moved or gone/);
    assert.match(output, /fix: wisdom connect/);
    assert.match(output, /1 problem found\.$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('doctor says a harness set up only in an earlier version\'s separate login records nothing started here', async () => {
  const { root, data } = project();
  try {
    installClaudeCode(data);
    const claude = named(await diagnose(data, { ...absent, claude: process.execPath }), 'Claude Code');
    assert.equal(claude.level, 'note');
    assert.match(claude.detail, /set up only in Wisdom's separate login from an earlier version, so Claude Code started here is not recorded/);
    assert.equal(claude.fix, 'wisdom connect');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('doctor notices hooks that run another copy of Wisdom which still exists', () => {
  const { root, data } = project();
  try {
    const other = path.join(root, 'old-node', 'wisdom', 'integrations', 'claude-code');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'hook.mjs'), '');
    const home = path.join(data, 'harnesses', 'claude-code', 'home');
    fs.mkdirSync(home, { recursive: true });
    const hook = path.join(other, 'hook.mjs').replaceAll('\\', '/');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${hook}" "${data}"` }] }] } }));
    assert.equal(hookState(data, 'claude-code'), 'other');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('doctor reads a running daemon and counts events waiting in the spool', async () => {
  const { root, data } = project();
  const daemon = await startDaemon(data, 0);
  try {
    const folder = path.join(spoolDir(data), 'pi', 'session');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'one.json'), '{}');
    const checks = await diagnose(data, absent);
    assert.equal(named(checks, 'Daemon').level, 'ok');
    assert.match(named(checks, 'Daemon').detail, /^running at http:\/\/127\.0\.0\.1:\d+ \(PID \d+\), 0 sessions$/);
    assert.match(named(checks, 'Spool').detail, /^1 event waiting/);
  } finally {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing dashboard says how to get it and leaves recording alone', () => {
  const { root, data } = project();
  try {
    const dashboard = startDashboard(data, 0, path.join(root, 'not-built'));
    const state = dashboard.state();
    assert.equal(state.status, 'unavailable');
    assert.match((state as { reason: string }).reason, /Reinstall the package; in a clone, run npm run dashboard:install, then npm run dashboard:build\./);
    dashboard.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the installed command prints its version, and --cwd works on every project command', () => {
  const { root, data } = project();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-empty-'));
  try {
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', cwd: os.tmpdir() });
    // A release (0.3.0) or a prerelease (0.3.1-beta.0).
    assert.match(run('--version').stdout.trim(), /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/);
    const help = run('--help').stdout;
    assert.doesNotMatch(help, /npm/);
    assert.match(help, /wisdom doctor/);
    const status = run('daemon', 'status', '--cwd', root);
    assert.match(status.stderr, /Wisdom daemon is not running/);
    assert.doesNotMatch(status.stderr, /not valid/);
    // Renamed in 0.7.0 (policy 5.34): each old name says the new one, and runs nothing.
    assert.match(run('usage', '--cwd', root).stderr, /^wisdom usage is now: wisdom view usage/);
    assert.match(run('dashboard', '--cwd', root).stderr, /^wisdom dashboard is now: wisdom view usage/);
    assert.match(run('commits', '--cwd', root).stderr, /^wisdom commits is now: wisdom view commits .*wisdom commits deploy\|build\|prune stay\./);
    assert.match(run('guide', 'model', 'enable', '--cwd', root).stderr, /^wisdom guide model enable is now: wisdom guide model on/);
    assert.match(run('view', 'bogus', '--cwd', root).stderr, /^Use: wisdom view \[usage \| commits \[--local\|--team\]\]/);
    assert.match(run('view', 'usage', '--team', '--cwd', root).stderr, /^--local and --team go with wisdom view commits\./);
    assert.match(run('view', 'commits', '--team', '--local', '--cwd', root).stderr, /^Use one: /);
    assert.match(run('view', 'commits', '--team', '--cwd', root).stderr, /^This repository is not in team mode, so there is no team Commits\./);
    for (const line of ['wisdom view usage', 'wisdom view commits [--local]', 'wisdom view commits --team', 'wisdom ask', 'wisdom team check --range', 'wisdom guide model on|off']) assert.ok(help.includes(line), line);
    assert.doesNotMatch(help, /wisdom usage|wisdom dashboard|--emit|team init|enable\|disable|^  wisdom check/m);
    assert.match(run('open', '--cwd', root).stderr, /Use: wisdom open POSITION/);
    assert.match(run('resume', '--cwd', root).stderr, /wisdom resume is gone: .*claude --resume/);
    assert.match(run('track', 'claude', '--cwd', root).stderr, /wisdom track is gone: after wisdom connect, start claude/);
    assert.match(run('connect', '--separate-login', '--cwd', root).stderr, /--separate-login is gone/);
    assert.doesNotMatch(help, /wisdom track|wisdom resume|separate-login|setup-hooks/);
    assert.match(run('team', 'check', '--cwd', root).stderr, /^Use: wisdom team check --range <base>\.\.<head>, in CI\./);
    // These would start a daemon inside a project, so aim them at a folder that is not one:
    // the answer proves --cwd was accepted and used.
    for (const command of ['glance', 'mcp']) assert.match(run(command, '--cwd', empty).stderr, /is not inside a Wisdom project/);
    assert.match(run('doctor', '--cwd', root).stdout, /No problems found\.|problem/);
    assert(!fs.existsSync(path.join(data, 'daemon.json')), 'doctor started no daemon');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('outside a project, doctor says to run init', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-empty-'));
  try {
    const run = spawnSync(process.execPath, [bin, 'doctor', '--cwd', empty], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /is not inside a Wisdom project\. Run: wisdom connect/);
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test('wisdom alone welcomes: where the project stands and what to run next, changing nothing', async () => {
  const { root, data } = project();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-empty-'));
  try {
    const outside = await welcome(empty, undefined);
    assert.match(outside, /██╗    ██╗██╗███████╗/);
    assert.match(outside, /Your agents can forget\. Wisdom remembers\.  v\d+\.\d+\.\d+/);
    // Too narrow for the banner: the one-line mark.
    const narrow = await welcome(empty, undefined, undefined, 40);
    assert.match(narrow, /◆ wisdom\n/);
    assert.doesNotMatch(narrow, /██/);
    assert.match(outside, /Not set up here\. Run: wisdom connect/);
    assert.match(await welcome(root, data), /This project\s+not connected · Run: wisdom connect/);
    connectClaudeCode(data);
    const here = await welcome(root, data);
    assert.match(here, /This project\s+connected · claude\n/);
    assert.match(here, /Recording\s+stopped · starts with your next agent/);
    assert.doesNotMatch(here, /Team mode/);
    assert.match(here, /wisdom glance\s+your sessions, newest first/);
    assert(!fs.existsSync(path.join(data, 'daemon.json')), 'the welcome started no daemon');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('colour only at a terminal: piped output is plain, NO_COLOR keeps it plain, FORCE_COLOR colours it', () => {
  const { root } = project();
  try {
    const run = (env: Record<string, string>, ...args: string[]) => {
      const base = { ...process.env };
      delete base.NO_COLOR; delete base.FORCE_COLOR; delete base.NODE_DISABLE_COLORS;
      return spawnSync(process.execPath, [bin, ...args, '--cwd', root], { encoding: 'utf8', env: { ...base, ...env } }).stdout;
    };
    // Colour codes start with ESC [. Nothing here changes the ledger (glance, open), which is never coloured.
    const escape = /\x1b\[/;
    for (const args of [[], ['--help'], ['doctor']]) {
      assert.doesNotMatch(run({}, ...args), escape, `${args.join(' ') || 'wisdom'} piped`);
      assert.doesNotMatch(run({ NO_COLOR: '1' }, ...args), escape);
      assert.match(run({ FORCE_COLOR: '1' }, ...args), escape, `${args.join(' ') || 'wisdom'} forced`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
