import fs from 'node:fs';
import path from 'node:path';
import { hookLoss, hookStates } from './hookfiles.js';
import { POLICY_FILE, readPolicy } from './gitrefs.js';
import { writeJson } from '../storage/ledger.js';

/** How often the question is asked; between, one line. */
const ASK_EVERY_MS = 24 * 60 * 60_000;
const askedFile = (dataDir: string) => path.join(dataDir, 'hooks-asked.json');

/** In a team-mode repository whose git hooks are missing or do not work here (the team file came
 * with a pull, an upgrade added a hook, the install moved), say so, and once a day ask to set them
 * up. Only when it last asked is kept, never the answer: the hooks are needed, so a no lasts a day
 * (policy 5.29). The caller runs it only with a person at a terminal. It never stops the command. */
export async function remindHooks(project: string, dataDir: string, io: {
  say: (line: string) => void; ask: (question: string) => Promise<boolean | undefined>; install: () => void; now?: number }): Promise<void> {
  let bad: string[];
  try {
    if (!readPolicy(project)) return;
    bad = hookStates(project, dataDir).filter(({ state }) => state === 'missing' || state === 'broken').map(({ name }) => name);
  } catch { return; } // A broken team file or no git: the doctor says so.
  if (!bad.length) return;
  const problem = `This is a team project (${POLICY_FILE}), but Wisdom's git hooks are not all working here (${bad.join(', ')}), so ${hookLoss(bad)}.`;
  const now = io.now ?? Date.now();
  let last = 0;
  try { last = Date.parse(JSON.parse(fs.readFileSync(askedFile(dataDir), 'utf8')).at) || 0; } catch { /* never asked */ }
  // A time ahead of the clock (it was set back) must not silence the question.
  if (last <= now && now - last < ASK_EVERY_MS) { io.say(`${problem} Fix: wisdom team hooks on`); return; }
  // Written first, so leaving the question with Ctrl+C counts as asked.
  try { writeJson(askedFile(dataDir), { at: new Date(now).toISOString() }); } catch { /* asked again next time */ }
  io.say(problem);
  const yes = await io.ask(`Set them up? ${bad.includes('pre-push') ? 'When you push, the agent sessions behind your commits are sent too. Anyone who can read this repository can read them.' : 'Your other Wisdom hooks stay as they are.'}`);
  if (yes) io.install();
  else io.say('Not changed. Later: wisdom team hooks on');
}
