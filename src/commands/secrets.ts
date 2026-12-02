import { Command } from "commander";
import { Secret } from "@fibre-dev/sdk";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { printJson, printTable, relative } from "../output.js";
import { readAll, readHidden } from "./auth.js";

export function register(program: Command, g: () => GlobalOptions): void {
  const secret = program
    .command("secret")
    .description("Store secrets, and give them to sandboxes by name: fibre exec --secret NAME, or fibre create --secret NAME");

  secret
    .command("set")
    .description("Set a secret: create it, or replace its value. The value is read from your input, never from the command line")
    .argument("<name>", "the secret's name: UPPER_SNAKE_CASE, such as OPENAI_API_KEY")
    .addHelpText("after", "\nExamples:\n  fibre secret set OPENAI_API_KEY                       asks for the value, hidden\n  printf %s \"$TOKEN\" | fibre secret set GITHUB_TOKEN    reads it from a pipe\n")
    .action(async (name: string) => {
      let value: string;
      if (process.stdin.isTTY) value = await readHidden(`Value for ${name}: `);
      else value = (await readAll()).replace(/\r?\n$/, "");
      if (!value) throw new CliError("The value is empty: nothing was set.", EXIT.usage);
      const s = await Secret.set(name, value, client(g()));
      g().json ? printJson(s.data) : process.stdout.write(`${s.name} set (version ${s.version}). Use it with: fibre exec <id> --secret ${s.name} -- …\n`);
    });

  secret
    .command("list")
    .alias("ls")
    .description("List your secrets by name (values are never shown)")
    .action(async () => {
      const all = await Secret.list(client(g()));
      if (g().json) return printJson(all.map((s) => s.data));
      if (!all.length) return void process.stdout.write("No secrets. Set one with `fibre secret set NAME`.\n");
      printTable(["NAME", "VERSION", "UPDATED"], all.map((s) => [s.name, String(s.version), relative(s.updatedAt.toISOString())]));
    });

  secret
    .command("delete")
    .alias("rm")
    .description("Delete a secret; sandboxes that name it start without it from then on")
    .argument("<name>", "the secret's name")
    .action(async (name: string) => {
      await (await Secret.get(name, client(g()))).delete();
      g().json ? printJson({ name, deleted: true }) : process.stdout.write(`deleted secret ${name}\n`);
    });
}
