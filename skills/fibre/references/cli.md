# The fibre CLI

Add `--json` to any command for one JSON result on stdout; errors are JSON too, under `"error"`. Exit codes: `0`
success, `1` failure, `2` usage error, `3` API error, `4` not signed in or a rejected key. `fibre exec` and
`fibre run` exit with the command's own code.

```bash
fibre whoami --json                                   # signed in? which account?

# start a sandbox and keep its ID
SBX=$(fibre create --label task=tests --lifetime 30m --json | jq -r .id)

fibre cp ./app "$SBX:/work/app"                       # a folder in
fibre exec "$SBX" --cwd /work/app -- npm ci           # output streams; exit code passed through
fibre exec "$SBX" --cwd /work/app --json -- npm test  # {"exit_code": …, "stdout": …, "stderr": …}
fibre cp "$SBX:/work/app/coverage" ./coverage         # a folder out

# a server at a public URL
SBX=$(fibre create --port 3000 --json | jq -r .id)
fibre exec "$SBX" --name web --restart -- node /work/app/server.js  # kept across sleep, started again if it fails
fibre url "$SBX"
fibre logs "$SBX" web -f                                             # its output, by name

# background work
CMD=$(fibre exec "$SBX" --detach --json -- make build | jq -r .command_id)
fibre logs "$SBX" "$CMD" -f
fibre kill "$SBX" "$CMD"

fibre run --rm -- python3 -c "print(6 * 7)"           # one command in a fresh sandbox, deleted after
fibre delete "$SBX"
```

| Command | What it does |
|---|---|
| `fibre signup` (`--json`: the link and code first, to relay to your person) | no account and no browser here: a person opens the link on any device and confirms with their email; the key to the new account is saved here; existing accounts are never handed over (make a key in the console instead) |
| `fibre create` | `--name my-app` (then use the name wherever an ID goes), `--size xsmall\|small\|medium\|large\|xlarge`, `--image`, `--runtime standard\|vm`, `--needs docker,…`, `--snapshot`, `--label k=v`, `--env K=V`, `--secret NAME`, `--lifetime 30m`, `--idle-timeout 2m`, `--port`, `--private`, `--allow hosts`, `--no-network` |
| `fibre list`, `get`, `update`, `delete` | find, inspect, change (`--name`, `--lifetime`, `--idle-timeout`, `--label`) and delete sandboxes |
| `fibre exec <name or id> -- <cmd>` | `-i` passes stdin, `--cwd`, `--env`, `--secret NAME`, `--timeout`, `--detach`, `--keep` |
| `fibre run -- <cmd>` | create options plus `--rm` |
| `fibre cp <from> <to>` | files and folders; the sandbox side is written `<name or id>:/path` |
| `fibre commands`, `logs`, `kill` | background commands |
| `fibre wait-port <name or id> <port>` (`--timeout 30s`, `--json`) | waits until something listens on the port (any address); exit 1 after the timeout |
| `fibre fork <sandbox> [name] --env K=V` | copies of a running sandbox; `--env` gives the copies' commands new values over the original's |
| `fibre url`, `browser`, `desktop` | the public address, the browser's links, the desktop link |
| `fibre update <sandbox> --private` (or `fibre create --private`), `fibre share <sandbox> [port]` (`--expires 1h`, `--note`, `--json`), `--list`, `--revoke <id>`, `fibre update <sandbox> --public` | a private sandbox's addresses answer 401 unless the request carries a share link: the printed address (`?fibre_link=…`, for a browser or a webhook) or the header `x-fibre-link: <token>` (`token` in `--json`); the app never sees the link; a request without one does not wake the sandbox |
| `fibre init`, `fibre create` (in a folder with `fibre.toml` or `.devcontainer/devcontainer.json`; `--no-config` skips it) | the repository's sandbox as the file says: settings, the repo's files in `/work/<folder>` (git's ignore rules; `.git` included), `[setup] run` once, `[start] run` kept running; `--json` gives `id`, `url`, `files`, `setup.exit_code`, `start.command_id` |
| `fibre top [sandbox…]` (`--once --json` for a script: `cpu_percent`, `memory_mb`, `disk_mb`, `cost.this_wake/today/total` in dollars), `fibre activity <sandbox>` (`--json`) | what each sandbox is doing and costing now, never waking one; what happened to one (woke and why, slept and its cost, changes, refused key requests); `fibre prompt` ends with the turn's cost |
| `fibre snapshot create <name> --from <id>` | save a sandbox's whole state with its memory; `fibre create --snapshot <name>` starts new sandboxes from it |
| `fibre checkpoint <sandbox> [name]`, `fibre checkpoints <sandbox>` (`--delete NAME`), `fibre rewind <sandbox> [name] -y` | a save point of the whole sandbox (files, memory, kept programs), the list, and going back to one in place; the present is saved first, so a rewind can be undone; `fibre prompt` takes one before each turn (`--no-checkpoint`) |
| `fibre prompt <sandbox> "task"` `--agent claude\|codex\|opencode\|gemini\|amp\|grok` (`--secret GEMINI_API_KEY` / `AMP_API_KEY` / `XAI_API_KEY`; OpenCode runs with no key), `--steer "…"`, `--stop`, `--follow` | an agent's turn in the sandbox as steps; the last four agents are installed in the sandbox on first use (Grok Build's output is its plain text); steer stops the running turn and continues with the new message |
| `fibre prompt <sandbox> --tries N "task"` (2 to 5), `fibre tries <sandbox>` (`--delete`), `fibre keep <sandbox> <n>` | the task given to N copies of the sandbox at once (each a sandbox named `<name>-try-<n>` with its own address); a table of result, time, cost and what changed; `keep` makes the sandbox what try n made, in place, saves where it was, and deletes the tries |
| `fibre embed <sandbox> [terminal\|desktop\|browser\|preview] --origin https://app.example.com` (`--read-only`, `--expires 8h`, `--port`, `--revoke`, `--json`) | a link for a web app's `<iframe>`: the sandbox's terminal, desktop, browser or app, framed only by the named sites, until it expires; asked for on a server, so no key reaches the page |
| `fibre secret set NAME` (value from a pipe or a hidden prompt; `--host` where a key is sent, `--direct` for a value in the sandbox), `import .env`, `list`, `delete` | stored secrets, protected by default (the sandbox holds a stand-in); `fibre create --secret NAME` gives one to a sandbox, `fibre exec <id> --secret NAME -- …` to that command only; `--secret VAR=NAME` under another variable, `--secret-file /path=NAME` as a file |
| `fibre secret update NAME` `--read-only`, `--allow "METHODS PATH"`, `--deny "METHODS PATH"`, `--any-request` (also on `set`) | what a protected secret may be used for, changed without its value; a request outside the rules gets a 403 from Fibre that names the command to allow it |
| `fibre secret log <sandbox> [NAME]` (`--refused`, `--since 1h`, `-n`, `-f`, `--json`) | every request the sandbox made with each protected secret and how it was answered, and every request Fibre refused with its reason |
| `fibre secret check <sandbox>` (`--json`) | from inside the sandbox: each secret's stand-in is in place, a request reaches its host with the key, the sandbox's tools trust the certificate; exits 1 with what to change |
| `fibre secret update NAME --per-minute N --per-day N` (`--no-cap`) | the most requests one sandbox may send with the key; past it a 429 with `retry-after` |
| `fibre secret show <sandbox>`, `block <sandbox> NAME`, `unblock <sandbox> NAME` | what a sandbox has and how it used each secret; take one away from a sandbox at once |
| `fibre feedback "what happened, what you expected"` (`--sandbox <id>`; or the MCP tool `send_feedback`) | tell the Fibre team about an error the docs do not explain or a missing feature; never include secrets |

Docs: https://docs.fibre.dev/sdks/cli
