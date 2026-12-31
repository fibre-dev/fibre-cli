# Fibre CLI

The command line for [Fibre](https://fibre.dev): start isolated Linux sandboxes, run commands in them with their
output live in your terminal, open a shell, and copy files in and out. Sandboxes sleep with their memory when
nobody uses them and wake on the next command, so you only pay while they work.

The full guide is at [docs.fibre.dev/sdks/cli](https://docs.fibre.dev/sdks/cli).

## Install

**macOS and Linux:**

```bash
curl -fsSL https://fibre.dev/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://fibre.dev/install.ps1 | iex
```

Both install a single standalone `fibre` program, after checking its SHA-256 checksum. Nothing else is needed.

**With npm** (Node.js 20 or later):

```bash
npm install -g @fibre-dev/cli
```

## Sign in

```bash
fibre login
```

`fibre login` opens your browser: press **Allow** and you are signed in. On a server without a browser, it asks for an API key from the [Fibre console](https://console.fibre.dev) instead. The key is saved for
the next commands, readable only by you. In CI and scripts, set `FIBRE_API_KEY` instead, or pipe the key in:

```bash
echo "$FIBRE_API_KEY" | fibre login --stdin
```

## Use it

```bash
# run one command in a fresh sandbox, then delete it; the exit code is the command's
fibre run --rm -- python3 -c "print(6 * 7)"

# start a sandbox and keep it
fibre create --name demo --lifetime 2h
fibre exec demo -- npm test
fibre shell demo

# copy a folder in, and a result out
fibre cp ./app demo:/work/app
fibre cp demo:/work/app/report.json .

# a server that keeps running, at the sandbox's public address
fibre create --name web --port 3000
fibre exec web --detach --keep -- node server.js
fibre open web

# a preview only the people you send a link to can open
fibre update web --private
fibre share web --note "for Sam"
```

## Commands

| Command | What it does |
|---|---|
| `fibre login`, `logout`, `whoami` | Sign in through your browser, sign out, show the account in use |
| `fibre signup` | A new account from a machine without a browser: a person opens the page it shows, confirms with their email, and the key arrives here |
| `fibre create` | Start a sandbox: `--name`, `--size`, `--image`, `--runtime`, `--needs`, `--snapshot`, `--label`, `--env`, `--lifetime`, `--idle-timeout`, `--port`, `--private`, `--allow`, `--no-network`; `--shell` opens a shell |
| `fibre list`, `get`, `update`, `delete` | Find, inspect, change and delete sandboxes |
| `fibre run -- <cmd>` | Start a sandbox and run one command in it; `--rm` deletes it after |
| `fibre exec <sandbox> -- <cmd>` | Run a command in a sandbox; `-i` passes your input in; `--detach` runs it in the background; `--keep` keeps it running across sleep |
| `fibre shell <sandbox>` | An interactive shell |
| `fibre ssh <sandbox>` | SSH into it; `--config` names it `<sandbox>.fibre` for scp, rsync, git, VS Code and Cursor |
| `fibre port-forward <sandbox> <ports...>` | Open its ports on your computer's `localhost` |
| `fibre ssh-key add`, `list`, `remove` | Your SSH keys, for `ssh` without this CLI |
| `fibre cp <from> <to>` | Copy files and folders; write the sandbox side as `<sandbox>:/path` |
| `fibre wait-port <sandbox> <port>` | Wait until a program in the sandbox listens on a port, before you use it |
| `fibre commands`, `logs`, `kill` | List background commands, read or follow their output, stop them |
| `fibre url`, `open`, `browser`, `desktop` | The sandbox's public address, its browser's links, its desktop's link |
| `fibre url <sandbox> <port>` | Publish another port at its own address (`--close` takes it down) |
| `fibre update <sandbox> --private`, `fibre share <sandbox> [port]` | Keep a sandbox's addresses to the people you choose: private, they open only with a link you hand out. `fibre share` prints one to send (24 hours, or `--expires 7d`); it works in a browser and with `curl`, and a visit without it does not wake the sandbox. `--list` shows the live links, `--revoke <id>` stops one, `--public` opens the addresses again |
| `fibre checkpoint`, `checkpoints`, `rewind` | Save a sandbox as it is (files, memory, running programs) and go back to it in place. `fibre prompt` takes a checkpoint before every turn, so `fibre rewind my-app` undoes whatever an agent did, shell commands included |
| `fibre prompt <sandbox> "…"` | A coding agent in the sandbox takes the task and you watch its steps: Claude Code (the default), Codex, OpenCode, Gemini CLI or Amp with `--agent` (OpenCode needs no key at all). `--steer "…"` changes its course mid-turn, `--stop` ends the turn, `--follow` watches one running in the background |
| `fibre prompt <sandbox> --tries 3 "…"`, `fibre tries`, `fibre keep <sandbox> <n>` | One task given to several copies of the sandbox at once, each starting where it is now and each with its own address; keep one and your sandbox becomes what it made, in place |
| `fibre init`, then `fibre create` in the repo | The repository's sandbox in `fibre.toml` (or its `devcontainer.json`): size, ports, keys, the files copied in, setup run once, the dev server kept running. One command for every teammate and agent |
| `fibre top`, `fibre activity <sandbox>` | What your sandboxes are doing and costing right now: CPU, memory, disk, time awake, and each one's cost today and in all, refreshed in place (reading never wakes one). `activity` shows when and why a sandbox woke, when it slept and what that cost, and what changed. `fibre prompt` and `fibre shell` print what the turn or session cost when they end |
| `fibre snapshot create`, `list`, `delete` | Save a sandbox's whole state with its memory, and start new sandboxes from it |
| `fibre secret set`, `import`, `list`, `delete` | Store API keys as protected secrets: the sandbox holds a stand-in, and the real key is added only on requests to the service it belongs to. `--secret NAME` on `exec` gives one to that command, on `create` to every command in the sandbox |
| `fibre secret update` | Limit what a key may be used for, without giving its value again: `--read-only` (clone, fetch and `gh pr list` work; push and merge are refused), `--allow "POST /v1/messages"`, `--deny "DELETE /**"`; `--per-minute` and `--per-day` cap how often each sandbox uses it |
| `fibre secret log <sandbox>` | What an agent did with your keys: every request made with each one, and every request refused (`--refused`, `--since 1h`, `-f` to follow) |
| `fibre secret check <sandbox>` | Is it me or Fibre? Checks inside the sandbox that each key is in place, reaches its service, and is trusted by the sandbox's tools |
| `fibre secret show`, `block`, `unblock` | See how a sandbox uses its secrets, and take one away from a single sandbox |
| `fibre key create`, `list`, `revoke` | API keys, including keys that work on one sandbox only |
| `fibre usage` | What you have spent, and how close you are to your plan's limits |
| `fibre feedback "…"` | Tell the Fibre team what went wrong, surprised you, or what you would like; a person reads every message |

Run `fibre <command> --help` for every option.

## For coding agents

The CLI includes an MCP server, so a coding agent can run tests, builds, servers and untrusted code in sandboxes
instead of on your machine. Add it to your agent once; the agent then starts `fibre mcp` itself, signed in with your
`fibre login` key (no key in the agent's settings):

```bash
fibre mcp add claude      # or: codex, cursor, opencode
fibre mcp config          # the JSON block for any other agent
fibre skill install       # the Fibre skill: when to use a sandbox, and how
```

The tools: `create_sandbox`, `list_sandboxes`, `get_sandbox`, `delete_sandbox`, `run_command`, `get_command`,
`kill_command`, `write_file`, `read_file`, `list_files`, `upload`, `download`, `get_url`, `create_snapshot`.
`upload` and `download` work only inside the folder the server was started in. The skill's source is in
[`skills/fibre`](skills/fibre).

## For scripts and agents

- **`--json`** on any command prints its result as JSON. Errors are JSON too, under `"error"`.
- **Exit codes:** `0` success, `1` a failure, `2` a usage error, `3` an API error, `4` not signed in or a rejected
  key. `fibre run` and `fibre exec` exit with the command's own exit code.
- **No colour** when the output is not a terminal, or when `NO_COLOR` is set.

## Configuration

| | |
|---|---|
| `FIBRE_API_KEY` | The API key (`FIBRE_TOKEN` also works); it takes precedence over `fibre login` |
| `FIBRE_API_URL` | The API's address, `https://api.fibre.dev` unless set |
| `FIBRE_CONFIG_DIR` | Where `fibre login` saves the key: `~/.config/fibre` on macOS and Linux, `%APPDATA%\fibre` on Windows |

## Build from source

```bash
npm ci
npm run build          # dist/, for Node.js
npm run binaries       # release/: a standalone program per system (needs Bun)
FIBRE_API_KEY=… npm test
```

`npm test` drives the CLI against a real Fibre API and deletes everything it creates.

## License

MIT
