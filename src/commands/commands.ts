import { Command } from "commander";
import { client, type GlobalOptions } from "../context.js";
import { printJson, printTable, relative, status } from "../output.js";
import { killCommand, streamOutput, type CommandStatus } from "../stream.js";

const short = (id: string) => id.slice(0, 8);

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("commands")
    .description("List the background commands of a sandbox's current awake period")
    .argument("<id>", "the sandbox's ID")
    .action(async (id: string) => {
      const { commands } = await client(g()).json<{ commands: CommandStatus[] }>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/commands`);
      if (g().json) return printJson(commands);
      if (!commands.length) return void process.stdout.write("No commands in this awake period.\n");
      printTable(
        ["COMMAND ID", "STATUS", "EXIT", "STARTED", "COMMAND"],
        commands.map((c: any) => [c.command_id, status(c.status), c.exit_code === null ? "" : String(c.exit_code), relative(c.started_at), (c.command as string[]).join(" ").slice(0, 60)]),
      );
    });

  program
    .command("logs")
    .description("Print a background command's output; -f keeps following it until it ends")
    .argument("<id>", "the sandbox's ID")
    .argument("<command-id>", "the command's ID (from `fibre commands`)")
    .option("-f, --follow", "keep printing new output until the command ends")
    .action(async (id: string, cid: string, o) => {
      const end = await streamOutput(client(g()), id, cid, { follow: !!o.follow });
      if (g().json) printJson(end);
    });

  program
    .command("kill")
    .description("Stop a background command and everything it started")
    .argument("<id>", "the sandbox's ID")
    .argument("<command-id>", "the command's ID")
    .option("--signal <signal>", "TERM (default), INT, HUP, QUIT, USR1, USR2 or KILL", "TERM")
    .action(async (id: string, cid: string, o) => {
      const r = await killCommand(client(g()), id, cid, o.signal.toUpperCase());
      g().json ? printJson(r) : process.stdout.write(`${short(cid)} ${r.status}${r.exit_code !== null ? ` (exit ${r.exit_code})` : ""}\n`);
    });
}
