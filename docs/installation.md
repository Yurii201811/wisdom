# Installation

## Requirements

- Node.js 24 or newer. SQLite comes with Node, so there is no database to install.
- At least one harness: Claude Code, Codex (0.164.0 or newer) or Pi. See [harnesses](harnesses.md) for the versions tested.

## Install

```sh
npm install -g @wisdomlayer/wisdom
```

Install it globally, not through `npx`. Each project's hooks store the path to the installed copy, and an `npx` copy lives in a cache folder that can disappear.

On Windows PowerShell with restricted scripts, use `npm.cmd` and `wisdom.cmd` in place of `npm` and `wisdom`.

Check it worked:

```sh
wisdom --version
```

Then follow the [quick start](../README.md#quick-start).

## Check a project

```sh
wisdom doctor
```

Run it inside a project, or pass `--cwd`. It reports the background service, Usage, each harness's hooks and version, Codex hook trust, and any events waiting to be recorded. It changes nothing and starts nothing. It exits with code 1 if it finds a problem, and prints the command that fixes each one.

| Level | Meaning |
| --- | --- |
| `ok` | Working. |
| `note` | Worth knowing, such as the service being stopped (it starts by itself) or a harness newer than the last tested version. |
| `problem` | Recording or reading is affected until you run the fix. |

## Update

```sh
wisdom daemon stop                  # in each project
npm install -g @wisdomlayer/wisdom@latest
wisdom doctor
```

## Upgrading from @oqura/wisdom

Until 0.6.2 Wisdom was published as `@oqura/wisdom`; from 0.7.0 it is `@wisdomlayer/wisdom`. Both install the command `wisdom`, so remove the old package first, then connect each project again, which points its hooks at the new copy:

```sh
wisdom daemon stop                  # in each project
npm uninstall -g @oqura/wisdom
npm install -g @wisdomlayer/wisdom
wisdom connect                      # in each project
```

Nothing is lost in between: an event a hook cannot deliver waits in `.wisdom/spool/` and is recorded when Wisdom runs again. `wisdom doctor` names any hook still pointing at the old copy. In CI, the reusable workflow installs `@oqura/wisdom` for a pinned 0.6.x and `@wisdomlayer/wisdom` otherwise.

## When hooks stop working

Hooks store the full path to the installed copy of Wisdom. They stop working, or run an old copy, when that path changes:

- You move the installation.
- You switch Node versions with a version manager such as nvm, because global packages usually live under each Node version. Install Wisdom again under the new version.

Your agent keeps working either way, because Wisdom never blocks it. Live recording stops, and those sessions are read later from the harness's own files, with less detail and no observed file changes. `wisdom doctor` reports this, and so do other `wisdom` commands when the old copy is gone. To repair it, run this in the project:

```sh
wisdom connect
```

Codex asks you to trust a changed hook again in `/hooks`.

## Move a project

Stop the service first, with `wisdom daemon stop`, then move the folder. Recording carries on, because each hook reports to the home folder it runs in. When the service next starts, recorded sessions follow the project, with a `project-moved` gap, since older records still name the old folder. With Codex, review the changed hook again in `/hooks`.

## Back up

Stop the service, then copy the whole `.wisdom/` folder, including payloads and native copies. It holds your sessions unredacted, secrets included, so treat a copy like a password. A project set up before 0.7.0 with Wisdom's separate login also has that login in it.

## Uninstall

Run this **before** removing the package:

```sh
wisdom uninstall
npm uninstall -g @wisdomlayer/wisdom
```

`wisdom uninstall` goes through every project on this machine where Wisdom has a data folder. In each one it stops the background service and disconnects, the same as `wisdom disconnect`: Wisdom's hooks and reading skill come out of the project's agent settings, and in a team repo its git hooks and the two `team sync` lines in `.git/config` come out too. Then it asks once whether to delete the recordings too. **Keep** is recommended, and is the answer when no one is at a terminal. Deleting removes each project's `.wisdom/` folder and your `wisdom.yaml`, for good, including any session you have not pushed to a team. Kept projects stay on the list, so running `wisdom uninstall` again later can still delete them.

The order matters. Wisdom's hooks name the installed copy, and npm runs no clean-up when a global package is removed. If the package goes first, every connected project still names it: Claude Code shows a hook error on each event, Codex gets no answer from its hooks, Pi cannot load the extension, and in a team repo each commit and push prints a git hook error, though git still works. To fix that by hand, delete Wisdom's entries from `.claude/settings.local.json`, `.codex/hooks.json` and `.pi/settings.json`, the `wisdom-ledger` folders under `.claude/skills` and `.agents/skills`, and the Wisdom hooks in `.git/hooks`. Or install Wisdom again and run `wisdom uninstall`. A service still running after that keeps going until you end it: its process ID is in `.wisdom/daemon.json`.

For one project only:

```sh
wisdom disconnect            # stop recording here; recordings are kept
wisdom disconnect --delete   # then delete this project's recordings, after a yes
```

### What stays

- **Your agents' own session files** in `~/.claude`, `~/.codex` and `~/.pi/agent`: they are your agents', and their own resume uses them. Wisdom never changed anything else there.
- **Your team's remote.** Sessions and records you pushed belong to the team: `wisdom team delete` and `wisdom team prune` remove them, before you uninstall. A committed `wisdom-team.yaml` keeps the repo in team mode for everyone else.
- **Two blocks in `.git/info/exclude`**, which keep `.wisdom/` and `wisdom.yaml` out of git. They hide files that are gone; delete them if you like.
- **`~/.wisdom-projects.json`**, the list `wisdom uninstall` reads, while it still names a project whose recordings you kept. It is Wisdom's only file outside your projects; delete it once you no longer need it.
