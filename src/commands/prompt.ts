import { Command, Option } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { bold, dim } from "../output.js";
import { startAndStream, startCommand } from "../stream.js";
import { checkpointBeforeTurn } from "./checkpoints.js";
import { MAX_TRIES, runTries } from "./tries.js";
import { costLine, statsOf } from "./top.js";

/**
 * `fibre prompt`: give a coding agent in a sandbox a task and watch its steps. Claude Code (or Codex) runs as the
 * sandbox's own user without permission prompts, the way their makers document it for an isolated machine, in the
 * project folder; the next prompt continues the same conversation unless --new. A checkpoint of the sandbox is taken
 * before each turn (`fibre rewind` undoes the turn, shell commands and all). The agent signs in with the user's
 * own account, set up once in the sandbox, or a stored secret passed with --secret.
 */

// Runs in the sandbox: picks the folder, then the agent, with the task as an argument (never pasted into the script).
const SCRIPT = `set -e
task="$1"
d="$FIBRE_PROMPT_DIR"
if [ -z "$d" ]; then
  set -- /work/*/
  if [ "$#" -eq 1 ] && [ -d "$1" ]; then d="\${1%/}"; else d=/work; fi
fi
mkdir -p "$d" && cd "$d"
case "$FIBRE_PROMPT_AGENT" in
  stand-in)
    exec sh -c "$FIBRE_PROMPT_STAND_IN" fibre-stand-in "$task" < /dev/null ;;
  codex)
    if [ -z "$FIBRE_PROMPT_NEW" ] && [ -n "$(ls -A "$HOME/.codex/sessions" 2>/dev/null)" ]; then
      exec codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} resume --last "$task" < /dev/null
    fi
    exec codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} "$task" < /dev/null ;;
  *)
    cont=
    if [ -z "$FIBRE_PROMPT_NEW" ] && [ -d "$HOME/.claude/projects/$(pwd | sed 's/[^A-Za-z0-9]/-/g')" ]; then cont=--continue; fi
    exec claude -p "$task" $cont --dangerously-skip-permissions --output-format stream-json --verbose \${FIBRE_PROMPT_MODEL:+--model "$FIBRE_PROMPT_MODEL"} < /dev/null ;;
esac`;

const AGENTS = ["claude", "codex"] as const;
type Agent = (typeof AGENTS)[number];

/** One line of a tool's input, for a step: the command, file, pattern or address it acts on. */
function inputLine(input: any): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return typeof v === "string" ? v.split("\n")[0].slice(0, 160) : "";
}

/** Claude Code's stream-json events as steps. */
function claudeEvent(e: any, out: (s: string) => void, state: { result?: any }): void {
  if (e.type === "system" && e.subtype === "init") {
    out(dim(`Claude Code${e.model ? ` (${e.model})` : ""} in ${e.cwd ?? "the sandbox"}`) + "\n");
  } else if (e.type === "assistant") {
    for (const c of e.message?.content ?? []) {
      if (c.type === "text" && c.text?.trim()) out(c.text.trim() + "\n");
      else if (c.type === "tool_use") out(dim(`▸ ${c.name}`) + (inputLine(c.input) ? `  ${inputLine(c.input)}` : "") + "\n");
    }
  } else if (e.type === "user") {
    for (const c of e.message?.content ?? []) {
      if (c.type === "tool_result" && c.is_error) {
        const text = Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join(" ") : String(c.content ?? "");
        out(dim(`  ✗ ${text.split("\n")[0].slice(0, 200)}`) + "\n");
      }
    }
  } else if (e.type === "result") {
    state.result = e;
  }
}

/** Codex's JSON Lines events as steps. */
function codexEvent(e: any, out: (s: string) => void, state: { result?: any }): void {
  const item = e.item ?? {};
  if (e.type === "thread.started") out(dim("Codex") + "\n");
  else if (e.type === "item.started" && item.type === "command_execution") out(dim(`▸ $ ${String(item.command ?? "").slice(0, 160)}`) + "\n");
  else if (e.type === "item.completed") {
    if (item.type === "agent_message" && item.text?.trim()) out(item.text.trim() + "\n");
    else if (item.type === "command_execution" && item.exit_code) out(dim(`  ✗ exit ${item.exit_code}`) + "\n");
    else if (item.type === "file_change") for (const c of item.changes ?? []) out(dim(`▸ ${c.kind ?? "changed"} ${c.path}`) + "\n");
    else if (item.type === "mcp_tool_call") out(dim(`▸ ${item.server ?? ""} ${item.tool ?? ""}`.trim()) + "\n");
    else if (item.type === "web_search") out(dim(`▸ search  ${item.query ?? ""}`) + "\n");
  } else if (e.type === "turn.completed") state.result = { usage: e.usage };
  else if (e.type === "turn.failed" || e.type === "error") {
    const message = e.error?.message ?? e.message ?? "the turn failed";
    state.result = { is_error: true, result: message };
    out(`${message}\n`);
  }
}

const signInHint = (sandbox: string, agent: Agent) =>
  agent === "codex"
    ? `Codex is not signed in here. Sign in once: fibre ssh ${sandbox}, then run codex and choose sign in; or store a key with fibre secret set CODEX_API_KEY and add --secret CODEX_API_KEY.`
    : `Claude Code is not signed in here. Keep your sign-in out of the sandbox: store an API key (fibre secret set ANTHROPIC_API_KEY) or, with a Claude subscription, the token of claude setup-token (fibre secret set CLAUDE_CODE_OAUTH_TOKEN), then add --secret with its name: the sandbox holds a stand-in and only Anthropic's API receives the real one. Or sign in inside the sandbox once: fibre ssh ${sandbox}, then run claude and /login.`;

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("prompt")
    .description("Give a coding agent in a sandbox a task and watch it work: Claude Code, or Codex with --agent codex")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<task...>", "what to do, in words")
    .addOption(new Option("--agent <agent>", "the agent: claude (Claude Code) or codex").choices([...AGENTS]).default("claude"))
    .option("--dir <dir>", "the project folder (the only folder in /work if left out, else /work)")
    .option("--new", "start a new conversation instead of continuing the last one")
    .option("--model <model>", "the model the agent uses")
    .option("--secret <NAME>", "a stored secret the agent gets as an environment variable, such as ANTHROPIC_API_KEY (repeat for more)", collect)
    .option("-d, --detach", "start it in the background and print its command ID (follow it with `fibre logs`)")
    .option("--raw", "print the agent's own JSON events instead of its steps")
    .option("--no-checkpoint", "do not take a checkpoint of the sandbox before this turn")
    .option("--tries <n>", `give the task to this many copies of the sandbox at once (2 to ${MAX_TRIES}), each where it is now; then keep one with fibre keep`)
    .addHelpText(
      "after",
      `
The agent runs as the sandbox's own user, without stopping to ask for permission (the sandbox is its boundary), and
signs in with your own account: once, in the sandbox (fibre ssh my-app, then claude and /login), or with a stored key.

Examples:
  fibre prompt my-app "make the tests pass"
  fibre prompt my-app "now add a changelog entry"        continues the same conversation
  fibre prompt my-app --new "review the README"
  fibre prompt my-app --agent codex "fix the lint errors"
  fibre prompt my-app --secret ANTHROPIC_API_KEY "upgrade the dependencies"
  fibre prompt my-app --agent codex --secret CODEX_API_KEY "fix the lint errors"

Not sure which way is best? Try several at once, each in a copy of the sandbox with its own address:
  fibre prompt my-app --tries 3 "make the checkout page load faster"
  fibre keep my-app 2                                    my-app becomes what try 2 made; the tries are deleted

Before each turn Fibre takes a checkpoint of the sandbox (files, memory, running programs). Not what you wanted?
  fibre rewind my-app                                    the sandbox is back where it was before the turn`,
    )
    .action(async (nameOrId: string, words: string[], o) => {
      const task = words.join(" ").trim();
      if (!task) throw new CliError("Give the agent a task: fibre prompt my-app \"make the tests pass\"", EXIT.usage);
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const agent = o.agent as Agent;
      // FIBRE_PROMPT_STAND_IN: a script run in place of the agent (this CLI's tests; an agent of your own)
      const standIn = process.env.FIBRE_PROMPT_STAND_IN;
      const body = {
        command: ["sh", "-c", SCRIPT, "fibre-prompt", task],
        env: {
          FIBRE_PROMPT_AGENT: standIn ? "stand-in" : agent,
          ...(standIn ? { FIBRE_PROMPT_STAND_IN: standIn } : {}),
          ...(o.dir ? { FIBRE_PROMPT_DIR: o.dir } : {}),
          ...(o.new ? { FIBRE_PROMPT_NEW: "1" } : {}),
          ...(o.model ? { FIBRE_PROMPT_MODEL: o.model } : {}),
        },
        secrets: o.secret,
      };
      // a save point first: whatever the agent does in this turn, in files or through the shell, is one command to undo
      if (o.checkpoint !== false) {
        const cp = await checkpointBeforeTurn(fibre, id, task);
        if (!g().json && !o.raw) {
          process.stderr.write(dim(cp.name ? `checkpoint ${cp.name} · undo this turn with: fibre rewind ${nameOrId}` : `no checkpoint for this turn (${cp.why})`) + "\n");
        }
      }
      if (o.tries !== undefined) {
        const count = Number(o.tries);
        if (!Number.isInteger(count) || count < 2 || count > MAX_TRIES) throw new CliError(`--tries is a number from 2 to ${MAX_TRIES}`, EXIT.usage);
        process.exitCode = await runTries(fibre, g(), {
          nameOrId,
          sourceId: id,
          count,
          body,
          dir: o.dir,
          detach: !!o.detach,
          raw: !!(o.raw || g().json) && !!o.raw,
          onLine: (line, out, state) => {
            let e: any;
            try {
              e = JSON.parse(line);
            } catch {
              return out(line + "\n");
            }
            (agent === "codex" ? codexEvent : claudeEvent)(e, out, state);
          },
        });
        return;
      }
      if (o.detach) {
        const started = await startCommand(fibre, id, body);
        if (g().json) return void process.stdout.write(JSON.stringify(started) + "\n");
        process.stdout.write(`${started.command_id}\n`);
        process.stderr.write(dim(`The agent is working. Follow it with: fibre logs ${nameOrId} ${started.command_id} -f\n`));
        return;
      }
      const raw = o.raw || g().json;
      const say = (s: string) => process.stdout.write(s);
      const state: { result?: any } = {};
      let pending = "";
      let sawEvent = false;
      let errors = "";
      const onLine = (line: string) => {
        if (!line.trim()) return;
        if (raw) return say(line + "\n");
        let e: any;
        try {
          e = JSON.parse(line);
        } catch {
          return say(line + "\n");
        }
        sawEvent = true;
        (agent === "codex" ? codexEvent : claudeEvent)(e, say, state);
      };
      // what the turn cost: the sandbox's cost before and after it
      const costBefore = raw ? null : await statsOf(fibre, id);
      const t0 = Date.now();
      const end = await startAndStream(fibre, id, body, {
        out: (b) => {
          pending += b.toString("utf8");
          let i: number;
          while ((i = pending.indexOf("\n")) >= 0) {
            onLine(pending.slice(0, i));
            pending = pending.slice(i + 1);
          }
        },
        err: (b) => {
          if (errors.length < 4096) errors += b.toString("utf8");
          process.stderr.write(raw ? b : dim(b.toString("utf8")));
        },
      });
      if (pending) onLine(pending);
      const r = state.result;
      const text = `${r?.result ?? ""}\n${errors}`;
      if (!raw) {
        if (/invalid api key|please run \/login|not logged in|unauthorized|401/i.test(text)) {
          process.stderr.write(`\n${signInHint(nameOrId, agent)}\n`);
        } else if (r && agent === "claude") {
          const bits = [r.duration_ms ? `${Math.round(r.duration_ms / 1000)} s` : "", r.num_turns ? `${r.num_turns} turns` : "", typeof r.total_cost_usd === "number" ? `$${r.total_cost_usd.toFixed(2)}` : ""].filter(Boolean);
          process.stderr.write(dim(`\n${r.is_error ? "stopped" : "done"}${bits.length ? ` in ${bits.join(", ")}` : ""}. Next: fibre prompt ${nameOrId} "…" continues it.`) + "\n");
        } else if (r?.usage && agent === "codex") {
          process.stderr.write(dim(`\ndone. Next: fibre prompt ${nameOrId} --agent codex "…" continues it.`) + "\n");
        } else if (!sawEvent && end.exit_code === 127) {
          process.stderr.write(`\n${bold(agent === "codex" ? "codex" : "claude")} is not installed in this sandbox's image. Fibre's default image has both.\n`);
        }
        const line = costLine("this turn", nameOrId, (Date.now() - t0) / 1000, costBefore, await statsOf(fibre, id));
        if (line) process.stderr.write(dim(line) + "\n");
      }
      process.exitCode = end.exit_code ?? (end.status === "exited" ? 0 : EXIT.failed);
    });
}
