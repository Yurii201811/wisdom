# Harnesses

A harness is the coding agent Wisdom records. Each one has its own adapter, and none is central. They all record into the same ledger and read the same way.

| | Claude Code | Codex | Pi |
| --- | --- | --- | --- |
| How it reports | Hooks in the project's `.claude/settings.local.json` | Hooks in the project's `.codex/hooks.json`, once trusted | Extension in the project's `.pi/settings.json` |
| After `wisdom connect` | Start `claude` in the project's folder | Trust the project, review Wisdom's hooks in `/hooks` once; not in a git worktree | Start `pi` in the project's folder, trust the project |
| Resume | `claude --resume <id>` (or `--continue`) | `codex resume <id>` (or `--last`) | `pi --resume` / `--session` |
| How agents read | Skill in `.claude/skills/` | Skill in `.agents/skills/` | Skill in `.agents/skills/` |
| Handoff | Takes a first prompt, and a resume ID with one; hooks pass the handoff on. Asked (`wisdom ask`): `claude -p`, no editing tools, `dontAsk`, only `wisdom glance`/`open` allowed in its shell; resumed with the same ID; its shell gets `WISDOM_SESSION` from `CLAUDE_ENV_FILE` (all verified on 2.1.328) | Same. Asked: `codex exec` in the `read-only` sandbox, with its hooks trusted (verified on 0.166.0: no change made when asked to); its shell gets no `WISDOM_SESSION` | Same; the extension reads it in-process. Can't be asked (it reads only through its shell, which could change files); can ask, with `--source` |
| Clone | Found and opened without a login | Found and opened without a login | Resumed in full with a scripted model |
| Last tested version | 2.1.317 | 0.164.0 (the minimum accepted) | 1.2.0 |
| Thinking | When recorded, otherwise `redacted` | Usually encrypted, shown as `redacted` | When recorded |
| Cost | Total per session | Not reported; Usage estimates it from tokens | Per message |

`wisdom doctor` shows each harness's state in a project, and says when you're past the last tested version. A newer version may work fine, but native formats can change.

On Claude Code 2.1.317 and Codex 0.164.0, real sessions with only the skill and a shell found the skill by themselves and read recordings with `wisdom glance` and `wisdom open`. See [agents](agents.md).

Each harness runs with your own login, home, settings, plugins and MCP servers; Wisdom only adds its entries to the project's settings, kept out of git. See [how recording works](usage.md#how-recording-works). Sessions an earlier version recorded in Wisdom's separate homes (`.wisdom/harnesses/<harness>/home/`, set by `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`) stay readable, and `wisdom handoff` and `wisdom clone` still continue them there.

Wisdom finds each harness the way your shell does: `claude`, `codex` or `pi` on your PATH, whether a native installer, npm or pnpm put it there. On Windows, npm and pnpm install a command as a `.cmd` file, which Node can't start without a shell, so Wisdom starts the program that file runs: an `.exe` itself, or a script with Node. `--claude-bin`, `--codex-bin` and `--pi-entry` name another installation.

## Claude Code

`wisdom connect` writes Wisdom's ten command hooks to the project's `.claude/settings.local.json`, keeping any other hooks there. Claude Code started in the project's top folder loads them, a resumed session (`claude --resume`, `claude --continue`) and a background `/fork` included.

`--claude-bin FILE` selects another executable. Claude Code's transcript format is internal, so its hooks are the primary evidence and the transcript backs them up.

- Entering a worktree moves a session's file. The copy follows it.
- `/fork` runs as a background process, recorded as its own session, and can outlive the terminal it started from.
- A finished background command wakes the agent through the prompt hook. It's a turn, shown as `in (harness notice)`, not something a person asked.
- Internal helper agents (prompt suggestions, recaps) are recorded but folded out of Usage's tree.
- `/rewind` adds no marker, and restoring code with it has not been tried.

## Pi

`wisdom connect` adds Wisdom's extension to the project's `.pi/settings.json`. Pi started in the project's top folder loads it once you trust the project, a resumed session included. Wisdom uses your own Pi installation: the release Pi's installer made current, or else `pi` on your PATH, as npm installs it.

`--pi-entry FILE` selects another installation. Inside Pi, `/wisdom-status` reports the session.

- `/tree` moves within one session without a marker in the ledger.
- Runs with a real model through the installed package haven't been done yet. The integration test loads the skill from Pi's home and drives real file tools with a scripted provider.

## Codex

Codex sessions in a Wisdom project are recorded in the same SQLite ledger as Pi and Claude Code, read through the same glance and open. Old desktop/IDE sessions are not imported.

### Setup

`wisdom connect` writes Wisdom's ten command hooks to the project's `.codex/hooks.json`. Codex started in the project, or in a folder below it, loads them once you trust the project, a resumed session (`codex resume`) included; it ignores them inside a git worktree.

Codex runs a hook only after you trust it. Start `codex` in the project, open `/hooks`, review and trust Wisdom's ten hooks, then go on working.

`--codex-bin FILE` selects another executable. Node 24+ must be available as `node` on the child's PATH. CLI 0.164.0 is the minimum version accepted. A handoff or clone into Codex checks that all ten hooks load and are trusted before starting. Moving the Wisdom installation or the project changes the hook command, so run `wisdom connect` again and review again. `wisdom doctor` shows whether the hooks are trusted. Configuration/profile arguments are included in the check. Remote attachment and Codex workspace overrides are unsupported.

Until the hooks are trusted, nothing is lost: the daemon reads each session from its rollout file once the file is quiet, marked `not-recorded-live`.

#### Skipping the review: `--trust-all-hooks` (opt-in)

`wisdom handoff` and `wisdom clone` into Codex take `--trust-all-hooks`. It passes Codex's `--dangerously-bypass-hook-trust` for the session, and Wisdom prints a warning. The bypass covers **every** enabled hook in that run, not only Wisdom's: any `.codex/hooks.json` shipped by the repository runs without review. Use it only in repositories you trust. The check still requires all ten Wisdom hooks to be loaded and enabled.

### The hook never blocks

Verified against Codex CLI 0.147.0 by real runs; not repeated on 0.164.0. Codex runs each hook through `powershell.exe -NoProfile -Command` on Windows.

| Hook output | Codex behaviour |
| --- | --- |
| `PreToolUse` JSON `permissionDecision: "deny"` | Tool blocked |
| Exit code 2 (documented as blocking) | Logged as "Failed"; the tool still runs |
| Hook crash, or timeout (40 s) | Logged as "Failed"; the tool still runs |
| `{}` from Wisdom plus a deny from another hook | Tool blocked: a user's own deny always wins |

Wisdom's hook always prints `{}` ("no opinion"; Stop and SubagentStop require JSON). It never denies, never changes tool input and never adds model context, so your own hooks behave as they do without Wisdom. When the daemon cannot take an event, the hook keeps it in `.wisdom/spool/`, starts the daemon through `Start-Process` on Windows (a child started with `spawn` holds the hook's output pipe, so Codex waits for its 40 s timeout and then kills it), and exits 1 with a warning; the daemon records it later, marked `delivered-late`. Each event is one request (the observation and its raw `harness_event` together) with a 10-second limit, and starting the daemon takes at most 10 more, inside Codex's 40-second timeout. If Wisdom's build cannot load ([integrations/codex/hook.mjs](../integrations/codex/hook.mjs)), the event cannot be kept: the hook says so and answers `{}`.

Not covered by hooks: a hook process Codex cannot start (`node` missing from PATH), and tools that bypass hooks. A result without a recorded start appears as a `missing-tool-start` gap, and the rollout file still holds what Codex wrote.

### Evidence and lifecycle

- Storage: `.wisdom/harnesses/codex/<capture-id>/`, with byte-preserved native JSONL, `subagents/agent-<id>.jsonl`, and payloads referenced by SQLite.
- Normalized observations supply the same ledger views as other harnesses. Separate `harness_event` records (children of their observation) preserve original hook JSON objects; the ledger does not show them as turns or calls.
- Native `turnId` links keep overlapping turns separate. `recorded-turn` identifies native turn matching; temporal file attribution remains `observed-during-tool`.
- Each session is one capture, named by its own ID, however Codex was started. Resume continues it; `/new`, `/clear` and `/fork` sessions are their own captures, all recording until Codex quits (Codex ends every session it opened then) or they are idle for 10 minutes. Compaction within the same session is retained as an event. A subagent's events name its own rollout file; they do not count as a transcript switch, and a subagent's rollout is never taken for a session.
- Subagent tool calls carry `agentId`. The `spawn_agent` result supplies `childAgentId`, so the call shows `→ a1` and `open a1` returns everything the subagent did, with the same layers as a turn. Subagent transcripts are copied at stop as preserved evidence, not separately indexed conversations. Missing tool-level identity does not establish main-agent authorship.
- Shell and patch tools trigger workspace reconciliation, so their file changes are recorded even when hooks lack detail.

#### How a tool runs, and where its result comes from

Since at least 0.164.0 the model usually calls `exec`: JavaScript in a sealed V8 isolate that calls `tools.exec_command` and `tools.apply_patch`. A script running past its yield time returns a cell ID, and the model polls it with `wait`. One action appears in three places:

| Where | Name | ID | Holds |
| --- | --- | --- | --- |
| `response_item` (the model's view) | `exec`, `wait` | `call_…` | The script and its printed output |
| `event_msg` `item_completed` (what ran) | `CommandExecution`, `FileChange` | `exec-…` | Status, exit code, output, the exact diff |
| Hook `PreToolUse`, `PostToolUse` | `Bash`, `apply_patch` | `exec-…` | Input and response; hooks do not fire for `exec` or `wait` |

So hooks give live timing and file snapshots, and `item_completed` gives outcomes, joined by ID. `exec` and `wait` are shown as `script step` and not counted as tool calls; no record states which script ran which action, so Wisdom claims no link. A hook without an outcome takes it from the item if it is already in the rollout; otherwise a `tool_finished` with `resultBasis: "native-transcript"` is added when the turn ends. A failed command's exit code is what Codex reports: it runs commands through `powershell.exe -Command` on Windows, which reports 1 for most failures.

On 0.147.0, Codex sent **no `PostToolUse` for a failed command**. When a turn ends (`Stop`), or the capture closes, a still-open tool whose result is in the rollout is finished from it, with `isError` from its `Exit code: N` envelope. Finishing waits for the turn end because parallel calls can show a result before their own hook runs; a result hook that arrives later is kept as evidence and is not a gap. A tool with no result anywhere stays without a result (`no result recorded` in the ledger), and the capture ends `interrupted`.

A change Wisdom did not observe for a tool (the daemon was down, or its baseline came after) is recorded from the `FileChange` item, labelled `reported-by-harness`. Successful commands with no recorded outcome keep `isError` unknown. A session read only from its rollout shows each action and how it ended, but no diffs.

#### Work that hooks do not see

- Hosted tools such as WebSearch fire no hooks.
- The `node_repl` MCP server installed by the Codex desktop app can run shell commands and patches inside one `mcp__node_repl__js` call; hooks see only that outer call. File changes are still recorded by reconciliation. When `node_repl` appears enabled in the Codex `config.toml`, a handoff or clone into Codex prints a note; to see each command, disable it there (`mcp_servers.node_repl.enabled = false`). The check reads the config file only and is best-effort.

Missing transcripts, pending tools, interrupted captures, and hook coverage limitations remain visible. Native transcript parsing is version-sensitive. See the official [hook contract](https://learn.chatgpt.com/docs/hooks) and [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

### Validation

Automated tests cover normalization, hook processes (including the shim with no build), transcript results, subagent links, storage, attribution and the ledger. `npm run test:codex` checks the installed CLI's hook discovery and trust requirements in an isolated Codex home, without model calls.

A live session on Codex 0.164.0 recorded through the hooks-in-home setup. The "hook never blocks" table above and the session lifecycle behaviour come from runs on 0.147.0 and have not been repeated on 0.164.0. `reported-by-harness` has only run in tests.

Codex can move sessions out of rollout files (`codex migrate-rollouts`, and its home already holds a `thread_history` database). On 0.164.0 rollouts are still written, but Wisdom's session scan, outcomes and reported diffs all read them, so check this at each Codex upgrade.
