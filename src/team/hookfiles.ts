import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitText } from './gitrefs.js';

/** The hook files themselves: which ones, their text, installing, removing and checking them.
 * What each hook does when git runs it is githooks.ts. Apart from it so the doctor, which the
 * read layer imports, can check the files without loading everything a hook runs. */

export const HOOKS = ['prepare-commit-msg', 'post-commit', 'post-rewrite', 'pre-push'] as const;
/** The one hook `wisdom guide model enable` installs in a local-mode repository. */
export const LOCAL_HOOKS = ['post-commit'] as const;
export type HookName = typeof HOOKS[number];
const MARK = '# wisdom team-mode hook';
export const bin = fileURLToPath(new URL('../bin.js', import.meta.url));
const unix = (file: string) => file.replaceAll('\\', '/');

export function hooksDir(project: string): string {
  return path.resolve(project, gitText(project, ['rev-parse', '--git-path', 'hooks']));
}

const ours = (file: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(MARK);

/** `missing`: not Wisdom's, or not there. `broken`: Wisdom's, but it does not do its work: its
 * copy of Wisdom, its Node or its data folder is gone or another one, its text is an earlier
 * version's, or it is not executable. `other`: works, through another copy of Wisdom. */
export type HookState = 'ok' | 'missing' | 'broken' | 'other';

function samePath(a: string, b: string): boolean {
  const real = (file: string) => { try { return fs.realpathSync.native(file); } catch { return path.resolve(file); } };
  const [x, y] = [real(a), real(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function hookState(file: string, name: HookName, dataDir: string): HookState {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'); } catch { return 'missing'; }
  // A hook of the person's own may hold Wisdom's line (a folder the repository tracks, where
  // installHooks writes nothing and prints the line to add), so the call is what counts.
  const call = text.split('\n').filter(line => !line.trim().startsWith('#'))
    .map(line => /"([^"]+)" "([^"]+)" githook (\S+) --data "([^"]+)"/.exec(line)).find(match => match?.[3] === name);
  if (!call) return text.includes(MARK) ? 'broken' : 'missing';
  const [, node, cli, , data] = call;
  // git skips a hook that is not executable; Windows has no such bit.
  const runs = process.platform === 'win32' || (fs.statSync(file).mode & 0o111) !== 0;
  if (!runs || !fs.existsSync(node) || !fs.existsSync(cli) || !samePath(data, dataDir)) return 'broken';
  if (text.includes(MARK) && text !== script(name, data, node, cli)) return 'broken';
  return samePath(cli, bin) ? 'ok' : 'other';
}

/** Each team-mode hook as it is on disk now. Throws when git cannot say where its hooks are. */
export function hookStates(project: string, dataDir: string): { name: HookName; state: HookState }[] {
  const dir = hooksDir(project);
  return HOOKS.map(name => ({ name, state: hookState(path.join(dir, name), name, dataDir) }));
}

/** All four work, through this copy of Wisdom or another. */
export function hooksInstalled(project: string, dataDir: string): boolean {
  try { return hookStates(project, dataDir).every(({ state }) => state === 'ok' || state === 'other'); } catch { return false; }
}

/** What a person loses while these hooks are missing or broken, as one clause. */
export function hookLoss(names: readonly string[]): string {
  const lost = [
    ...(names.includes('pre-push') ? ['your agent work is not sent to the team when you push'] : []),
    ...(names.includes('post-commit') ? ['no guide is written after your commits'] : []),
    ...(names.includes('post-rewrite') ? ['amended and rebased commits are not linked to their records'] : []),
    ...(names.includes('prepare-commit-msg') ? ['your commits get no Wisdom-Record line'] : []),
  ];
  return lost.length < 2 ? lost.join('') : `${lost.slice(0, -1).join(', ')} and ${lost.at(-1)}`;
}

/** Wisdom's post-commit hook keeps each commit's record (team mode, or local `wisdom guide model enable`). */
export function postCommitInstalled(project: string): boolean {
  try { return ours(path.join(hooksDir(project), 'post-commit')); } catch { return false; }
}

function script(name: string, dataDir: string, node = process.execPath, cli = bin): string {
  const call = `"${unix(node)}" "${unix(cli)}" githook ${name} --data "${unix(dataDir)}" "$@"`;
  // pre-push and post-rewrite read git's list on stdin; a chained hook gets it too, and so does
  // Wisdom: post-rewrite the old and new shas, pre-push the commits being pushed (policy 5.22).
  // Every other call reads nothing.
  const stdin = name === 'pre-push' || name === 'post-rewrite';
  const chain = stdin
    ? 'input=$(cat)\nif [ -x "$0.pre-wisdom" ]; then printf \'%s\\n\' "$input" | "$0.pre-wisdom" "$@" || exit $?; fi\n'
    : 'if [ -x "$0.pre-wisdom" ]; then "$0.pre-wisdom" "$@" || exit $?; fi\n';
  const run = stdin ? `printf '%s\\n' "$input" | ${call} || true` : `${call} </dev/null || true`;
  return `#!/bin/sh\n${MARK}: ${name}. Remove with: wisdom team hooks off (team mode) or wisdom guide model disable (local mode)\n${chain}${run}\nexit 0\n`;
}

export function installHooks(project: string, dataDir: string, names: readonly HookName[] = HOOKS): { dir: string; chained: string[] } {
  const dir = hooksDir(project);
  const inside = path.relative(project, dir);
  if (!inside.startsWith('..') && !path.isAbsolute(inside) && gitText(project, ['ls-files', '--', inside])) {
    throw new Error(`Git runs hooks from ${dir}, a folder this repository tracks (Husky, say), so Wisdom will not write into it. `
      + `Add these lines to its hooks instead: ${names.map(name => `${name}: ${script(name, dataDir).split('\n').find(line => line.includes('githook'))}`).join('; ')}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const chained: string[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && !ours(file) && !fs.existsSync(`${file}.pre-wisdom`)) { fs.renameSync(file, `${file}.pre-wisdom`); chained.push(name); }
    fs.writeFileSync(file, script(name, dataDir), { mode: 0o755 });
  }
  return { dir, chained };
}

export function removeHooks(project: string, names: readonly HookName[] = HOOKS): string[] {
  const dir = hooksDir(project);
  const removed: string[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (!ours(file)) continue;
    fs.rmSync(file);
    if (fs.existsSync(`${file}.pre-wisdom`)) fs.renameSync(`${file}.pre-wisdom`, file);
    removed.push(name);
  }
  return removed;
}
