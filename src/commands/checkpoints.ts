import { Command } from "commander";
import { createInterface } from "node:readline/promises";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, relative } from "../output.js";

/**
 * `fibre checkpoint`, `fibre checkpoints`, `fibre rewind`: save points of one sandbox, and going back to one in
 * place. A checkpoint holds the whole machine: files, memory and the programs kept running. A rewind brings that back
 * in the same sandbox (its name, URL, secrets and keys stay), after saving the present, so a rewind can be undone too.
 * `fibre prompt` takes a checkpoint before every turn.
 */
export interface Checkpoint {
  name: string;
  why: "user" | "prompt" | "rewind";
  note: string | null;
  created_at: string;
}

/** Why a checkpoint was taken, as the list says it. */
export function whyText(c: Checkpoint): string {
  if (c.why === "prompt") return `before a prompt${c.note ? `: "${c.note}"` : ""}`;
  if (c.why === "rewind") return c.note ?? "before a rewind";
  return c.note ? `you: ${c.note}` : "you";
}

/**
 * A checkpoint before an agent's turn, for `fibre prompt`: never in the turn's way. Returns its name, or null with
 * `why` when none was taken.
 */
export async function checkpointBeforeTurn(fibre: ReturnType<typeof client>, id: string, task: string): Promise<{ name: string | null; why?: string }> {
  try {
    const c = await fibre.json<Checkpoint>("POST", `/v1/sandboxes/${id}/checkpoints`, { body: { why: "prompt", note: task.split("\n")[0].slice(0, 80) } });
    return { name: c.name };
  } catch (e: any) {
    return { name: null, why: e?.code === "conflict" ? "a command you are attached to is running in it; start servers with --keep" : e?.code === "snapshots_uploading" ? "the last ones are still being stored" : "it could not be taken just now" };
  }
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("checkpoint")
    .description("Save a sandbox as it is now, files, memory and running programs, to rewind to later; it keeps running")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[name]", "a name for it, such as before-migration (lowercase letters, digits and -)")
    .option("--note <text>", "a few words shown with it in the list")
    .addHelpText(
      "after",
      `
Examples:
  fibre checkpoint my-app                        a save point (cp-1, cp-2, …)
  fibre checkpoint my-app before-migration       one with a name
  fibre rewind my-app before-migration           go back to it: the same sandbox, as it was then
`,
    )
    .action(async (nameOrId: string, name: string | undefined, o: { note?: string }) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const c = await fibre.json<Checkpoint>("POST", `/v1/sandboxes/${id}/checkpoints`, { body: { ...(name ? { name } : {}), ...(o.note ? { note: o.note } : {}) } });
      if (g().json) return printJson(c);
      process.stdout.write(`checkpoint ${c.name} of ${nameOrId} taken. Go back to it with: fibre rewind ${nameOrId} ${c.name}\n`);
    });

  program
    .command("checkpoints")
    .description("List a sandbox's checkpoints, newest first; --delete removes one")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--delete <name>", "delete this checkpoint")
    .action(async (nameOrId: string, o: { delete?: string }) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      if (o.delete) {
        await fibre.json("DELETE", `/v1/sandboxes/${id}/checkpoints/${encodeURIComponent(o.delete)}`);
        return g().json ? printJson({ sandbox: id, name: o.delete, deleted: true }) : void process.stdout.write(`deleted checkpoint ${o.delete} of ${nameOrId}\n`);
      }
      const { checkpoints } = await fibre.json<{ checkpoints: Checkpoint[] }>("GET", `/v1/sandboxes/${id}/checkpoints`);
      if (g().json) return printJson(checkpoints);
      if (!checkpoints.length) {
        return void process.stdout.write(`${nameOrId} has no checkpoints yet. Take one with: fibre checkpoint ${nameOrId}  (fibre prompt takes one before every turn)\n`);
      }
      printTable(["NAME", "WHEN", "WHY"], checkpoints.map((c) => [c.name, relative(c.created_at), whyText(c)]));
    });

  program
    .command("rewind")
    .description("Take a sandbox back to a checkpoint, in place: files, memory and kept programs as they were; the present is saved first")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[checkpoint]", "the checkpoint to go back to (the newest when left out)")
    .option("-y, --yes", "do not ask first")
    .addHelpText(
      "after",
      `
The sandbox stays the same sandbox: its name, URL, published ports, secrets and keys do not change. What it holds goes
back to the checkpoint: files, memory, and the programs kept running (started with --keep). Before it goes back, the
present is saved as a checkpoint of its own, so a rewind is undone by rewinding to that one.

Examples:
  fibre rewind my-app                 undo the last agent turn (fibre prompt takes a checkpoint before each)
  fibre rewind my-app turn-6          back to before that turn
  fibre rewind my-app before-migration -y
`,
    )
    .action(async (nameOrId: string, to: string | undefined, o: { yes?: boolean }) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      if (!o.yes && !g().json && process.stdin.isTTY && process.stdout.isTTY) {
        const { checkpoints } = await fibre.json<{ checkpoints: Checkpoint[] }>("GET", `/v1/sandboxes/${id}/checkpoints`);
        const target = to ? checkpoints.find((c) => c.name === to) : checkpoints[0];
        if (!target) throw new CliError(to ? `${nameOrId} has no checkpoint named ${to}. Its checkpoints: fibre checkpoints ${nameOrId}` : `${nameOrId} has no checkpoint to go back to. Take one with: fibre checkpoint ${nameOrId}`, EXIT.usage);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question(`Take ${nameOrId} back to ${target.name} (${relative(target.created_at)}, ${whyText(target)})?\nEverything in it since then goes; the present is saved first, so you can come back. [y/N] `)).trim().toLowerCase();
        rl.close();
        if (answer !== "y" && answer !== "yes") return void process.stdout.write("Nothing changed.\n");
      }
      const t0 = Date.now();
      const r = await fibre.json<{ rewound_to: Checkpoint; undo: string | null }>("POST", `/v1/sandboxes/${id}/rewind`, { body: to ? { to } : {} });
      if (g().json) return printJson(r);
      process.stdout.write(
        `${nameOrId} is back at ${r.rewound_to.name} (${relative(r.rewound_to.created_at)}), in ${((Date.now() - t0) / 1000).toFixed(1)} s.\n` +
          (r.undo ? dim(`Where it was is saved as ${r.undo}: fibre rewind ${nameOrId} ${r.undo} undoes this.`) : dim("Where it was could not be saved first (a command was running in it): this rewind cannot be undone.")) +
          "\n",
      );
    });
}
