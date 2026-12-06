import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeJson } from '../storage/ledger.js';
import { connectedFile, readConnected, type Connected } from '../core/paths.js';
import { SETTINGS_FILE } from '../core/settings.js';
import { userHome } from '../harnesses/index.js';
import { hookState, placeSkill, removeSkill, settingsFile, settingsFiles } from '../harnesses/launch.js';
import { connectClaudeCode, disconnectClaudeCode } from '../harnesses/claude-code/launch.js';
import { connectCodex, disconnectCodex } from '../harnesses/codex/launch.js';
import { connectPi, disconnectPi } from '../harnesses/pi/launch.js';

export type Connectable = keyof typeof settingsFiles.home;
const connectors: Record<Connectable, { connect: (dataDir: string) => string; disconnect: (dataDir: string) => void }> = {
  'claude-code': { connect: connectClaudeCode, disconnect: disconnectClaudeCode },
  codex: { connect: connectCodex, disconnect: disconnectCodex },
  pi: { connect: connectPi, disconnect: disconnectPi },
};

const BEGIN = '# wisdom connect: local settings naming this machine (wisdom disconnect removes this block)';
const END = '# end wisdom connect';
const DATA_BEGIN = '# wisdom: this project\'s recordings and logins, never committed';
const DATA_END = '# end wisdom data folder';
const SETTINGS_BEGIN = '# wisdom: your own settings for this project';
const SETTINGS_END = '# end wisdom settings';

/** Record these harnesses with the person's own login: Wisdom's hook or extension in the
 * project's own settings, and the reading skill beside them. Nothing reaches git: the files
 * go in `.git/info/exclude`, and a settings file git already tracks is left alone. `off`: harnesses
 * the person chose not to record, whose earlier connection is taken out.
 */
export function connect(dataDir: string, harnesses: Connectable[], now = new Date(), off: Connectable[] = []): { connected: Connectable[]; kept: Connectable[]; tracked: string[]; files: string[]; excluded: boolean } {
  const project = path.dirname(path.resolve(dataDir));
  const stopped = off.filter(harness => !harnesses.includes(harness));
  for (const harness of stopped) {
    if (hookState(dataDir, harness, 'project') !== 'none' && !trackedByGit(project, settingsFile(dataDir, harness, 'project'))) connectors[harness].disconnect(dataDir);
  }
  const tracked = harnesses.map(harness => settingsFile(dataDir, harness, 'project')).filter(file => trackedByGit(project, file));
  const connected = harnesses.filter(harness => !tracked.includes(settingsFile(dataDir, harness, 'project')));
  const files = connected.map(harness => connectors[harness].connect(dataDir));
  for (const folder of new Set(connected.map(harness => settingsFiles.project[harness].skills))) {
    placeSkill(path.join(project, folder), dataDir);
    const skill = path.join(project, folder, 'skills', 'wisdom-ledger');
    if (fs.existsSync(skill)) files.push(skill);
  }
  const before = readConnected(dataDir);
  for (const harness of stopped) delete before[harness];
  // A harness not found this time (off PATH, say) that an earlier connect set up keeps its files,
  // untouched, and they stay excluded: the block must cover everything Wisdom put here.
  const kept = (Object.keys(connectors) as Connectable[]).filter(harness => !harnesses.includes(harness) && !stopped.includes(harness)
    && (before[harness] || hookState(dataDir, harness, 'project') !== 'none')
    && !trackedByGit(project, settingsFile(dataDir, harness, 'project')));
  // A skill folder no recorded harness uses any more goes with them.
  const used = new Set([...connected, ...kept].map(harness => settingsFiles.project[harness].skills));
  for (const folder of new Set(stopped.map(harness => settingsFiles.project[harness].skills))) if (!used.has(folder)) removeSkill(path.join(project, folder));
  const keptFiles = kept.flatMap(harness => [settingsFile(dataDir, harness, 'project'), path.join(project, settingsFiles.project[harness].skills, 'skills', 'wisdom-ledger')])
    .filter(file => fs.existsSync(file) && !files.includes(file));
  const after: Connected = { ...before };
  for (const harness of connected) after[harness] = { since: before[harness]?.since ?? now.toISOString(), home: userHome(harness) };
  writeJson(connectedFile(dataDir), after);
  const patterns = [...new Set([...files, ...keptFiles].map(file => '/' + path.relative(project, file).replaceAll('\\', '/') + (fs.statSync(file).isDirectory() ? '/' : '')))];
  const excluded = setExcluded(project, patterns);
  return { connected, kept, tracked, files, excluded };
}

/** Take Wisdom out of the project's settings and skill folders, exactly what connect added.
 * Recordings are kept.
 */
export function disconnect(dataDir: string): Connectable[] {
  const project = path.dirname(path.resolve(dataDir));
  const was = Object.keys(readConnected(dataDir)) as Connectable[];
  for (const harness of Object.keys(connectors) as Connectable[]) {
    // A file that does not name Wisdom is not touched, not even rewritten.
    if (hookState(dataDir, harness, 'project') !== 'none' && !trackedByGit(project, settingsFile(dataDir, harness, 'project'))) connectors[harness].disconnect(dataDir);
  }
  for (const folder of new Set(Object.values(settingsFiles.project).map(files => files.skills))) removeSkill(path.join(project, folder));
  fs.rmSync(connectedFile(dataDir), { force: true });
  setExcluded(project, []);
  return was;
}

/** Whether git tracks a file. Without git, or outside a repository, nothing is tracked. */
export function trackedByGit(project: string, file: string): boolean {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', path.relative(project, file).replaceAll('\\', '/')], { cwd: project, windowsHide: true, stdio: 'ignore' });
    return true;
  } catch { return false; }
}

/** Replace Wisdom's block in the repository's own `info/exclude` (git's per-clone ignore file,
 * never committed) with these patterns, or remove it. Without a repository there is nothing to do.
 */
function setExcluded(project: string, patterns: string[], begin = BEGIN, end = END): boolean {
  let file: string;
  try {
    file = path.resolve(project, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: project, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { return false; }
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const kept = text.replace(new RegExp(`${escape(begin)}[\\s\\S]*?${escape(end)}\\r?\\n?`), '');
  const block = patterns.length ? `${kept && !kept.endsWith('\n') ? '\n' : ''}${begin}\n${patterns.join('\n')}\n${end}\n` : '';
  if (kept + block === text) return true;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kept + block);
  return true;
}

/** Keep `.wisdom/` out of git without changing a file the project shares: in a repository it goes
 * in `info/exclude`, in its own block, because `wisdom disconnect` must not expose it. The
 * pattern has no leading slash, so it covers every Wisdom project in the repository, subfolders
 * included. Outside a repository it goes in `.gitignore`, where a later `git init` will honour it.
 */
export function ignoreDataFolder(project: string): void {
  if (setExcluded(project, ['.wisdom/'], DATA_BEGIN, DATA_END)) return;
  const ignore = path.join(project, '.gitignore');
  const lines = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8').split(/\r?\n/) : [];
  const ignored = lines.some(line => ['.wisdom', '.wisdom/', '/.wisdom', '/.wisdom/'].includes(line.trim()));
  if (!ignored) fs.appendFileSync(ignore, (lines.length && lines.at(-1) !== '' ? '\n' : '') + '.wisdom/\n');
}

/** Keep wisdom.yaml, one person's settings, out of git in its own block, which `wisdom disconnect`
 * leaves in place. Committed anyway (`git add -f`), it is read like any other copy. False outside
 * a repository, where there is nothing to keep it out of. */
export function ignoreSettingsFile(project: string): boolean {
  return setExcluded(project, [SETTINGS_FILE], SETTINGS_BEGIN, SETTINGS_END);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
