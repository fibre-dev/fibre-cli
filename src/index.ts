#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { EXIT, reportError, type GlobalOptions } from "./context.js";
import { VERSION } from "./version.js";
import { register as auth } from "./commands/auth.js";
import { register as sandboxes } from "./commands/sandboxes.js";
import { register as run } from "./commands/run.js";
import { register as shell } from "./commands/shell.js";
import { register as cp } from "./commands/cp.js";
import { register as commands } from "./commands/commands.js";
import { register as links } from "./commands/links.js";
import { register as snapshots } from "./commands/snapshots.js";
import { register as keys } from "./commands/keys.js";
import { register as usage } from "./commands/usage.js";
import { register as top } from "./commands/top.js";
import { register as init } from "./commands/init.js";
import { register as feedback } from "./commands/feedback.js";
import { register as signup } from "./commands/signup.js";
import { register as mcp } from "./commands/mcp.js";
import { register as skill } from "./commands/skill.js";
import { register as secrets } from "./commands/secrets.js";
import { register as ssh } from "./commands/ssh.js";
import { register as prompt } from "./commands/prompt.js";
import { register as fork } from "./commands/fork.js";
import { register as schedule } from "./commands/schedule.js";
import { register as paste } from "./commands/paste.js";
import { register as checkpoints } from "./commands/checkpoints.js";
import { register as tries } from "./commands/tries.js";
import { register as computer } from "./commands/computer.js";
import { register as domains } from "./commands/domains.js";

const program = new Command();
program
  .name("fibre")
  .description("Fibre sandboxes from your terminal: isolated Linux machines that start in one command, sleep with their memory when idle, and wake on the next one.")
  .version(VERSION, "-v, --version")
  .option("--json", "print results as JSON (for scripts and agents)")
  .option("--api-key <key>", "use this API key instead of the saved one or FIBRE_API_KEY")
  .option("--api-url <url>", "the API's address (https://api.fibre.dev unless set)")
  .enablePositionalOptions()
  .showSuggestionAfterError()
  .exitOverride()
  .addHelpText(
    "after",
    `
Get started:
  fibre login                                   sign in through your browser
  fibre run --rm -- python3 -c "print(6 * 7)"   run one command in a fresh sandbox
  fibre create --name my-app                    start a sandbox and keep it
  fibre shell my-app                            open a shell in it
  fibre ssh my-app --config                     ssh, scp, VS Code: my-app.fibre
  fibre prompt my-app "make the tests pass"     a coding agent works on it
  fibre mcp add claude                          give a coding agent Fibre's tools

Docs: https://docs.fibre.dev`,
  );

// the options of this invocation, wherever they were typed: `fibre --json list` and `fibre list --json` alike
let current: GlobalOptions = {};
const g = (): GlobalOptions => current;

for (const register of [auth, signup, sandboxes, run, shell, ssh, prompt, checkpoints, tries, fork, schedule, paste, cp, commands, links, computer, domains, snapshots, secrets, keys, usage, top, init, feedback, mcp, skill]) register(program, g);

/** Every command also takes the global options after its own name. */
function addGlobals(cmd: Command): void {
  for (const c of cmd.commands) {
    if (c.commands.length) addGlobals(c);
    else
      c.option("--json", "print results as JSON (for scripts and agents)")
        .option("--api-key <key>", "use this API key instead of the saved one or FIBRE_API_KEY")
        .option("--api-url <url>", "the API's address (https://api.fibre.dev unless set)");
  }
}
addGlobals(program);
program.hook("preAction", (_program, action) => {
  current = action.optsWithGlobals<GlobalOptions>();
});

try {
  await program.parseAsync(process.argv);
} catch (e) {
  if (e instanceof CommanderError) {
    // help and --version end here with code 0; a wrong command or option with a usage error
    process.exit(e.exitCode === 0 ? EXIT.ok : EXIT.usage);
  }
  process.exit(reportError(e, !!(current.json || program.opts().json || process.argv.includes("--json"))));
}
