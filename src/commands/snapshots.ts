import { Command } from "commander";
import { Sandbox, Snapshot } from "@fibre-dev/sdk";
import { client, type GlobalOptions } from "../context.js";
import { sandboxId } from "../names.js";
import { printJson, printTable, relative } from "../output.js";

const mb = (n: number | null) => (n === null || n === undefined ? "" : `${Math.round(n / 1024 / 1024)} MB`);
const perMonth = (usd: number | null) => (usd === null || usd === undefined ? "" : `$${usd.toFixed(usd < 0.01 ? 4 : 2)}/mo`);

export function register(program: Command, g: () => GlobalOptions): void {
  const snapshot = program
    .command("snapshot")
    .description("Save a sandbox's whole state, with its memory, and start new sandboxes from it");

  snapshot
    .command("create")
    .description("Take a snapshot of a running sandbox (the sandbox keeps running)")
    .argument("<name>", "the snapshot's name: lowercase letters, digits and -")
    .requiredOption("--from <sandbox>", "the sandbox to snapshot: its name or ID")
    .action(async (name: string, o) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, o.from), fibre);
      const s = await sbx.snapshot({ name });
      g().json
        ? printJson(s.data)
        : process.stdout.write(
            s.status === "ready"
              ? `snapshot ${s.name} taken of ${o.from} (${mb(s.sizeBytes)}, ${perMonth(s.monthlyCostUsd)} in storage). Start from it: fibre create --snapshot ${s.name}\n`
              : // answered once taken: stored in the background, usable already
                `snapshot ${s.name} taken of ${o.from}; storing it now (its size shows in \`fibre snapshot list\` once stored). Start from it already: fibre create --snapshot ${s.name}\n`,
          );
    });

  snapshot
    .command("list")
    .alias("ls")
    .description("List your snapshots, with their size and what they cost a month")
    .action(async () => {
      const all = await Snapshot.list(client(g()));
      if (g().json) return printJson(all.map((s) => s.data));
      if (!all.length) return void process.stdout.write("No snapshots. Take one with `fibre snapshot create <name> --from <sandbox-id>`.\n");
      printTable(["NAME", "FROM", "STATUS", "SIZE", "STORAGE", "CREATED"], all.map((s) => [s.name, s.from ?? "", s.status, mb(s.sizeBytes), perMonth(s.monthlyCostUsd), relative(s.createdAt)]));
    });

  snapshot
    .command("delete")
    .alias("rm")
    .description("Delete a snapshot (only once no sandbox started from it is left)")
    .argument("<name>", "the snapshot's name")
    .action(async (name: string) => {
      await (await Snapshot.get(name, client(g()))).delete();
      g().json ? printJson({ deleted: name }) : process.stdout.write(`deleted snapshot ${name}\n`);
    });
}
