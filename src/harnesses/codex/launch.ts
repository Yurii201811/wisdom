import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { home, hookCommand, placeSkill, readSettings, resolveCommand, saveOrRemoveSettings, saveSettings, settingsFile, withHooks, withoutHooks, type Command, type Launch, type Place } from '../launch.js';
import { userHome } from '../index.js';

export const hookEvents = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact'] as const;

/** Put Wisdom's hooks in one Codex `hooks.json`, keeping any other hooks there. Returns the command. */
function writeHooks(dataDir: string, place: Place): string {
  const file = settingsFile(dataDir, 'codex', place);
  const settings = readSettings(file);
  const command = hookCommand('codex', dataDir, place === 'project');
  settings.hooks = withHooks(settings.hooks, hookEvents, command, () => ({}),
    event => ({ timeout: event === 'SessionEnd' ? 3 : 40 }));
  saveSettings(file, settings);
  return command;
}

/** Write Wisdom's hooks to `hooks.json` in Codex's home in Wisdom's folder (verified on
 * Codex CLI 0.164.0: listed as user hooks, enabled, untrusted until reviewed in /hooks).
 * Every Codex process that uses this home loads them; ~/.codex is never touched.
 */
export function installCodex(dataDir: string): { home: string; command: string } {
  const folder = home(dataDir, 'codex');
  const command = writeHooks(dataDir, 'home');
  placeSkill(folder, dataDir);
  return { home: folder, command };
}

/** Wisdom's hooks in the project's `.codex/hooks.json` (verified on Codex CLI 0.166.0: loaded
 * only once the project is trusted, from its folder or any below it, and listed as project
 * hooks, untrusted until reviewed in /hooks). Codex uses the person's own home and login.
 */
export function connectCodex(dataDir: string): string {
  writeHooks(dataDir, 'project');
  return settingsFile(dataDir, 'codex', 'project');
}

/** Take Wisdom's hooks out of the project's `.codex/hooks.json`, leaving everything else. */
export function disconnectCodex(dataDir: string): void {
  const file = settingsFile(dataDir, 'codex', 'project');
  const settings = readSettings(file);
  const hooks = withoutHooks(settings.hooks);
  if (hooks) settings.hooks = hooks; else delete settings.hooks;
  saveOrRemoveSettings(file, settings);
}

/** Read hook metadata only. No thread is started and no model is called. */
export async function inspectHooks(program: Command, args: string[], cwd: string, env = process.env): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(program.command, [...program.args, ...args, 'app-server'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let done = false;
    const finish = (error?: Error, result?: unknown) => {
      if (done) return;
      done = true; clearTimeout(timer); lines.close(); child.stdin.end(); child.kill();
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('Codex hook inspection timed out')), 15000);
    const lines = createInterface({ input: child.stdout });
    child.stderr.resume(); // Do not echo unrelated configuration or authentication diagnostics.
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
    child.on('error', error => finish(error));
    child.stdin.on('error', error => finish(error));
    child.on('exit', () => finish(new Error('Codex exited before reporting its recording hooks')));
    lines.on('line', line => {
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      if (message.error) { finish(new Error(`Codex hook inspection failed: ${message.error.message}`)); return; }
      if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
      } else if (message.id === 2) finish(undefined, message.result);
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'wisdom', version: '0.3.0' } } });
  });
}

/** Wisdom's hooks in Codex's home are `user` hooks; in a connected project, `project` hooks. */
export function requireTrustedHooks(result: any, command: string, allowUntrusted = false, place: Place = 'home'): void {
  const entries = result?.data;
  if (!Array.isArray(entries) || entries.length !== 1 || entries[0].errors?.length) {
    throw new Error('Codex could not load Wisdom hooks. Check Codex configuration and managed hook policy.');
  }
  const missing = hookEvents.filter(event => !entries[0].hooks?.some((hook: any) =>
    hook.command === command && hook.eventName === event[0].toLowerCase() + event.slice(1)
    && hook.source === (place === 'project' ? 'project' : 'user') && hook.enabled && (allowUntrusted || hook.trustStatus === 'trusted')));
  if (!missing.length) return;
  throw new Error(place === 'project'
    ? 'Wisdom hooks in this project are missing, disabled, or untrusted. Start codex in the project, trust the project if it asks, '
      + 'review Wisdom hooks in /hooks, then quit and retry. Required: ' + missing.join(', ')
    : 'Wisdom hooks in this session\'s Codex home (Wisdom\'s separate login, from an earlier version) are missing, disabled, or untrusted. '
      + 'Pass --trust-all-hooks to run them anyway. Required: ' + missing.join(', '));
}

/** Inspect the same config/profile overrides used by the interactive process. */
export function inspectionArgs(args: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:--cd|-C|--worktree|--remote)(?:=|$)/.test(arg) || /^-C.+/.test(arg)) {
      throw new Error('Use Wisdom --cwd; changing the Codex workspace or attaching remotely is not supported.');
    }
    if (arg === '--dangerously-bypass-hook-trust') throw new Error('Review Wisdom hooks in /hooks, or pass Wisdom\'s --trust-all-hooks.');
    if (['-c', '--config', '-p', '--profile', '--enable', '--disable'].includes(arg)) {
      if (!args[i + 1]) throw new Error(`Missing Codex value for ${arg}`);
      result.push(arg, args[++i]);
    } else if (/^(?:--config=|--profile=|--enable=|--disable=|-c.+|-p.+)/.test(arg)) result.push(arg);
  }
  for (const arg of result) {
    const value = arg.replace(/^(?:--config=|-c)/, '').trim();
    const key = value.split('=', 1)[0].replace(/["'\s]/g, '');
    if (/^(?:hooks(?:\.|$)|features(?:\.hooks)?$)/.test(key)
      || value === 'hooks' || value === '--disable=hooks') {
      throw new Error('Codex arguments cannot override Wisdom hooks.');
    }
  }
  return result;
}

/** node_repl (shipped with the Codex desktop app) can run shell commands and patches
 * inside one MCP call, so hooks see only that outer call. Best-effort config check.
 */
export function nodeReplEnabled(configText: string, overrides: string[]): boolean {
  if (overrides.some(arg => /mcp_servers\.node_repl\.enabled\s*=\s*false/.test(arg))) return false;
  const section = /^\[mcp_servers\.node_repl\]\s*$([\s\S]*?)(?=^\[(?!mcp_servers\.node_repl[.\]])|(?![\s\S]))/m.exec(configText);
  return !!section && !/^\s*enabled\s*=\s*false\b/m.test(section[1]);
}

export const trustAllWarning = 'WARNING: --trust-all-hooks runs every enabled Codex hook without review for this session, '
  + "including your global hooks and this project's .codex hooks, not only Wisdom's. Use it only in repositories you trust.";

/** Codex with its home in Wisdom's folder, or, in a connected project, with the person's own
 * home, where the project's hooks record it. Either way its hooks must be trusted first.
 */
export async function launchCodex(options: {
  command?: string; args: string[]; dataDir: string; cwd: string; trustAllHooks?: boolean; place?: Place;
}): Promise<Launch> {
  const name = options.command ?? 'codex';
  let program: Command, version: string;
  try {
    program = resolveCommand(name);
    version = execFileSync(program.command, [...program.args, '--version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch { throw new Error(`Cannot run Codex (${name}). Install it or pass --codex-bin.`); }
  const { command } = program;
  const match = /codex-cli (\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match || Number(match[1]) === 0 && Number(match[2]) < 164) throw new Error('Codex CLI 0.164.0 or newer is required.');
  const own = options.place === 'project';
  // In its separate login (an earlier version's session), Codex keeps its sessions, login, hooks and hook trust in Wisdom's folder, not in
  // ~/.codex. Connected, it keeps its own home; `wisdom connect` wrote the project's hooks.
  const installed = own ? { home: userHome('codex'), command: hookCommand('codex', options.dataDir, true) } : installCodex(options.dataDir);
  const env: Record<string, string> = own ? {} : { CODEX_HOME: installed.home };
  const overrides = inspectionArgs(options.args);
  requireTrustedHooks(await inspectHooks(program, overrides, options.cwd, { ...process.env, ...env }), installed.command, options.trustAllHooks, options.place);
  if (options.trustAllHooks) console.error(trustAllWarning);
  const configFile = path.join(installed.home, 'config.toml');
  if (nodeReplEnabled(fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '', overrides)) {
    console.error('Note: the node_repl MCP server is enabled. Commands it runs inside one call are invisible to hooks; '
      + 'Wisdom still records their file changes. Add -- -c mcp_servers.node_repl.enabled=false to see each command.');
  }
  // No MCP tool is added: the skill teaches the same reads (design policy 5.33).
  return { command, env, args: [...program.args, '-C', options.cwd,
    ...(options.trustAllHooks ? ['--dangerously-bypass-hook-trust'] : []), ...options.args] };
}
