import path from 'node:path';
import { ledger } from '../read/discovery.js';
import { items, PLAIN_MARK, plainItems, plainSummary, type Item } from './plain.js';
import type { CommitRecord } from './commits.js';
import type { SessionStore } from '../storage/store.js';
import { setSetting, settingsOrDefaults } from '../core/settings.js';
import { ignoreSettingsFile } from '../setup/connect.js';

/** Commit guides: a short account of a commit for the people who review it, written after the
 * commit by a cheap model, or by Wisdom without one (see writer.ts, plain.ts), and checked
 * here. A guide is derived, never evidence. The check proves it covers every item and that
 * every citation names a real step; it cannot prove the explanation is right, and the reader
 * is told so.
 */

export const citation = /\[((?:t|a)\d+(?:\/c\d+)?|outside) ([A-Za-z0-9._-]{8,})\]/g;
export { items, problemSummary, type Item } from './plain.js';

/** Each item's paragraph: the lines under its `- key` line, up to the next item or heading. */
function paragraphs(text: string, keys: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const key = keys.find(k => lines[i] === `- ${k}` || lines[i].startsWith(`- ${k} · `));
    if (!key) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !/^(- |#)/.test(lines[j]); j++) body.push(lines[j]);
    result.set(key, body.join('\n').trim());
  }
  return result;
}

/** What is wrong with a guide: a missing summary or item, a recorded item with no citation,
 * a citation that names no real step, a citation of a session the commit does not carry (its
 * reviewers may not have it), or of a turn outside that session's window. Empty when it passes. */
export function checkGuide(text: string, record: CommitRecord, stores: (id: string) => SessionStore | undefined, allIds: () => string[]): string[] {
  const problems: string[] = [];
  const summary = /## Summary\r?\n([\s\S]*?)(?=\r?\n## |$)/.exec(text)?.[1].trim();
  if (!summary) problems.push('There is no summary under "## Summary".');
  const list = items(record);
  const answers = paragraphs(text, list.map(item => item.key));
  for (const item of list) {
    const answer = answers.get(item.key);
    if (answer === undefined) { problems.push(`The item "- ${item.key}" is missing.`); continue; }
    if (!answer) { problems.push(`${item.key}: nothing is written for it.`); continue; }
    if (item.recorded && !/^skip:/i.test(answer) && !answer.match(citation)) problems.push(`${item.key}: made by a recorded step, but cites none.`);
  }
  for (const [whole, position, prefix] of text.matchAll(citation)) {
    const ids = allIds().filter(candidate => candidate === prefix || candidate.startsWith(prefix));
    if (ids.length !== 1) { problems.push(`${whole}: ${ids.length ? 'more than one session starts with' : 'no session starts with'} ${prefix}.`); continue; }
    const store = stores(ids[0]);
    try { if (!store) throw new Error('session not available'); ledger(store, { capture: ids[0], open: position }); }
    catch (error) { problems.push(`${whole}: ${error instanceof Error ? error.message : error}`); continue; }
    const session = record.sessions.find(s => s.id === ids[0]);
    if (!session) { problems.push(`${whole}: session ${prefix} did not make any of this commit, so it is not sent with it and reviewers may not have it.`); continue; }
    const turn = Number(/^t(\d+)/.exec(position)?.[1]);
    if (turn && session.turns && (turn < session.turns[0] || turn > session.turns[1])) {
      problems.push(`${whole}: outside this commit's window for that session (t${session.turns[0]}–t${session.turns[1]}).`);
    }
  }
  return problems;
}

/** Whether a model's paragraph answers its item as the check asks: something written, and a
 * citation when a recorded step made it, unless it skips the item on purpose. */
const answers = (item: Item, answer: string | undefined) =>
  !!answer && (!item.recorded || /^skip:/i.test(answer) || !!answer.match(citation));

/** A model's guide with every item it left out, left empty or left without a citation filled
 * from the plain guide, each marked PLAIN_MARK. The model's own items, summary and closing
 * sections stay as written; a summary it left out is the plain one. A big commit's writer runs
 * out of room before the end of the list, and its guide then covers every piece instead of
 * failing for the ones it never reached. `filled` 0: the text is returned as it was. */
export function fillFromPlain(text: string, record: CommitRecord, stores: (id: string) => SessionStore | undefined): { text: string; filled: number; items: number } {
  const list = items(record);
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  const written = paragraphs(text, list.map(item => item.key));
  const missing = list.filter(item => !answers(item, written.get(item.key)));
  if (!missing.length) return { text, filled: 0, items: list.length };
  const itemsAt = lines.findIndex(line => /^## Items\s*$/.test(line));
  const restAt = lines.findIndex((line, k) => /^## /.test(line) && (itemsAt >= 0 ? k > itemsAt : !/^## Summary\s*$/.test(line)));
  let head = itemsAt >= 0 ? lines.slice(0, itemsAt) : restAt >= 0 ? lines.slice(0, restAt) : lines;
  if (!/## Summary\r?\n\s*\S/.test(head.join('\n'))) head = ['## Summary', plainSummary(record), ''];
  // The model's own lines for an item: its `- key` line and the paragraph under it, as written.
  const own = (key: string) => {
    const start = lines.findIndex((line, k) => (itemsAt < 0 || k > itemsAt) && (line === `- ${key}` || line.startsWith(`- ${key} · `)));
    let end = start + 1;
    while (end < lines.length && !/^(- |#)/.test(lines[end])) end++;
    return lines.slice(start, end);
  };
  const plain = plainItems(record, stores);
  const body: string[] = [];
  for (const item of list) {
    if (!missing.includes(item)) { body.push(...own(item.key)); continue; }
    const [first, ...paragraph] = plain.get(item.key)!;
    body.push(first, ...paragraph.map((line, k) => k ? line : `  ${PLAIN_MARK} ${line.trim()}`));
  }
  const rest = restAt >= 0 ? lines.slice(restAt) : [];
  while (head.length && !head[head.length - 1].trim()) head = head.slice(0, -1);
  return { text: [...head, '', '## Items', ...body, ...(rest.length ? ['', ...rest] : [])].join('\n') + '\n',
    filled: missing.length, items: list.length };
}

// ---------- the person's own switch ----------

/** Whether a model writes this person's guides after each commit (`guides.on` in wisdom.yaml): only
 * once they turned it on with `wisdom guide on` (policy 6.4). Off, team mode keeps a plain guide
 * from the record (plain.ts), so a push never waits for a model. In local mode, turning it on also
 * installs the one post-commit hook that starts the writer. */
export function guidesOn(dataDir: string): boolean {
  return settingsOrDefaults(path.dirname(path.resolve(dataDir))).guides?.on ?? false;
}

/** The switch goes in wisdom.yaml (`guides.on`), keeping the rest of the file. */
export function setGuides(dataDir: string, on: boolean): void {
  const project = path.dirname(path.resolve(dataDir));
  // In a project set up before wisdom.yaml existed, this may be the file's first write: git ignores it first.
  ignoreSettingsFile(project);
  setSetting(project, ['guides', 'on'], on);
}
