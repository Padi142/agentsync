# agentsync

The AgentSync CLI. It Renders your one Template (stored on the AgentSync server) with
this Machine's Variables into every Target, such as `~/.claude/CLAUDE.md` (and any additional
Claude Code config directories), `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`,
`~/.config/opencode/AGENTS.md` and `~/.gemini/config/AGENTS.md`, and keeps
them current from a hook that runs when each agent's session starts. It also installs the Skills you pick on the dashboard
with `agentsync skills sync`, and shares files through live Spaces with `agentsync space`.
See `GLOSSARY.md` at the repo root for the terms.

It isn't published to npm yet (and the `agentsync` name there belongs to an unrelated
package). Until it is, build it from this repository and link it onto your `PATH`:

```sh
git clone https://github.com/Padi142/agentsync.git ~/agentsync
cd ~/agentsync
pnpm install && pnpm build
(cd packages/cli && npm link)
agentsync init --server https://your-agentsync-server
```

Keep the clone: the hooks run the CLI from it. Update with `git pull && pnpm install && pnpm build`.

Run `agentsync --help` for the commands, and `agentsync help <command>` for one command's flags.

## Commands

| Command | What it does |
|---|---|
| `init` (alias `login`) | Registers the Machine with the WorkOS device flow, asks for a Machine nickname (hostname prefilled; `--nickname` skips it), detects agents, saves Variables (`--var`), imports an existing file on the account's first Machine, installs hooks and the agent skills, then syncs. Then it adopts the account's Skills that are already installed and offers to install the rest (`--skills` installs, `--no-skills` skips; without a terminal it skips and prints the command). Safe to run again. |
| `sync` | Renders the Template into each Target. Drift stops it with exit 3, unless `--overwrite` (keeps `<target>.agentsync-backup`) or `--keep` is passed, or you choose at the prompt. |
| `edit` | Opens the Template in `$EDITOR` and saves it. `--file <path> --base <revision>` does the same without an editor. When the Template changed meanwhile, the edit is kept as a Conflict (exit 4). |
| `template` | Prints the Template, or writes it with `--out`. |
| `vars` | Shows the Machine's Variables, or changes them with `--var KEY=VALUE` and `--unset KEY`. |
| `conflict list \| get <id> \| resolve <id> <file>` | Works with open Conflicts. `resolve` refuses leftover markers and warns about lone `=======` lines. |
| `status` | Shows each Target's state and open Conflicts, without writing. |
| `history` | Shows each change AgentSync made to this Machine's Targets: when, what ran it, which revision, and (`--verbose`) the diff. Local only. |
| `skills sync \| status` | `sync` installs, updates and removes this Machine's Skills to match their Pins: the only command that does. A Skill blocked by a folder AgentSync didn't install is left alone (exit 3); one edited by hand too, until `--overwrite` replaces it (or removes it, if the Machine shouldn't have it). `status` shows each Skill's state without changing anything. `agentsync sync` also says what `skills sync` would do. |
| `space create \| put \| push \| rm \| update \| delete` | Writes a Space (see [Spaces](#spaces)). `create [path] [--title] [--summary] [--expires 7d\|never]` prints the Share Link and the one-time Write Token; the rest take `<id>` and use the Machine token, or the Write Token if given (`--token` or `AGENTSYNC_SPACE_TOKEN`). `put <id> <file> [remote-path]`, `push <id> <dir>` (mirror: uploads new and changed files, removes remote ones gone locally), `rm <id> <remote-path>`, `update <id> [--title] [--summary] [--expires]`, `delete <id>`. |
| `space inspect \| get \| pull` | Reads any Share Link, without an account: `inspect <url>`, `get <url> <remote-path> [--out <path>]`, `pull <url> <dir> [--watch]` (`--watch` follows the Space's WebSocket and keeps `<dir>` updated). |
| `rename <nickname>` | Changes the Machine's nickname (also `init --nickname` on a registered Machine). Writes no Target; name-dependent Template output changes on the next `sync`. |
| `logout` | Revokes the Machine and removes its token, plus the hooks and agent skill files AgentSync installed that nobody changed. Targets and installed Skills stay; AgentSync just stops managing them. |

A Machine deleted on the web stops syncing at once: ordinary commands exit 5 and hooks keep the existing files. The web cannot remove local config, hooks or files, so run `agentsync logout` and then `agentsync init` on it to register it again (it gets a new ID).

Every command takes `--json` (one JSON document on stdout, progress on stderr),
`--yes` (never prompt) and `--server`, plus display flags:

| Flag | Effect |
|---|---|
| `--verbose` | Per-file steps, the server, and full Drift diffs |
| `--no-color` | No color on either stream (so does a nonempty `NO_COLOR`) |
| `--no-progress` | No spinner while waiting |
| `--plain` | No color, symbols or animation; numbered choices instead of arrow-key menus |

Prompts appear only when stdin, stdout and stderr are all terminals, outside CI and `TERM=dumb`,
and without `--yes`, `--json` or `--hook`. Prompts and spinners go to stderr; results to stdout.

| Exit code | Meaning |
|---|---|
| 0 | ok |
| 1 | error |
| 2 | usage |
| 3 | Drift; for `skills sync`, a Skill blocked by your own folder or edited by hand |
| 4 | Conflict |
| 5 | auth: not registered, revoked, or registration denied, expired or invalid |
| 130 | cancelled with Ctrl+C at a prompt; completed writes are remembered and edit drafts kept |

## How it works

- **Machine token.** `init` runs the WorkOS AuthKit CLI Auth device flow through the
  server, which then issues a per-Machine token. It is stored in
  `~/.config/agentsync/config.json` (or `$XDG_CONFIG_HOME/agentsync`, or
  `$AGENTSYNC_CONFIG_DIR`) with mode `0600`, and sent as `Authorization: Bearer`. The CLI
  sends no Origin header and no cookies, which is what lets it past the server's CSRF check.
- **Agents.** Claude Code is detected by `~/.claude`, `$CLAUDE_CONFIG_DIR`, sibling
  `~/.claude*` config directories (such as `~/.claude_personal`) that contain Claude Code
  files, and Claude Code provider instances configured in `~/.t3/userdata/settings.json`;
  each instance gets its own Target, `SessionStart` hook, bundled skills and account Skills.
  Codex is detected by `~/.codex` (or `$CODEX_HOME`), pi by `~/.pi/agent` (or
  `$PI_CODING_AGENT_DIR`), OpenCode by `~/.config/opencode` (or `$OPENCODE_CONFIG_DIR`,
  else `$XDG_CONFIG_HOME/opencode`, as OpenCode itself resolves it), and Antigravity by
  `~/.gemini/config` (or `~/.gemini/antigravity*`). `--target <agent>=<path>` adds a Target
  for any other agent (or another Claude Code directory, e.g.
  `claude=~/work/claude/CLAUDE.md`). Targets are stored on the server as `~/…`, so they read
  the same on every Machine.
  A Target path must be absolute or start with `~/`: hooks run in whatever project the
  agent opens, so a relative path would mean a different file each time. `sync` skips one
  (set from elsewhere) with a warning.
- **Writing files.** Every write goes through an exclusively created temporary file and a
  rename. A file keeps its mode, new hook files are `0600`, and the config is always `0600`
  in a `0700` directory. A symlinked Target (e.g. from a dotfiles manager) stays a symlink:
  AgentSync writes the file it points to.
- **Drift.** The config keeps the text last written to each Target, not just a hash, so a
  Drift diff shows only the hand edit. A Template change made on another Machine is never
  shown as a removal. A Target that already holds the new Rendered output is not Drift.
  Overwriting a Drifted Target copies it to `<target>.agentsync-backup` first, replacing
  any earlier backup there.
- **Drafts.** Interactive `edit`, and fixing a Conflict here, work on a draft in
  `~/.config/agentsync/drafts/`. It is deleted once the edit is saved (as a revision or a
  Conflict) or given up. If saving fails, it is kept, and the error names the file and the
  command that saves it.
- **Partial failure.** A Target that cannot be read or written gets `status: "error"`, and
  `sync` still writes the others, remembers them, and exits 1. A new Target file gets the
  usual mode for your umask.
- **First run.** When the account has no Template yet, `init` imports `--import <path>`,
  or else the largest existing Target, as revision 1. Every `{{` in it is escaped, so it
  Renders back to exactly the same text. Any other existing file that differs is Drift.
- **Agents running `init`.** An agent's shell shows output only once a command exits, so
  `init --no-wait` prints the device code and exits, and the next `init` resumes polling.
  `setup-prompt.md` is the text the web app's Setup page gives to an agent. Replace every
  `<SERVER_URL>` in it with the server's origin, and every `<INSTALL_DIR>` with the folder to
  clone into.
- **Hand-off.** At a terminal, Drift and Conflicts can be handed to an agent: the CLI
  starts `claude`, `codex`, `pi`, `opencode` or `agy` with a prompt (`opencode --prompt`,
  since its bare argument is a project directory, and `agy --prompt-interactive`). Your
  choice is remembered per Machine.

## Skills

A Skill is an agent skill from a public GitHub repository, added on the dashboard and pinned
there to an exact commit (see `GLOSSARY.md` and `docs/adr/0002-…`). The CLI installs it with the
official [`skills`](https://github.com/vercel-labs/skills) CLI, at the exact version this package
depends on (1.9.0, locked by the pnpm lockfile). It runs that package's own bin with this Node,
never `npx skills`, which would fetch the newest from npm on every run. Arguments go in an
array, never through a shell, and names, `owner/repo` and SHAs are checked first, so none can
start with `-`. It runs with `DISABLE_TELEMETRY=1`, `GIT_TERMINAL_PROMPT=0` and
`core.autocrlf=false` for its clone, so checked-out bytes match GitHub's.

- **Installing.** `skills sync` runs `skills add <owner/repo>#<commit> --skill <names…> -g -a <agents> -y --json`,
  once per repository and commit (plus one extra `skills add -g -a claude-code` per additional
  Claude Code instance with `CLAUDE_CONFIG_DIR` set). The agents are those the Machine has Targets
  for (`claude` → `claude-code`, `codex`, `pi`, `opencode`, `antigravity`). When Claude Code is
  installed alongside another agent in the same call, `skills` writes the canonical copy to
  `~/.agents/skills/<name>` with symlinks for Claude Code and Antigravity; single-directory calls
  (such as Claude Code alone, Antigravity alone, Codex/pi + Antigravity, or extra Claude Code
  instances) receive independent copies.
- **Ownership.** `skills` itself replaces any folder silently, so AgentSync keeps its own record in
  `skills.json` beside the config: each Skill it installed or adopted, with its Pin, the
  repositories its lock entry may name, and which skills directories hold its copies.
  It installs only where nothing is, and updates or removes a Skill only while every copy of the
  name is in a directory it recorded, the lock still names that repository, and the copies still
  hash to the Pin it installed. Anything else blocks the Skill, even with `--overwrite`. A copy
  from the Skill's own repository (by the `skills` lock) that is exactly the Pin, such as one
  installed with `npx skills add`, is adopted without reinstalling. When a Machine gains an agent
  or Claude Code instance, the copy it needs is added. One `skills sync` runs at a time (a lock
  file), and each `skills add` is planned again from the disk just before it runs.
- **Skill Drift.** A folder is hashed on disk as git would (a tree hash), leaving out what
  `skills` never copies (`metadata.json`, `.git`, `__pycache__`, `__pypackages__`), and compared
  with the Pin's installed hash from the server. The lock's own hash is never trusted.
- **Removing.** `skills remove … -g -y -a claude-code codex pi antigravity` (plus `-a claude-code`
  with `CLAUDE_CONFIG_DIR` for any additional Claude Code instance) removes every copy, so AgentSync
  only asks it to remove its own undrifted copies, and checks the disk afterwards. Never
  `-a opencode`: `skills remove` also deletes the name from each agent's own global directory, and
  OpenCode's (`~/.config/opencode/skills`) holds the person's skills, not AgentSync's. `skills` keeps
  the shared `~/.agents/skills` copy while another agent it knows reads that directory (Cursor or
  OpenCode, say); AgentSync then removes that copy, which it owns, and its lock entry itself.
- **Failures.** A Skill `skills` reports as failed counts as failed. A copy still at the earlier Pin
  keeps that record; one `skills` wrote only part of is AgentSync's and the next sync finishes it.
- **Reporting.** `skills sync` and `init` send a scan and their results to the server; `agentsync
  sync` and the hook only say what `skills sync` would do. The scan
  lists every skill folder with a `SKILL.md` in `~/.agents/skills`, every Claude Code instance's
  `skills/` directory, and `~/.gemini/config/skills` (not the CLI's own skills, `RESERVED_SKILL_NAMES`):
  name, the lock's GitHub source and ref, and the folder hash for ones from the lock. A hand-written
  folder is sent by name only. File contents are never sent.

## Hooks

`init` adds a hook that runs `agentsync sync --hook <agent>` when a session starts:

- Claude Code: a `SessionStart` hook in `~/.claude/settings.json` (and any additional Claude Code
  instance's `settings.json`). Existing settings and hooks are kept.
- Codex: a `SessionStart` hook in `~/.codex/hooks.json`. Codex skips a new hook until you
  trust it once: open Codex and run `/hooks`.
- pi: an extension, `~/.pi/agent/extensions/agentsync.ts`, since pi has no hook config.
  pi loads extensions there by itself, so there is nothing to trust. pi waits for it, so it
  gives up after 10 seconds: it kills the command's process group and pi starts with the
  existing file.
- OpenCode: a plugin, `~/.config/opencode/plugins/agentsync.ts`, since OpenCode has no hook
  config either. OpenCode loads plugins there by itself. It runs the plugin once when it
  starts in a project, not for each session, and waits for it with the same 10-second limit.
  One file serves OpenCode 1.x (`opencode-ai`, which calls the default export's `server`) and
  2.x (`@opencode/cli`, which calls its `setup`); each ignores the other's.
- Antigravity: a flat `SessionStart` handler under the `"agentsync"` named hook in
  `~/.gemini/config/hooks.json`. Other named hooks and handlers are kept.

The hook command is `agentsync` when the CLI is installed on `PATH`, otherwise the
absolute Node and script path (`npx`'s temporary directory does not count). The config
records the exact handler it installed. Re-running `init` replaces that handler, and
`logout` removes it, only while it is unchanged. Any other handler, even one that mentions
`agentsync`, is left alone. The pi extension and the OpenCode plugin are whole files, so they
are tracked like the agent skills: by a SHA-256 of what AgentSync wrote. A file that differs is left alone with a warning.

Hook mode fails open. It never prompts, waits at most 2 seconds for the server, keeps the
existing files when it cannot reach the server, always exits 0, and prints at most one
`AgentSync: …` line for the agent. It reports updated Targets, skipped Drift, unset
Variables, open Conflicts (with a link), and Skills waiting for `agentsync skills sync`. It
never installs a Skill. It scans the skills directories in-process (tens of milliseconds) beside
the Template request, within the same 2-second deadline, and sends the scan only when it changed or
a day has passed, so the dashboard knows when the Machine last checked in. For Claude Code and Codex the line is wrapped in
SessionStart JSON: `hookSpecificOutput.additionalContext` carries it to the model, and
`systemMessage` tells the person what changed and points at `agentsync history` (left out
when only the model needs to know, e.g. the server was unreachable). For Antigravity, the hook
prints SessionStart JSON with `injectSteps` (`systemMessage.systemMessage` for the model and
`systemMessage.metadata.user_markdown` for the person), or `{}` when there is nothing to report.
The pi extension shows the line as a notice and appends it to the system prompt. The OpenCode plugin
appends it to the system prompt of every request (`experimental.chat.system.transform` in 1.x, which
also covers its title requests, and the session `context` hook in 2.x).

### Does a change apply to the current session? Not for Claude Code or Codex; next turn for Antigravity; yes for pi and OpenCode

Claude Code and Codex read their instructions file before the `SessionStart` hook's write
can reach them, so a Template change the hook writes takes effect from the next session.
Antigravity rereads rules before each turn, while first-turn ordering after `SessionStart`
is unverified.

- **Claude Code.** The [memory docs](https://code.claude.com/docs/en/memory) say
  CLAUDE.md files above the working directory "are loaded at launch", and the
  [hooks docs](https://code.claude.com/docs/en/hooks#sessionstart) say SessionStart hooks
  "run in the background" at launch; Claude's first response waits for them "so their
  context reaches Claude". The docs do not state the order of the two outright, but they
  say skill discovery "normally runs before SessionStart hooks finish". Tested with Claude Code 2.1.310
  (`claude -p --settings` with a SessionStart hook that rewrites `CLAUDE.md`): the session
  answered from the old file.
- **Codex.** The [AGENTS.md guide](https://developers.openai.com/codex/guides/agents-md)
  says Codex "builds an instruction chain when it starts (once per run; in the TUI this
  usually means once per launched session)". Tested with codex-cli 0.164.0 (`codex exec`
  with a `~/.codex/hooks.json` SessionStart hook that rewrites `AGENTS.md`): the session's
  rollout file records the old `AGENTS.md` text, even though the hook had already run.
- **Antigravity.** `SessionStart` fires once when a session starts before the first model
  invocation, and Antigravity rereads rules before each turn (so an update can apply on the
  next message in the same session). Because first-turn ordering after `SessionStart` is not
  guaranteed, AgentSync conservatively tells the model to read `~/.gemini/config/AGENTS.md`
  when it was updated.

To soften the lag, the hook's line names the updated Target and tells the agent to read
it when the current instructions matter. The `agentsync-instructions` skill says the same.

- **pi.** pi awaits an extension's factory before it reads `AGENTS.md` (in
  `DefaultResourceLoader.reload()`, `loadExtensions` runs before `loadProjectContextFiles`),
  so the session that is starting gets the update and the hook's line only says what it
  updated. pi loads extensions again for `/new`, `/resume`, `/fork` and `/reload`, so the
  hook runs for those too. Tested with pi 0.73.1 (`pi -p` against a local model endpoint,
  with the generated extension running a command that rewrites `AGENTS.md`): the first
  request's system prompt held the new file and ended with the `AgentSync:` line.
- **OpenCode.** Both versions await the plugin before the first request, and both read
  `AGENTS.md` for each request: 1.x reads it from disk every time
  (`Instruction.system()`), 2.x watches it and reloads it on change. So the first session gets
  the update, and a long-running OpenCode picks up a Target that another agent's hook or
  `agentsync sync` rewrote, from its next request. 1.x falls back to `~/.claude/CLAUDE.md`
  only while `~/.config/opencode/AGENTS.md` is missing; once AgentSync writes that file, it
  reads that one. Tested with OpenCode 1.19.5 and 2.2.7 (`opencode run` against a local model
  endpoint, with the generated plugin running a command that rewrites `AGENTS.md`): the first
  request's system prompt held the new file and ended with the `AgentSync:` line, and a command
  that hung past the deadline was killed while OpenCode went on with the existing file.

## Spaces

A Space is a set of files shared through a Share Link (see `GLOSSARY.md`, `docs/adr/0003-…` and
`docs/adr/0004-…`, `docs/adr/0006-…`). The write commands send the Machine token on the contract's
`SPACE_WRITER_ROUTES`, which accept it for any Space of the Machine's account. `space create` also
returns the Space's Write Token once; with `--token` or `AGENTSYNC_SPACE_TOKEN` the CLI sends that
instead (`Authorization: Bearer asw_…`), for writing from an unregistered machine. The CLI never
writes the Write Token to the config or any other file; the reader commands need no config at all. Every path goes through the contract's `normalizeSpacePath`,
on upload and when `get` or `pull` writes a file locally.

## Agent skills

`init` installs three skills from `skills/`: `agentsync-instructions` (the Template and its syntax,
Drift, Conflicts, history and the `AgentSync:` hook lines), `agentsync-skills` (`skills sync` and
`status`) and `agentsync-spaces` (creating, writing and reading Spaces). Each goes to
`<claude-home>/skills/<name>/` for each Claude Code instance, `~/.gemini/config/skills/<name>/`
for Antigravity, and `~/.agents/skills/<name>/` for Codex, pi and OpenCode, which all read it there.
The config keeps a SHA-256 of each skill file it writes.
`init` updates, and `logout` removes, only a file that still matches it. A skill file AgentSync
did not write, or that was changed since, is left alone with a warning. A symlinked
`skills/<name>/` directory stays: `logout` removes only the file inside it.

Older versions installed one `agentsync` skill. `init` removes it while it still matches the hash
it recorded, and keeps one that was changed since, with a warning (`logout` removes it under the
same rule). An `agentsync` folder AgentSync never recorded is left alone.

## Development

```sh
pnpm --filter agentsync test       # vitest, against an in-memory server built from the contract
pnpm --filter agentsync build      # tsc to dist/
node packages/cli/dist/index.js --help
```

The root `typecheck`, `test` and `build` scripts build `@agentsync/template` and
`@agentsync/contract` first, because the CLI imports their `dist/`.
