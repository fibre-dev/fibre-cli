import { Command } from "commander";
import { CliError, EXIT, client, collect, pairs, seconds, type GlobalOptions } from "../context.js";
import { bold, dim, printJson } from "../output.js";
import { NAME_LABEL, SANDBOX_ARG, sandboxId } from "../names.js";
import { runAttached, startAndStream, startCommand } from "../stream.js";
import { createNamed, withCreateOptions } from "./sandboxes.js";

/** `fibre exec id -- ls -la` keeps the arguments; `fibre exec id "ls | wc -l"` runs one string in a shell. */
export function commandLine(args: string[]): string[] {
  if (!args.length) throw new CliError("Give the command to run after `--`, for example: fibre exec my-app -- ls -la", EXIT.usage);
  return args.length === 1 && /[\s|&;<>$`*]/.test(args[0]) ? ["sh", "-c", args[0]] : args;
}

/** With `--json`, collect the output and print one JSON object at the end instead of streaming it. */
async function runForJson(fibre: ReturnType<typeof client>, id: string, body: Parameters<typeof startCommand>[2]) {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const end = await startAndStream(fibre, id, body, { out: (b) => out.push(b), err: (b) => err.push(b) });
  return {
    command_id: end.started.command_id,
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
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<command...>", "the command and its arguments, after --")
    .option("-i, --interactive", "pass this terminal's input to the command (pipes work: cat data.csv | fibre exec … -i -- python3 load.py)")
    .option("--cwd <dir>", "the directory to run in")
    .option("--env <KEY=VALUE>", "an environment variable for this command only (repeat for more)", collect)
    .option("--secret <NAME>", "a stored secret this command alone gets as an environment variable (repeat for more)", collect)
    .option("--timeout <duration>", "stop the command after this long")
    .option("-d, --detach", "start it in the background and print its command ID (follow it with `fibre logs`)")
    .option("--keep", "with --detach: keep it running on its own, across sleep and wake (servers, bots)")
    .option("--name <name>", "with --detach: a name to use in place of its ID (fibre logs my-app web)")
    .option("--restart", "start it again when it fails (implies --detach --keep)")
    .option("--max-restarts <n>", "with --restart: at most this many times (default: no limit)")
    .addHelpText(
      "after",
      `
Examples:
  fibre exec my-app -- npm test                                   run it, output here
  fibre exec my-app --detach --keep -- npm run dev                a server, kept across sleep
  fibre exec my-app --name web --restart -- npm run dev           named, started again if it crashes
  fibre logs my-app web -f                                        its output, by name
`,
    )
    .action(async (nameOrId: string, args: string[], o) => {
      const fibre = client(g());
      if (o.restart) {
        o.detach = true;
        o.keep = true;
      }
      if (o.maxRestarts !== undefined && !o.restart) throw new CliError("--max-restarts goes with --restart.", EXIT.usage);
      if (o.name !== undefined && !o.detach) throw new CliError("--name is for a command that runs in the background: add --detach (or --restart).", EXIT.usage);
      const maxRestarts = o.maxRestarts === undefined ? undefined : Number(o.maxRestarts);
      if (maxRestarts !== undefined && (!Number.isInteger(maxRestarts) || maxRestarts < 0 || maxRestarts > 1000)) {
        throw new CliError("--max-restarts: a whole number from 0 (no limit) to 1000.", EXIT.usage);
      }
      const body = {
        command: commandLine(args),
        cwd: o.cwd,
        env: pairs(o.env, "--env"),
        secrets: o.secret,
        stdin: !!o.interactive,
        keep: !!o.keep,
        timeout_sec: o.timeout !== undefined ? seconds(o.timeout) : undefined,
        ...(o.name !== undefined ? { name: o.name } : {}),
        ...(o.restart ? { restart: true } : {}),
        ...(maxRestarts !== undefined ? { max_restarts: maxRestarts } : {}),
      };
      if (o.keep && !o.detach) throw new CliError("--keep starts a program that runs on its own: use it with --detach.", EXIT.usage);
      const id = await sandboxId(fibre, nameOrId);
      if (o.detach) {
        const started = await startCommand(fibre, id, body);
        if (g().json) return printJson(started);
        process.stdout.write(`${started.command_id}\n`);
        const ref = o.name ?? started.command_id;
        const how = o.restart ? "started again if it fails" : started.status;
        process.stderr.write(dim(`${how}. Follow it with: fibre logs ${nameOrId} ${ref} -f · stop it with: fibre kill ${nameOrId} ${ref}\n`));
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
      const sbx = await createNamed(o, fibre);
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
        else if (!g().json) process.stderr.write(`${dim("The sandbox stays; it sleeps when idle. Delete it with")} fibre delete ${sbx.labels[NAME_LABEL] ?? sbx.id}\n`);
      }
    });
}
