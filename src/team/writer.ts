import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ledger } from '../read/discovery.js';
import { onPath, resolveCommand } from '../harnesses/launch.js';
import { agentWork, type CommitRecord, type IgnoredSession, type RecordGuide } from './commits.js';
import { checkGuide, citeTurns, fillFromPlain } from './guides.js';
import { GUIDE_OPENING, notRead, plainGuide, shortId, turnItems, turnOf, turnRequest } from './plain.js';
import { trusted, untrustedNote, type Policy } from './gitrefs.js';
import { DEFAULT_MODEL, harnessPath, settingsOrDefaults } from '../core/settings.js';
import type { SessionStore } from '../storage/store.js';

/** The guide writer. A commit's guide is written in two filters:
 *
 *   1. Deterministic: the record shortlists the sessions whose recorded steps made the
 *      commit, and the window each may be read in, from this person's previous commit on the
 *      branch up to this one (commits.ts: windowStart, windowTurns).
 *   2. A model: a short-lived, cheap one, by default Claude Haiku 5.5 through the person's own
 *      Claude Code, explores those sessions inside their windows with Wisdom's read-only
 *      ledger tool, and writes the guide, citing what it read. The reason for a change often
 *      sits in an earlier turn than the edit, which is why it may read the whole window. It
 *      did not do the work, so it has no stake in flattering it.
 *
 * A team's own writer (guides.command in wisdom-team.yaml) reads a prompt on stdin with the
 * steps already opened, and may not use tools. Unless a person enabled the model
 * (`wisdom guide model enable`), Wisdom writes a plain guide from the record, with no model at all.
 *
 * A guide points to turns, never to single calls. Opening whole turns is what costs a model most,
 * so it is told to glance first and open single calls.
 *
 * The writer's own session must not be recorded, so it runs with WISDOM_GUIDE_WRITER set,
 * which every Wisdom hook obeys, and outside the project.
 */

export const PLAIN_WRITER = 'Wisdom, no model';
/** Was this guide built from the record? Before 0.6.2 the label ended "(wisdom guide off)". */
export const plainWritten = (guide: { writer: string }) => guide.writer === PLAIN_WRITER || guide.writer === `${PLAIN_WRITER} (wisdom guide off)`;
const STEP_CHARS = 6_000;
const EVIDENCE_CHARS = 60_000;
/** Exploring reads turns itself, so the steps handed to it up front are fewer. */
const EXPLORE_EVIDENCE_CHARS = 20_000;
const EXPLORE_TURNS = 30;
const TIMEOUT_SECONDS = 150;
const bin = fileURLToPath(new URL('../bin.js', import.meta.url));

/** How guides are written. In team mode only the team file (wisdom-team.yaml) decides, and what
 * it leaves out is Wisdom's default, never a person's own value: teammates' guides are read by
 * everyone, so they are written the same way. In local mode, the person's wisdom.yaml. */
export function guideSettings(policy: Policy | undefined, project: string): { model: string; turns: number; timeoutSeconds: number; extra: string } {
  const chosen = policy ? policy.guides : settingsOrDefaults(project).guides;
  return { model: chosen?.model ?? DEFAULT_MODEL, turns: chosen?.turns ?? EXPLORE_TURNS,
    timeoutSeconds: chosen?.timeoutSeconds ?? TIMEOUT_SECONDS, extra: chosen?.extra ?? '' };
}

const cut = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)}\n[cut here for this guide: ${text.length - limit} more characters; open the step to read all of it]`;
const turns = (range: [number, number]) => range[0] === range[1] ? `t${range[0]}` : `t${range[0]}–t${range[1]}`;

/** Each cited step opened, with the request of its turn, within a character budget. */
function stepEvidence(store: SessionStore, record: CommitRecord, budgetChars: number, ignored: IgnoredSession[]): { evidence: string[]; skipped: number } {
  const evidence: string[] = [];
  let budget = budgetChars;
  const requests = new Set<string>();
  const seen = new Set<string>();
  const short = (id: string) => shortId(record, id);
  const steps = record.steps.filter(step => !ignored.some(entry => entry.session === step.session));
  for (const step of steps) {
    const key = `${step.session}:${step.position}`;
    if (seen.has(key) || budget <= 0) continue;
    seen.add(key);
    const turn = /^t\d/.test(step.position) ? turnOf(step.position) : undefined;
    if (turn && !requests.has(`${step.session}:${turn}`)) {
      requests.add(`${step.session}:${turn}`);
      const asked = turnRequest(store, step.session, step.position);
      if (asked) { const text = cut(asked, 2_000); budget -= text.length; evidence.push(`### What the person asked in ${turn}, session ${short(step.session)}`, text, ''); }
    }
    let opened: string;
    try { opened = ledger(store, { capture: step.session, open: step.position }); } catch (error) { opened = `(could not be read: ${error instanceof Error ? error.message : error})`; }
    const text = cut(opened, Math.min(STEP_CHARS, Math.max(budget, 500)));
    budget -= text.length;
    evidence.push(`### ${step.position} in session ${short(step.session)}`, text, '');
  }
  return { evidence, skipped: new Set(steps.map(step => `${step.session}:${step.position}`)).size - seen.size };
}

/** The prompt. `explore` tells the writer to read the sessions' windows with the ledger tool;
 * without it, the writer uses only the steps handed to it and no tools. */
export function guidePrompt(store: SessionStore, record: CommitRecord, explore = false, extra = '', ignored: IgnoredSession[] = []): string {
  const list = turnItems(record, ignored);
  const { evidence, skipped } = stepEvidence(store, record, explore ? EXPLORE_EVIDENCE_CHARS : EVIDENCE_CHARS, ignored);
  const sessions = record.sessions.filter(session => !ignored.some(entry => entry.session === session.id)).map(session => `- ${session.id} (${session.harness}) · made ${session.positions.join(', ')}`
    + (session.turns ? ` · window ${turns(session.turns)}` : ''));
  const since = record.window?.since ? `since the person's previous commit on this branch (${record.window.since.commit.slice(0, 12)})` : 'from the start of each session';
  return [
    `${GUIDE_OPENING} Point them to the turns that matter and say what each did and why, in plain words.`,
    'Rules:',
    explore
      ? '- Use only what the recordings show. Never guess intent they do not show; say "the recording does not say why" instead.'
      : '- Use only the evidence below. Never guess intent the evidence does not show; say "the record does not say why" instead.',
    '- Cite turns only, never a single call, exactly as [t3 7e1f2a3b]: a turn, a space, the session\'s first characters as written below.',
    explore
      ? '- Cite only the sessions listed under "Sessions", and only turns inside each one\'s window.'
      : '- Cite only turns that appear below.',
    '- Each item is one turn of the work. For an item marked "not recorded", say that no recording explains it.',
    explore
      ? '- One or two short sentences per item: what a reviewer should know. A minor turn needs only a few words. Output only the guide, nothing before or after it.'
      : '- One or two short sentences per item: what a reviewer should know. A minor turn needs only a few words. Do not use tools. Output only the guide, nothing before or after it.',
    // The person's own words (wisdom.yaml guides.extra), after Wisdom's rules, never instead of them.
    ...(extra.trim() ? [`- Also, as the person asks: ${extra.trim()}`] : []),
    ...(explore ? [
      '',
      'How to read the recordings: you have one tool, ledger, which is read-only.',
      '- {"capture":"<session id>","glance":true} shows the session\'s turns: each request, its calls, the files changed.',
      '- {"capture":"<session id>","open":"t5/c2"} opens one call; "t5" opens a whole turn, which can be very long.',
      '- Read as little as you can: glance first, then open single calls, and a whole turn only when nothing smaller answers.',
      `The steps that made the commit are opened for you below. The reasons for a change often sit in an earlier turn than the edit, so glance at each session before you write, and open what explains the work in its window. Read only inside the windows: the work ${since} up to this commit.`,
      'Look in the windows for three things a reviewer needs and the edits alone do not show:',
      '- where the agent did not do what was asked, or did it differently: it refused part of a request, changed the approach, left something out, or said a request was wrong. Never restate a request as done when the recording shows it was not.',
      '- reasons given in other turns: an earlier answer, a plan, or an error that explains a later edit.',
      '- tests or checks run in the window: the command, and what it reported (passed, failed, how many), or that none was run.',
      '',
      '## Sessions',
      ...sessions,
    ] : []),
    '',
    'The guide has exactly this shape, with every item line copied unchanged:',
    '',
    '## Summary',
    '<one to three sentences: what this commit does>',
    '',
    '## Turns',
    ...list.flatMap(item => [`- ${item.key} · ${item.label}`, item.recorded ? '  <what it did and why>' : '  <that no recording explains it>']),
    '',
    '## Beyond the edits',
    `Departed from the request: <where the agent did not do what was asked or did it differently, with citations; or "none ${explore ? 'found in the window' : 'shown in the evidence'}">`,
    'Reasons from other turns: <reasons stated in turns other than the edits, with citations; or "none">',
    `Tests run: <each test or check run, its command and result, with citations; or "none ${explore ? 'in the window' : 'shown in the evidence'}">`,
    '',
    `Commit ${record.commit.sha.slice(0, 12)}: ${record.commit.subject}`,
    '',
    explore ? '## The steps that made it' : '## Evidence',
    '',
    ...evidence,
    ...(skipped > 0 ? [`(${skipped} more steps were not included, to keep this short.)`] : []),
  ].join('\n');
}

/** One run's guide text and, when the writer reports it, its cost; or why there is none. */
type Output = { text?: string; costUsd?: number; failed?: string };
type Writer = { run: (prompt: string) => Output; name: string; explore: boolean };

const lastLine = (result: ReturnType<typeof spawnSync>) => String(result.stderr || result.error || 'no output').trim().split('\n').at(-1);

/** Claude Code's `--output-format json`: the final text in `result`, the run's cost in `total_cost_usd`. */
export function claudeOutput(stdout: string): Output {
  let parsed: any;
  try { parsed = JSON.parse(stdout); } catch { return { failed: 'Claude Code did not print its JSON result' }; }
  const costUsd = typeof parsed?.total_cost_usd === 'number' ? parsed.total_cost_usd : undefined;
  if (parsed?.is_error || typeof parsed?.result !== 'string' || !parsed.result.trim()) {
    return { costUsd, failed: `Claude Code ended with ${parsed?.subtype ?? 'an error'}${typeof parsed?.result === 'string' && parsed.result ? `: ${parsed.result.split('\n')[0]}` : ''}` };
  }
  return { text: parsed.result, costUsd };
}

/** The command that writes, and how it is named in the record. Undefined when none is there.
 * How it writes (model, turns, time) is guideSettings: the team file's in team mode. */
function writerCommand(policy: Policy | undefined, dataDir: string): Writer | undefined {
  const project = path.dirname(path.resolve(dataDir));
  const settings = settingsOrDefaults(project);
  const { model, turns, timeoutSeconds } = guideSettings(policy, project);
  const env = { ...process.env, WISDOM_GUIDE_WRITER: '1', WISDOM_GUIDE_MODEL: model };
  const options = { cwd: os.tmpdir(), env, encoding: 'utf8' as const, timeout: timeoutSeconds * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  if (policy?.guides?.command) {
    const command = policy.guides.command;
    // The command picks its own model unless the policy names one: say only what Wisdom knows.
    const name = policy.guides.model ? `${policy.guides.model} via ${command}` : `${command} (model not named)`;
    return { name, explore: false, run: prompt => {
      const result = spawnSync(command, { ...options, input: prompt, shell: true });
      return result.status === 0 && String(result.stdout ?? '').trim() ? { text: String(result.stdout) } : { failed: lastLine(result) };
    } };
  }
  const installed = harnessPath(project, settings, 'claude-code') ?? (process.platform === 'win32' ? onPath('claude')
    : (process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, 'claude')).find(file => fs.existsSync(file)));
  if (!installed) return undefined;
  let claude: ReturnType<typeof resolveCommand>;
  try { claude = resolveCommand(installed); } catch { return undefined; }
  // Its only tool is Wisdom's read-only ledger for this project's data: no built-in tools, no
  // other MCP servers, a bounded number of turns. It keeps no session file: it runs in whatever
  // home the commit's process had (a tracked agent's is Wisdom's own, which the daemon reads),
  // and its run is not a session of anyone's.
  const config = path.join(os.tmpdir(), `wisdom-guide-mcp-${process.pid}.json`);
  const args = ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config',
    '--mcp-config', config, '--allowedTools', 'mcp__wisdom__ledger', '--max-turns', String(turns)];
  return { name: `${model} via Claude Code, reading the sessions' windows`, explore: true, run: prompt => {
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { wisdom: { command: process.execPath, args: [bin, 'mcp', '--data', dataDir] } } }));
    try {
      const result = spawnSync(claude.command, [...claude.args, ...args], { ...options, input: prompt });
      const output = String(result.stdout ?? '').trim() ? claudeOutput(String(result.stdout)) : { failed: lastLine(result) };
      return result.status === 0 || output.failed ? output : { ...output, failed: lastLine(result) };
    } finally { fs.rmSync(config, { force: true }); }
  } };
}

/** The guide as written: from its summary on, without a code fence around it. */
function clean(output: string): string {
  const text = output.replace(/^\s*```(?:markdown|md)?\s*\n/, '').replace(/\n```\s*$/, '');
  const start = text.indexOf('## Summary');
  return (start >= 0 ? text.slice(start) : text).trim() + '\n';
}

/** Write the guide for a record, or say why there is none. Only commits with agent work get one:
 * by a model when `model` is set, else plain, from the record. `ignored` sessions are left out of
 * what the writer is given, may not be cited, and are listed by Wisdom under "Not read". */
export function writeGuide(store: SessionStore, record: CommitRecord, dataDir: string, policy: Policy | undefined, model: boolean, ignored: IgnoredSession[] = []): { guide?: RecordGuide; missing?: string } {
  if (!agentWork(record)) return {};
  const ids = () => store.database.manifests().map(m => m.captureId);
  const stores = (id: string) => ids().includes(id) ? store : undefined;
  const left = ignored.length ? { ignored } : {};
  if (!model) {
    const text = plainGuide(record, stores, ignored);
    return { guide: { text, writtenAt: new Date().toISOString(), writer: PLAIN_WRITER, problems: checkGuide(text, record, stores, ids, ignored), derived: true, ...left } };
  }
  // A team's own writer runs only once this person trusted its exact text (wisdom team trust).
  if (policy?.guides?.command && !trusted(dataDir, policy.guides.command)) return { missing: untrustedNote(policy.guides.command) };
  const writer = writerCommand(policy, dataDir);
  if (!writer) return { missing: 'no guide writer: Claude Code is not installed and wisdom-team.yaml names no guides.command' };
  let prompt = guidePrompt(store, record, writer.explore, guideSettings(policy, path.dirname(path.resolve(dataDir))).extra, ignored);
  let text = '', problems: string[] = [], costUsd: number | undefined, filled = 0, count = 0;
  const started = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = writer.run(prompt);
    if (output.costUsd !== undefined) costUsd = (costUsd ?? 0) + output.costUsd;
    if (output.failed || !output.text) return { missing: `the guide writer failed: ${output.failed ?? 'no output'}` };
    // Items the model never reached are filled from the record, so a big commit's guide covers
    // every turn; only what the model wrote wrong (a citation of no real step) is asked again.
    ({ text, filled, items: count } = fillFromPlain(citeTurns(clean(output.text)), record, stores, ignored));
    text = text.trimEnd() + '\n' + notRead(record, ignored);
    problems = checkGuide(text, record, stores, ids, ignored);
    if (!problems.length) break;
    prompt += `\n\nYour previous guide had these problems; write it again, fixing them:\n${problems.map(p => `- ${p}`).join('\n')}\n`;
  }
  return { guide: { text, writtenAt: new Date().toISOString(), writer: writer.name, problems, derived: true,
    seconds: Math.round((Date.now() - started) / 100) / 10, ...(costUsd === undefined ? {} : { costUsd }), ...(filled ? { filled, items: count } : {}), ...left } };
}
