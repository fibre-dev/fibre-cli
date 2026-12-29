import { Command } from "commander";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { copyIn, copyOut } from "../copy.js";
import { NAME, sandboxId } from "../names.js";
import { printJson } from "../output.js";

/** `my-app:/work` or `sbx-1a2b3c4d5e:/work` → the sandbox and the path; anything else is a local path. */
function remote(spec: string): { id: string; path: string } | undefined {
  const m = /^(sbx-[0-9a-f]+):(.*)$/.exec(spec) ?? new RegExp(`^(${NAME}):(/.*)$`).exec(spec);
  if (!m) return undefined;
  if (!m[2].startsWith("/")) throw new CliError(`Paths in a sandbox are absolute: write ${m[1]}:/${m[2]}`, EXIT.usage);
  return { id: m[1], path: m[2] };
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("cp")
    .description("Copy a file or folder into a sandbox or out of it")
    .argument("<from>", "a local path, or <sandbox>:/path (its name or ID)")
    .argument("<to>", "a local path, or <sandbox>:/path (its name or ID)")
    .addHelpText("after", "\nExamples:\n  fibre cp . my-app:/work/my-app                 this folder in\n  fibre cp sbx-1a2b3c4d5e:/work/report.json .    a file out\n")
    .action(async (from: string, to: string) => {
      const src = remote(from);
      const dst = remote(to);
      if (!!src === !!dst) throw new CliError("One side must be in a sandbox (<name or ID>:/path) and the other on this machine.", EXIT.usage);
      const fibre = client(g());
      const { bytes } = dst
        ? await copyIn(fibre, await sandboxId(fibre, dst.id), from, dst.path)
        : await copyOut(fibre, await sandboxId(fibre, src!.id), src!.path, to);
      if (g().json) printJson({ from, to, bytes });
      else process.stdout.write(`copied ${from} → ${to} (${bytes.toLocaleString()} bytes)\n`);
    });
}
