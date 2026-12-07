import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { marker } from './paths.js';

/** The one file Wisdom keeps outside a project (policy 5.36): the projects on this machine that
 * have a Wisdom data folder, so `wisdom uninstall` can find every one. Each project still stands
 * alone; nothing here is read to record or to read a session. `WISDOM_HOME` moves it (tests).
 * A file of its own, not a folder, so it can never be mistaken for a project's `.wisdom/`.
 */
export const projectsFile = () => process.env.WISDOM_HOME
  ? path.join(path.resolve(process.env.WISDOM_HOME), 'projects.json')
  : path.join(os.homedir(), '.wisdom-projects.json');

const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const hasData = (project: string) => fs.existsSync(path.join(project, '.wisdom', marker));

/** Every listed project, as written; a broken or missing file is an empty list. */
export function listedProjects(): string[] {
  try {
    const value = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
    return Array.isArray(value?.projects) ? value.projects.filter((entry: unknown) => typeof entry === 'string') : [];
  } catch { return []; }
}

/** Write the list whole, through a temporary file, so a reader never sees half of it. An empty
 * list removes the file. */
function writeProjects(projects: string[]): void {
  const file = projectsFile();
  if (!projects.length) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, projects }, null, 2) + '\n');
  fs.renameSync(temporary, file);
}

/** Add a project, and drop listed ones whose data folder is gone (deleted, or moved: a moved
 * project is added again where it is the next time a command runs in it). Never throws: the list
 * is a convenience for uninstalling, and must never stop a command. */
export function rememberProject(project: string): void {
  try {
    const at = path.resolve(project);
    const listed = listedProjects();
    const here = (entry: string) => same(path.resolve(entry), at);
    const present = listed.some(here);
    const kept = listed.filter(entry => here(entry) || hasData(entry));
    // Written only when something changes: most commands find their project listed already.
    if (present && kept.length === listed.length) return;
    writeProjects(present ? kept : [...kept, at]);
  } catch { /* an unwritable home: uninstall finds the project it runs in, still */ }
}

/** Take a project off the list (its recordings were deleted). */
export function forgetProject(project: string): void {
  try {
    const at = path.resolve(project);
    const listed = listedProjects();
    const kept = listed.filter(entry => !same(path.resolve(entry), at));
    if (kept.length !== listed.length) writeProjects(kept);
  } catch { /* nothing to undo */ }
}
