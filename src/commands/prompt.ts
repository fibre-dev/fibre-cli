import { Command, Option } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import type { Fibre } from "@fibre-dev/sdk";
import { bold, dim, relative } from "../output.js";
import { killCommand, startAndStream, startCommand, streamOutput } from "../stream.js";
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
# an agent not in the image is installed in the sandbox the first time it is asked for, and stays
need() {
  command -v "$1" >/dev/null 2>&1 && return 0
  echo "installing $3 in this sandbox (first use only)…" >&2
  NPM_CONFIG_UPDATE_NOTIFIER=false npm install -g --no-fund --no-audit --loglevel=error "$2" >&2 || { echo "$3 could not be installed" >&2; exit 127; }
  hash -r
}
# whether this agent has had a turn in this folder: the next one continues it
seen="$HOME/.cache/fibre-prompt/$FIBRE_PROMPT_AGENT$(pwd | sed 's/[^A-Za-z0-9]/-/g')"
cont=
if [ -z "$FIBRE_PROMPT_NEW" ] && [ -e "$seen" ]; then cont=1; fi
mkdir -p "$HOME/.cache/fibre-prompt" && touch "$seen"
case "$FIBRE_PROMPT_AGENT" in
  stand-in)
    exec sh -c "$FIBRE_PROMPT_STAND_IN" fibre-stand-in "$task" < /dev/null ;;
  codex)
    if [ -z "$FIBRE_PROMPT_NEW" ] && [ -n "$(ls -A "$HOME/.codex/sessions" 2>/dev/null)" ]; then
      exec codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} resume --last "$task" < /dev/null
    fi
    exec codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} "$task" < /dev/null ;;
  opencode)
    need opencode @opencode/cli OpenCode
    exec opencode run --standalone --auto --format json \${cont:+--continue} \${FIBRE_PROMPT_MODEL:+--model "$FIBRE_PROMPT_MODEL"} "$task" < /dev/null ;;
  gemini)
    if [ -z "$GEMINI_API_KEY$GOOGLE_API_KEY" ]; then echo '{"type":"fibre_needs_key","agent":"gemini"}'; exit 78; fi
    need gemini @google/gemini-cli "Gemini CLI"
    GEMINI_TRUST_WORKSPACE=true exec gemini -p "$task" --yolo --output-format stream-json \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} < /dev/null ;;
  amp)
    if [ -z "$AMP_API_KEY" ]; then echo '{"type":"fibre_needs_key","agent":"amp"}'; exit 78; fi
    need amp @sourcegraph/amp Amp
    if [ -n "$cont" ]; then exec amp threads continue --dangerously-allow-all --execute "$task" --stream-json < /dev/null; fi
    exec amp --dangerously-allow-all --execute "$task" --stream-json < /dev/null ;;
  grok)
    # Grok Build: xAI's installer, into the user's home
    if ! command -v grok >/dev/null 2>&1; then
      echo "installing Grok Build in this sandbox (first use only, about 30 s)…" >&2
      curl -fsSL https://x.ai/cli/unified/install.sh | bash >/dev/null 2>&1 || { echo "Grok Build could not be installed" >&2; exit 127; }
      PATH="$HOME/.local/bin:$PATH"; hash -r
    fi
    exec grok --no-auto-update -p "$task" --always-approve --output-format plain \${cont:+--continue} \${FIBRE_PROMPT_MODEL:+-m "$FIBRE_PROMPT_MODEL"} < /dev/null ;;
  *)
    cont=
    if [ -z "$FIBRE_PROMPT_NEW" ] && [ -d "$HOME/.claude/projects/$(pwd | sed 's/[^A-Za-z0-9]/-/g')" ]; then cont=--continue; fi
    exec claude -p "$task" $cont --dangerously-skip-permissions --output-format stream-json --verbose \${FIBRE_PROMPT_MODEL:+--model "$FIBRE_PROMPT_MODEL"} < /dev/null ;;
esac`;

const AGENTS = ["claude", "codex", "opencode", "gemini", "amp", "grok"] as const;
type Agent = (typeof AGENTS)[number];
const NAMES: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", gemini: "Gemini CLI", amp: "Amp", grok: "Grok Build" };

/** One line of a tool's input, for a step: the command, file, pattern or address it acts on. */
function inputLine(input: any): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return typeof v === "string" ? v.split("\n")[0].slice(0, 160) : "";
}

/** What the step view keeps between events: the end of the turn, and what the agents report as they go. */
export interface StepState {
  result?: any;
  /** the agent named on the first line (Amp speaks Claude Code's events) */
  label?: string;
  agent?: string;
  /** the turn was not started: the agent needs a key it does not have */
  needsKey?: string;
  tokens?: number;
  /** Gemini's assistant text arrives in pieces: kept until something else happens */
  text?: string;
}

/** OpenCode's JSON events as steps (measured: research/dx/58- §2). */
function opencodeEvent(e: any, out: (s: string) => void, state: StepState): void {
  const p = e.part ?? {};
  if (e.type === "tool_use") {
    out(dim(`▸ ${p.tool ?? "tool"}`) + (inputLine(p.state?.input) ? `  ${inputLine(p.state.input)}` : "") + "\n");
    if (p.state?.status === "error") out(dim(`  ✗ ${String(p.state.error ?? p.state.output ?? "").split("\n")[0].slice(0, 200)}`) + "\n");
  } else if (e.type === "text" && typeof p.text === "string" && p.text.trim()) out(p.text.trim() + "\n");
  else if (e.type === "step_finish") {
    const k = p.tokens ?? {};
    state.tokens = (state.tokens ?? 0) + (k.input ?? 0) + (k.output ?? 0) + (k.reasoning ?? 0);
    if (p.reason === "stop") state.result = { opencode: true, tokens: state.tokens };
  } else if (e.type === "error") {
    const message = e.error?.data?.message ?? e.error?.message ?? e.message ?? "the turn failed";
    state.result = { is_error: true, result: message };
    out(`${message}\n`);
  }
}

/** Gemini CLI's stream-json events as steps (from its documentation: init, message, tool_use, tool_result, error, result). */
function geminiEvent(e: any, out: (s: string) => void, state: StepState): void {
  const flush = () => {
    if (state.text?.trim()) out(state.text.trim() + "\n");
    state.text = "";
  };
  if (e.type === "message") {
    if (e.role === "assistant" && typeof e.content === "string") {
      if (e.delta) state.text = (state.text ?? "") + e.content;
      else {
        flush();
        if (e.content.trim()) out(e.content.trim() + "\n");
      }
    }
    return;
  }
  flush();
  if (e.type === "init") out(dim(`Gemini CLI${e.model ? ` (${e.model})` : ""}`) + "\n");
  else if (e.type === "tool_use") out(dim(`▸ ${e.tool_name ?? e.name ?? "tool"}`) + (inputLine(e.parameters ?? e.args) ? `  ${inputLine(e.parameters ?? e.args)}` : "") + "\n");
  else if (e.type === "tool_result" && (e.status === "error" || e.error)) out(dim(`  ✗ ${String(e.error?.message ?? e.output ?? "").split("\n")[0].slice(0, 200)}`) + "\n");
  else if (e.type === "error") out(dim(`! ${e.message ?? e.error?.message ?? "error"}`) + "\n");
  else if (e.type === "result") state.result = { gemini: true, ...e, is_error: e.status === "error" || !!e.error };
}

/**
 * One event of any agent as a step: recognized by its shape, so a turn can be followed without knowing which agent
 * runs it. The script's own line (no key: not started) ends the view.
 */
export function stepOf(e: any, out: (s: string) => void, state: StepState): void {
  if (e?.type === "fibre_needs_key") {
    state.needsKey = e.agent;
    return;
  }
  const type = String(e?.type ?? "");
  if (/^(item|thread|turn)\./.test(type) || (type === "error" && state.agent === "codex")) return codexEvent(e, out, state);
  if (e?.part || (type === "error" && state.agent === "opencode")) return opencodeEvent(e, out, state);
  if (["init", "message", "tool_result"].includes(type) || (type === "tool_use" && (e.tool_name || e.parameters)) || (type === "result" && e.stats) || (type === "error" && state.agent === "gemini")) {
    return geminiEvent(e, out, state);
  }
  return claudeEvent(e, out, state);
}

/** Claude Code's stream-json events as steps. */
function claudeEvent(e: any, out: (s: string) => void, state: StepState): void {
  if (e.type === "system" && e.subtype === "init") {
    out(dim(`${state.label ?? "Claude Code"}${e.model ? ` (${e.model})` : ""} in ${e.cwd ?? "the sandbox"}`) + "\n");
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
function codexEvent(e: any, out: (s: string) => void, state: StepState): void {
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
  agent === "grok"
    ? `Grok Build is not signed in here. Store an xAI API key once (fibre secret set XAI_API_KEY), then add --secret XAI_API_KEY: the sandbox holds a stand-in and only xAI's API receives the real one. Or sign in with your Grok account once: fibre ssh ${sandbox}, then run grok login --device-code.`
    : agent === "gemini"
    ? `Gemini CLI needs a key. Store it once (fibre secret set GEMINI_API_KEY), then add --secret GEMINI_API_KEY: the sandbox holds a stand-in and only Google's API receives the real one.`
    : agent === "amp"
    ? `Amp needs a key. Store it once (fibre secret set AMP_API_KEY, from your Amp settings), then add --secret AMP_API_KEY: the sandbox holds a stand-in and only Amp's API receives the real one.`
    : agent === "opencode"
    ? `OpenCode could not reach that model's provider. Store the provider's key (fibre secret set ANTHROPIC_API_KEY, OPENAI_API_KEY, …) and add --secret with its name, or leave out --model to use OpenCode's own free models.`
    : agent === "codex"
    ? `Codex is not signed in here. Sign in once: fibre ssh ${sandbox}, then run codex and choose sign in; or store a key with fibre secret set CODEX_API_KEY and add --secret CODEX_API_KEY.`
    : `Claude Code is not signed in here. Keep your sign-in out of the sandbox: store an API key (fibre secret set ANTHROPIC_API_KEY) or, with a Claude subscription, the token of claude setup-token (fibre secret set CLAUDE_CODE_OAUTH_TOKEN), then add --secret with its name: the sandbox holds a stand-in and only Anthropic's API receives the real one. Or sign in inside the sandbox once: fibre ssh ${sandbox}, then run claude and /login.`;

/** The steps of a turn as its output arrives, for any agent; `raw` passes the agent's own lines through. */
function stepView(agent: Agent, raw: boolean, say: (s: string) => void) {
  const state: StepState = { agent, label: NAMES[agent] };
  let pending = "";
  let saw = false;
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
    saw = true;
    stepOf(e, say, state);
  };
  return {
    state,
    out: (b: Buffer) => {
      pending += b.toString("utf8");
      let i: number;
      while ((i = pending.indexOf("\n")) >= 0) {
        onLine(pending.slice(0, i));
        pending = pending.slice(i + 1);
      }
    },
    err: (b: Buffer) => {
      if (errors.length < 4096) errors += b.toString("utf8");
      process.stderr.write(raw ? b : dim(b.toString("utf8")));
    },
    flush: () => {
      if (pending) onLine(pending);
      pending = "";
      if (!raw && state.text?.trim()) say(state.text.trim() + "\n");
      state.text = "";
    },
    sawEvent: () => saw,
    errors: () => errors,
  };
}

/** The turn running in the sandbox now: its command, started by `fibre prompt` (its arguments say so). */
async function runningTurn(fibre: Fibre, id: string): Promise<{ command_id: string; started_at: string } | null> {
  const { commands } = await fibre.json<{ commands: any[] }>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/commands`);
  const turn = commands
    .filter((c) => c.status === "running" && Array.isArray(c.command) && c.command[0] === "sh" && c.command[3] === "fibre-prompt")
    .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
  return turn ? { command_id: turn.command_id, started_at: turn.started_at } : null;
}

/** Wait until a stopped command has ended (it and what it started), so the next turn finds the folder quiet. */
async function untilEnded(fibre: Fibre, id: string, cid: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const c = await fibre.json<any>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/commands/${encodeURIComponent(cid)}`).catch(() => null);
    if (!c || c.status !== "running") return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("prompt")
    .description("Give a coding agent in a sandbox a task and watch it work: Claude Code, Codex, OpenCode, Gemini CLI or Amp")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[task...]", "what to do, in words")
    .addOption(new Option("--agent <agent>", "the agent: claude (Claude Code), codex, opencode, gemini (Gemini CLI), amp or grok (Grok Build); the last four are installed in the sandbox on first use").choices([...AGENTS]).default("claude"))
    .option("--stop", "stop the turn running in the sandbox (its checkpoint is there to rewind to)")
    .option("--steer", "stop the running turn and start the next one with this task, continuing the conversation")
    .option("--follow", "show the steps of the turn running in the sandbox (one started with --detach, or elsewhere) to its end")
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
  fibre prompt my-app --agent opencode "add input validation"   OpenCode, with its own free models: no key needed
  fibre prompt my-app --agent gemini --secret GEMINI_API_KEY "write the tests"
  fibre prompt my-app --agent grok --secret XAI_API_KEY "fix the failing test"

Change course while it works:
  fibre prompt my-app --steer "use the existing date helper instead"
  fibre prompt my-app --stop
  fibre prompt my-app --follow                                  watch a turn started with --detach

Not sure which way is best? Try several at once, each in a copy of the sandbox with its own address:
  fibre prompt my-app --tries 3 "make the checkout page load faster"
  fibre keep my-app 2                                    my-app becomes what try 2 made; the tries are deleted

Before each turn Fibre takes a checkpoint of the sandbox (files, memory, running programs). Not what you wanted?
  fibre rewind my-app                                    the sandbox is back where it was before the turn`,
    )
    .action(async (nameOrId: string, words: string[], o) => {
      const task = words.join(" ").trim();
      const modes = [o.stop, o.steer, o.follow].filter(Boolean).length;
      if (modes > 1) throw new CliError("--stop, --steer or --follow: one at a time", EXIT.usage);
      if ((o.stop || o.follow) && task) throw new CliError(`--${o.stop ? "stop" : "follow"} takes no task: fibre prompt ${nameOrId} --${o.stop ? "stop" : "follow"}`, EXIT.usage);
      if (modes && (o.tries !== undefined || o.detach)) throw new CliError("--stop, --steer and --follow do not go with --tries or --detach", EXIT.usage);
      if (!task && !o.stop && !o.follow) throw new CliError(`Give the agent a task: fibre prompt my-app "make the tests pass"${o.steer ? " (with --steer: the new direction)" : ""}`, EXIT.usage);
      const agent = o.agent as Agent;
      if (o.model && agent === "amp") throw new CliError("Amp picks its own model: leave out --model", EXIT.usage);
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const say = (s: string) => process.stdout.write(s);

      if (o.stop || o.steer || o.follow) {
        const turn = await runningTurn(fibre, id);
        if (o.follow) {
          if (!turn) return void process.stderr.write(`No turn is running in ${nameOrId}.\n`);
          const view = stepView(agent, !!(o.raw || g().json), say);
          const end = await streamOutput(fibre, id, turn.command_id, { follow: true, out: view.out, err: view.err });
          view.flush();
          process.exitCode = end.exit_code ?? (end.status === "exited" ? 0 : EXIT.failed);
          return;
        }
        if (turn) {
          await killCommand(fibre, id, turn.command_id);
          await untilEnded(fibre, id, turn.command_id);
          if (!g().json) process.stderr.write(dim(`stopped the running turn in ${nameOrId} (started ${relative(turn.started_at)}); before it: fibre rewind ${nameOrId}`) + "\n");
        } else if (o.stop) {
          return void process.stderr.write(`No turn is running in ${nameOrId}.\n`);
        }
        if (o.stop) return;
      }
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
            stepOf(e, out, Object.assign(state, { agent, label: NAMES[agent] }));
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
      const raw = !!(o.raw || g().json);
      const view = stepView(agent, raw, say);
      // what the turn cost: the sandbox's cost before and after it
      const costBefore = raw ? null : await statsOf(fibre, id);
      const t0 = Date.now();
      const end = await startAndStream(fibre, id, body, { out: view.out, err: view.err });
      view.flush();
      const state = view.state;
      const r = state.result;
      const text = `${r?.result ?? ""}\n${view.errors()}`;
      const again = `fibre prompt ${nameOrId}${agent === "claude" ? "" : ` --agent ${agent}`} "…"`;
      if (!raw) {
        if (state.needsKey || /invalid api key|please run \/login|not logged in|not signed in|unauthorized|401|no api key found|set an auth method/i.test(text)) {
          process.stderr.write(`\n${signInHint(nameOrId, agent)}\n`);
        } else if (r && (agent === "claude" || agent === "amp")) {
          const bits = [r.duration_ms ? `${Math.round(r.duration_ms / 1000)} s` : "", r.num_turns ? `${r.num_turns} turns` : "", typeof r.total_cost_usd === "number" ? `$${r.total_cost_usd.toFixed(2)}` : ""].filter(Boolean);
          process.stderr.write(dim(`\n${r.is_error ? "stopped" : "done"}${bits.length ? ` in ${bits.join(", ")}` : ""}. Next: ${again} continues it.`) + "\n");
        } else if (r?.usage && agent === "codex") {
          process.stderr.write(dim(`\ndone. Next: ${again} continues it.`) + "\n");
        } else if (r && agent === "opencode") {
          process.stderr.write(dim(`\n${r.is_error ? "stopped" : "done"}${r.tokens ? `, ${r.tokens} tokens` : ""}. Next: ${again} continues it.`) + "\n");
        } else if (r && agent === "gemini") {
          process.stderr.write(dim(`\n${r.is_error ? "stopped" : "done"}. Next: ${again} (each Gemini CLI turn starts fresh).`) + "\n");
        } else if (agent === "grok" && end.exit_code === 0) {
          process.stderr.write(dim(`\ndone. Next: ${again} continues it.`) + "\n");
        } else if (!view.sawEvent() && end.exit_code === 127 && (agent === "claude" || agent === "codex")) {
          process.stderr.write(`\n${bold(agent)} is not installed in this sandbox's image. Fibre's default image has both.\n`);
        }
        const line = costLine("this turn", nameOrId, (Date.now() - t0) / 1000, costBefore, await statsOf(fibre, id));
        if (line) process.stderr.write(dim(line) + "\n");
      }
      process.exitCode = end.exit_code ?? (end.status === "exited" ? 0 : EXIT.failed);
    });
}
