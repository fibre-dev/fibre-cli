---
name: fibre
description: Run code, tests, builds, servers and untrusted programs in Fibre sandboxes, which are isolated Linux machines in the cloud, instead of on this machine. Use when a task needs a clean or disposable environment, a public URL for a running app, many runs in parallel, or when writing code that uses Fibre (the @fibre-dev/sdk or fibre-sdk packages, the fibre CLI or the Fibre HTTP API).
license: MIT
metadata:
  author: fibre
---

# Fibre sandboxes

A Fibre sandbox is an isolated Linux machine you start with one call. It goes to sleep, with its memory, when
nothing happens in it, and wakes on the next command. It is kept until you delete it, unless you give it a lifetime.
The default image has a shell, Python, Node, git and a browser.

## Pick the way in

1. **Fibre MCP tools are available** (tools named `create_sandbox`, `run_command`, …): use them. They are the
   simplest way, and they use the key from `fibre login`.
2. **Otherwise, the `fibre` CLI** (`fibre --version` works): use it with `--json` and read the JSON.
   See [references/cli.md](references/cli.md).
3. **Writing code that uses Fibre**: the TypeScript SDK, [references/typescript.md](references/typescript.md), the
   Python SDK, [references/python.md](references/python.md), or the HTTP API,
   [references/http-api.md](references/http-api.md).

If none of these is set up, tell the user: install the CLI (`curl -fsSL https://fibre.dev/install.sh | sh`), sign in
(`fibre login`), then `fibre mcp add <agent>` to add the tools.

## The usual flow

1. **Create** a sandbox, with labels so it can be found again. Ask for a port
   when the task serves an app. For heavy package installs, builds and test suites, ask for the `vm` runtime
   (`runtime: "vm"`, `--runtime vm`): they run about twice as fast there.
2. **Put the code in**: `upload` a folder (MCP) or `fibre cp ./app <id>:/work/app` (CLI). For one or two files,
   `write_file`.
3. **Run** commands. Install what is missing (`pip install`, `npm install`, `apt-get install -y`) in the sandbox,
   not on this machine.
4. **Read the result**: the exit code first, then the output. A command still running after the wait comes back
   with a `command_id`; read on with `get_command` and the offsets it gives.
5. **Serve**: start the server with a name and restart (`restart: true` and `name: "web"`, or
   `fibre exec <id> --name web --restart -- …`): it keeps running across sleep and comes back if it crashes. Then
   give the user the URL from `get_url`; read its output with `get_command` (or `fibre logs <id> web`).
6. **Bring results back** with `download` or `fibre cp <id>:/work/out ./out`.
7. **Delete** the sandbox when the work is done, unless the user wants to keep it.

## Rules

- Paths in a sandbox are absolute. Work in `/work` unless the project needs another place.
- Sandboxes cost money while they run. Never leave one running without a reason: delete it, or keep its lifetime
  short. Don't create a new sandbox for every command; reuse the one you have.
- Run long builds and test suites with a generous `timeout_sec`, and follow them with `get_command` instead of
  starting them again.
- A command's exit code is the truth: report a failure as a failure, with the part of the output that explains it.
- A command that needs an API key or a password gets it **by name** from the user's stored secrets (`secrets` on the
  command, `--secret NAME` in the CLI); never paste a secret's value into a command, a file or an answer.
- A stored API key is **protected**: its variable in the sandbox holds a stand-in, and Fibre puts the real key on
  requests to the key's own service. Use the variable as usual, in a request header (`Authorization`, `x-api-key`);
  do not print it, change it or put it in a URL. An answer that starts with `fibre:` says what to change. To store
  one, ask the user to run `fibre secret set NAME` (`--host api.example.com` for a key Fibre does not know by name,
  `--direct` for a database password or an SSH key); `fibre secret show <sandbox>` lists what a sandbox has.
- A request answered `403` with `"type":"fibre_secret_rule"` was refused by Fibre, not by the service: the secret is
  limited in what it may be used for (read-only, or allow and deny rules). Do not retry or work around it; tell the
  user what was refused and the command the answer names (`fibre secret update NAME --allow "…"`), which is theirs to run.
- A `429` with `"type":"fibre_secret_cap"` means this sandbox used a key as often as its owner allows: wait the
  `retry-after` seconds and go on; do not switch keys or hosts to get around it. When a key does not seem to work,
  `fibre secret check <sandbox>` says where the problem is, and `fibre secret log <sandbox>` shows what was sent.
- Before a change that is hard to take back (a migration, a mass delete, an upgrade), take a checkpoint:
  `fibre checkpoint <sandbox> before-<what>`. If it goes wrong, say so and offer `fibre rewind <sandbox> before-<what>`;
  a rewind discards everything in the sandbox since the checkpoint, so it is the user's call, not yours.
- Don't print API keys or browser `cdp_url` links in answers; anyone who has them gets access.
- A sandbox that went to sleep needs nothing: the next command wakes it.

## More

The docs: https://docs.fibre.dev. Every page is also available as Markdown by adding `.md` to its address, and
https://docs.fibre.dev/llms.txt lists them all.
