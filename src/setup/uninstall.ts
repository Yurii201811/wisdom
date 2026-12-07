import fs from 'node:fs';
import path from 'node:path';
import { marker } from '../core/paths.js';
import { SETTINGS_FILE } from '../core/settings.js';
import { forgetProject, listedProjects } from '../core/projects.js';
import { call, connectionAt } from '../service/client.js';
import { disconnect, type Connectable } from './connect.js';
import { markDisconnected, type SetupIO } from './setup.js';
import { removeHooks } from '../team/githooks.js';
import { readPolicy } from '../team/gitrefs.js';
import { setSync } from '../team/relink.js';

const names: Record<Connectable, string> = { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi' };

/** Stop a project's background service (Usage and Commits stop with it), waiting up to five
 * seconds for it to let go of its files. */
export async function stopService(dataDir: string): Promise<'stopped' | 'not running' | 'stopping'> {
  const file = path.join(dataDir, 'daemon.json');
  if (!fs.existsSync(file)) return 'not running';
  try { await call(connectionAt(dataDir), '/stop', {}); }
  catch (error) {
    if (error instanceof Error && error.message.includes('not answering')) return 'not running';
    throw error;
  }
  for (let attempt = 0; attempt < 50 && fs.existsSync(file); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  return fs.existsSync(file) ? 'stopping' : 'stopped';
}

/** `wisdom disconnect`: Wisdom out of the project's agent settings and skill folders, and in a
 * git repository out of its hooks and the remote's fetch list. Recordings are kept. Lines to show. */
export function disconnectProject(dataDir: string): string[] {
  const project = path.dirname(path.resolve(dataDir));
  const was = disconnect(dataDir);
  markDisconnected(dataDir, true);
  const lines = [`Wisdom is disconnected from ${project}: its hooks and reading skill are out of the project's settings${was.length ? ` (${was.map(harness => names[harness]).join(', ')})` : ''}. Your recordings are kept.`];
  try {
    const removed = removeHooks(project);
    if (removed.length) lines.push(`Wisdom's git hooks are removed (${removed.join(', ')}): your pushes send no sessions from here. wisdom connect sets them up again.`);
    if (readPolicy(project) && setSync(project, false).changed) lines.push('Wisdom\'s two lines in the remote\'s fetch list (.git/config) are removed too.');
  } catch { /* no git here: there were no git hooks */ }
  return lines;
}

/** Delete a project's recordings: its data folder and the person's wisdom.yaml. Its service must
 * be stopped first. The lines in `.git/info/exclude` stay: they hide files that are gone, and one
 * of them may also hide another Wisdom project in the same repository. Agents' own session files
 * (in ~/.claude and the like) are theirs and stay. */
export function deleteRecordings(project: string): string | undefined {
  try {
    // Retried: on Windows a process that just ended can hold a file for a moment.
    fs.rmSync(path.join(project, '.wisdom'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(path.join(project, SETTINGS_FILE), { force: true });
  } catch (error) { return error instanceof Error ? error.message : String(error); }
  forgetProject(project);
  return undefined;
}

const QUESTION = 'Also delete the recordings? Each project\'s .wisdom/ folder and wisdom.yaml go for good, '
  + 'and with them any session you have not pushed to a team. Your agents\' own session files stay.';

/** `wisdom uninstall`: every project on this machine's list (and `here`, the one it runs in) is
 * stopped and disconnected; then one question, whether to delete their recordings too (keep is
 * recommended; with no one to ask, they are kept). It never removes Wisdom itself: npm does. */
export async function uninstall(io: SetupIO, here?: string): Promise<number> {
  const all = [...listedProjects(), ...(here ? [here] : [])].map(project => path.resolve(project));
  const projects = all.filter((project, k) => all.findIndex(other => process.platform === 'win32' ? other.toLowerCase() === project.toLowerCase() : other === project) === k);
  const present = projects.filter(project => fs.existsSync(path.join(project, '.wisdom', marker)));
  for (const project of projects.filter(project => !present.includes(project))) {
    io.say(`${project}: no Wisdom data folder there any more (moved or deleted), skipped.`);
    forgetProject(project);
  }
  if (!present.length) {
    io.say('No project on this machine has Wisdom set up.');
    io.say('Last step: npm uninstall -g @wisdomlayer/wisdom');
    return 0;
  }
  let failed = 0;
  for (const project of present) {
    const dataDir = path.join(project, '.wisdom');
    let state: string;
    try { state = await stopService(dataDir); } catch (error) { state = `not stopped (${error instanceof Error ? error.message : error})`; failed++; }
    io.say(`${project}: service ${state}.`);
    try { for (const line of disconnectProject(dataDir)) io.say(`  ${line}`); }
    catch (error) { io.say(`  Not disconnected: ${error instanceof Error ? error.message : error}`); failed++; }
  }
  const remove = await io.ask.yes(QUESTION, false);
  if (remove) {
    for (const project of present) {
      const error = deleteRecordings(project);
      io.say(error ? `${project}: recordings not deleted (${error}). Stop what uses them, then run wisdom uninstall again.` : `${project}: recordings deleted.`);
      if (error) failed++;
    }
  } else {
    io.say(`Recordings kept${remove === undefined ? ' (no one to ask: run wisdom uninstall at a terminal to delete them)' : ''}: ${present.length === 1 ? 'the project stays' : 'the projects stay'} on the list, so wisdom uninstall can still delete them.`);
  }
  io.say(failed ? 'Not everything was undone: see above, then run wisdom uninstall again.' : 'Last step: npm uninstall -g @wisdomlayer/wisdom');
  return failed ? 1 : 0;
}
