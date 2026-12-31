import { Command } from "commander";
import { readFileSync } from "node:fs";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { sendFeedback } from "../feedback.js";
import { sandboxId } from "../names.js";
import { dim, printJson } from "../output.js";

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("feedback")
    .description("Tell the Fibre team something: what went wrong, surprised you, or what you would like (read by people, every time)")
    .argument("[message...]", "your message (or pipe it in)")
    .option("--sandbox <sandbox>", "the sandbox it is about, by name or ID")
    .addHelpText(
      "after",
      `
Examples:
  fibre feedback "fibre wait-port timed out although the server was up"
  fibre feedback --sandbox my-app "the first wake after a night took long"
  cat notes.txt | fibre feedback

Sent with it: this CLI's version, your operating system and the agent it runs in, if any. Never files, keys or variables.`,
    )
    .action(async (words: string[], o) => {
      let message = words.join(" ").trim();
      if (!message && !process.stdin.isTTY) message = readFileSync(0, "utf8").trim();
      if (!message) throw new CliError('Write your message: fibre feedback "what happened"', EXIT.usage);
      if (message.length > 4000) throw new CliError(`That is ${message.length.toLocaleString()} characters: 4,000 at most`, EXIT.usage);
      const fibre = client(g());
      const sandbox = o.sandbox ? await sandboxId(fibre, o.sandbox) : undefined;
      const r = await sendFeedback(fibre, message, "cli", sandbox);
      if (g().json) return printJson(r);
      process.stdout.write(`Thank you: the Fibre team received it. ${dim(`(${r.id})`)}\n`);
    });
}
