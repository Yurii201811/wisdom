import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { harnessOn, type Settings } from '../core/settings.js';
import { disconnectedFile } from '../core/paths.js';
import { POLICY_FILE, readPolicy, writePolicy } from '../team/gitrefs.js';
import { setSync, syncOn, workflowFile, writeWorkflow } from '../team/relink.js';
import type { Connectable } from './connect.js';

/** `wisdom connect`'s few questions (about team mode), asked like create-next-app: each has one answer marked
 * recommended, which Enter takes. With no person to ask (a script, CI, an agent's shell) nothing
 * is asked: what stays inside .wisdom/ takes its recommended answer, and what would change the
 * repository or git's config is left as it is, with the command that does it printed (policy 5.31). */

export interface Option { label: string; hint?: string }

export interface Asker {
  /** Undefined: there is no one to ask. */
  yes(question: string, recommended: boolean): Promise<boolean | undefined>;
  choose(question: string, options: Option[], recommended: number): Promise<number | undefined>;
}

export interface SetupIO { say: (line: string) => void; ask: Asker }

/** No one to ask. */
export const unattended: Asker = { yes: async () => undefined, choose: async () => undefined };

/** A person at a terminal: not an agent's shell (some have a terminal), not CI, not a pipe. */
export function atTerminal(): boolean {
  const agent = process.env.WISDOM_SESSION || process.env.CLAUDECODE || process.env.CODEX_THREAD_ID || process.env.CI;
  return !agent && !!process.stdin.isTTY && !!process.stdout.isTTY;
}

export function terminalAsker(): Asker {
  if (!process.stdin.isTTY) return unattended;
  const line = async (question: string) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await prompt.question(question)).trim(); } finally { prompt.close(); }
  };
  return {
    async yes(question, recommended) {
      const answer = await line(`? ${question} (${recommended ? 'Y/n' : 'y/N'}, recommended: ${recommended ? 'yes' : 'no'}) `);
      return answer ? /^y(es)?$/i.test(answer) : recommended;
    },
    async choose(question, options, recommended) {
      process.stdout.write(`? ${question}\n${options.map((option, k) => `  ${k + 1}. ${option.label}${option.hint ? `: ${option.hint}` : ''}${k === recommended ? ' (recommended)' : ''}`).join('\n')}\n`);
      for (;;) {
        const answer = await line(`  Pick 1-${options.length}, or Enter for ${recommended + 1}: `);
        if (!answer) return recommended;
        const picked = Number(answer);
        if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) return picked - 1;
      }
    },
  };
}

/** Which agents to record: every one installed here, unless wisdom.yaml turns it off by hand
 * (`harnesses`). Not a question (policy 5.31): an agent you have installed is recorded. */
export function agentsToRecord(installed: Connectable[], settings: Settings): { on: Connectable[]; off: Connectable[] } {
  return { on: installed.filter(harness => harnessOn(settings, harness)), off: installed.filter(harness => !harnessOn(settings, harness)) };
}

/** Whether the repository has a remote to share through. */
export function hasRemote(project: string): boolean {
  try { return execFileSync('git', ['remote'], { cwd: project, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== ''; }
  catch { return false; }
}

const joinedNotice = '! This repo is in team mode: the sessions behind your commits are pushed with them, and anyone who can read the repo can read them.';
const startedNotice = '! Team mode: the sessions behind every commit are pushed with it, and anyone who can read the repo can read them.';

/** Team mode: joined (the team file is here), started now (the person maintains the repo and said
 * yes), or local. In team mode sharing is not a question, only a notice (policy 5.30). */
export async function chooseTeam(project: string, io: SetupIO, deploy: () => Promise<void>): Promise<'joined' | 'started' | 'local'> {
  let present: boolean;
  try { present = !!readPolicy(project); }
  catch (error) { io.say(`${POLICY_FILE} cannot be read: ${error instanceof Error ? error.message : error}. Until it is fixed, this project stays in local mode.`); return 'local'; }
  if (present) { io.say(joinedNotice); return 'joined'; }
  if (!hasRemote(project)) return 'local';
  const answer = await io.ask.choose('Share sessions with a team through this repo?', [
    { label: 'No, just me', hint: 'nothing leaves this machine' },
    { label: 'Yes, I maintain this repo', hint: `writes ${POLICY_FILE}, which turns team mode on for everyone once committed` },
  ], 0);
  if (answer !== 1) return 'local';
  await startTeam(project, io, deploy);
  return 'started';
}

/** Write the team file, then offer the team's Commits dashboard (it writes the one CI file that
 * also relinks), else the CI job that relinks alone.  */
export async function startTeam(project: string, io: SetupIO, deploy: () => Promise<void>): Promise<void> {
  const { file, policy, created } = writePolicy(project);
  io.say(created ? `Wrote ${file} (repo ID ${policy.repoId}). Commit it to turn team mode on for everyone; remove it to go back to local mode.` : `${POLICY_FILE} is already there: ${file}`);
  io.say(startedNotice);
  const dashboard = await io.ask.yes('Set up the team\'s Commits dashboard on Vercel now? A company needs Vercel Pro. Later: wisdom commits deploy', false);
  if (dashboard) { await deploy(); return; }
  await offerWorkflow(project, io);
}

/** The CI job that links the commits GitHub squashes or rebases to their records. */
export async function offerWorkflow(project: string, io: SetupIO): Promise<void> {
  const file = workflowFile(project);
  if (fs.existsSync(file)) { io.say(`The CI check that keeps records linked after merges is already there: ${path.relative(project, file)}`); return; }
  const without = 'without it, merges made on GitHub stay unlinked until someone runs wisdom team relink (docs/team.md#ci)';
  const yes = await io.ask.yes(`Add a CI check that keeps records linked after merges? It writes ${path.relative(project, file).replaceAll('\\', '/')}`, true);
  if (yes === undefined) { io.say(`Not written (no one to ask): ${without}.`); return; }
  if (!yes) { io.say(`Not written: ${without}.`); return; }
  io.say(`Wrote ${writeWorkflow(project)}. Commit it with ${POLICY_FILE}.`);
}

/** Whether `git pull` brings the team's commit links and records (wisdom team sync). It changes
 * .git/config, so with no one to ask it is left as it is and the command is printed. */
export async function offerSync(project: string, io: SetupIO): Promise<void> {
  let state: { remote: string; on: boolean };
  try { if (!readPolicy(project)) return; state = syncOn(project); } catch { return; }
  if (state.on) return;
  const later = 'To have git pull bring them later: wisdom team sync on';
  const yes = await io.ask.yes('Bring teammates\' records when you git pull? Their sessions come with wisdom team fetch', true);
  if (yes === undefined) { io.say(`git pull does not bring teammates' records (no one to ask). ${later}`); return; }
  if (!yes) { io.say(`Not changed. ${later}`); return; }
  try { setSync(project, true); io.say(`git pull now brings teammates' records too (two lines in remote.${state.remote}.fetch). Undo: wisdom team sync off`); }
  catch (error) { io.say(`Not changed: ${error instanceof Error ? error.message : error}`); }
}

/** `wisdom disconnect` leaves this, so no command puts Wisdom's git hooks back; connect removes it. */
export function markDisconnected(dataDir: string, disconnected: boolean): void {
  if (disconnected) fs.writeFileSync(disconnectedFile(dataDir), JSON.stringify({ at: new Date().toISOString() }) + '\n');
  else fs.rmSync(disconnectedFile(dataDir), { force: true });
}
