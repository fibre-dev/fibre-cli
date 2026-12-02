import { Command } from "commander";
import { Sandbox } from "@fibre-dev/sdk";
import { CliError, EXIT, client, collect, pairs, seconds, type GlobalOptions } from "../context.js";
import { bold, dim, printJson } from "../output.js";
import { runAttached, startCommand, streamOutput } from "../stream.js";
import { createOptionsFrom, withCreateOptions } from "./sandboxes.js";

/** `fibre exec id -- ls -la` keeps the arguments; `fibre exec id "ls | wc -l"` runs one string in a shell. */
function commandLine(args: string[]): string[] {
  if (!args.length) throw new CliError("Give the command to run after `--`, for example: fibre exec sbx-… -- ls -la", EXIT.usage);
  return args.length === 1 && /[\s|&;<>$`*]/.test(args[0]) ? ["sh", "-c", args[0]] : args;
}

/** With `--json`, collect the output and print one JSON object at the end instead of streaming it. */
async function runForJson(fibre: ReturnType<typeof client>, id: string, body: Parameters<typeof startCommand>[2]) {
  const started = await startCommand(fibre, id, body);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const end = await streamOutput(fibre, id, started.command_id, { out: (b) => out.push(b), err: (b) => err.push(b) });
  return {
    command_id: started.command_id,
    status: end.status,
    exit_code: end.exit_code,
    stdout: Buffer.concat(out).toString("utf8"),
    stderr: Buffer.concat(err).toString("utf8"),
  };
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("exec")
    .description("Run a command in a sandbox, with its output live here, and exit with its exit code")
    .argument("<id>", "the sandbox's ID")
    .argument("<command...>", "the command and its arguments, after --")
    .option("-i, --interactive", "pass this terminal's input to the command (pipes work: cat data.csv | fibre exec … -i -- python3 load.py)")
    .option("--cwd <dir>", "the directory to run in")
    .option("--env <KEY=VALUE>", "an environment variable for this command only (repeat for more)", collect)
    .option("--secret <NAME>", "a stored secret this command alone gets as an environment variable (repeat for more)", collect)
    .option("--timeout <duration>", "stop the command after this long")
    .option("-d, --detach", "start it in the background and print its command ID (follow it with `fibre logs`)")
    .option("--keep", "with --detach: keep it running on its own, across sleep and wake (servers, bots)")
    .action(async (id: string, args: string[], o) => {
      const fibre = client(g());
      const body = {
        command: commandLine(args),
        cwd: o.cwd,
        env: pairs(o.env, "--env"),
        secrets: o.secret,
        stdin: !!o.interactive,
        keep: !!o.keep,
        timeout_sec: o.timeout !== undefined ? seconds(o.timeout) : undefined,
      };
      if (o.keep && !o.detach) throw new CliError("--keep starts a program that runs on its own: use it with --detach.", EXIT.usage);
      if (o.detach) {
        const started = await startCommand(fibre, id, body);
        if (g().json) return printJson(started);
        process.stdout.write(`${started.command_id}\n`);
        process.stderr.write(dim(`${started.status}. Follow it with: fibre logs ${id} ${started.command_id} -f\n`));
        return;
      }
      if (g().json) {
        const r = await runForJson(fibre, id, body);
        printJson(r);
        process.exitCode = r.exit_code ?? EXIT.failed;
        return;
      }
      process.exitCode = await runAttached(fibre, id, body);
    });

  withCreateOptions(
    program
      .command("run")
      .description("Start a sandbox, run one command in it with its output live here, and exit with its exit code")
      .argument("<command...>", "the command and its arguments, after --")
      .option("--rm", "delete the sandbox when the command ends")
      .option("--cwd <dir>", "the directory to run in")
      .option("-i, --interactive", "pass this terminal's input to the command"),
  )
    .action(async (args: string[], o) => {
      const fibre = client(g());
      const sbx = await Sandbox.create(createOptionsFrom(o), fibre);
      if (!g().json) process.stderr.write(`${dim("sandbox")} ${bold(sbx.id)}\n`);
      const body = { command: commandLine(args), cwd: o.cwd, stdin: !!o.interactive };
      try {
        if (g().json) {
          const r = await runForJson(fibre, sbx.id, body);
          printJson({ sandbox: sbx.id, deleted: !!o.rm, ...r });
          process.exitCode = r.exit_code ?? EXIT.failed;
        } else {
          process.exitCode = await runAttached(fibre, sbx.id, body);
        }
      } finally {
        if (o.rm) await sbx.delete().catch(() => {});
        else if (!g().json) process.stderr.write(`${dim("The sandbox stays; it sleeps when idle. Delete it with")} fibre delete ${sbx.id}\n`);
      }
    });
}
