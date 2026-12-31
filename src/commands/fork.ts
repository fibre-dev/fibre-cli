import { Command } from "commander";
import { Sandbox } from "@fibre-dev/sdk";
import { CliError, EXIT, client, collect, pairs, type GlobalOptions } from "../context.js";
import { NAME_LABEL, SANDBOX_ARG, checkName, freeName, sandboxId } from "../names.js";
import { dim, printJson } from "../output.js";

/**
 * `fibre fork`: copies of a running sandbox, with its files, memory and running programs, started where it is now. A
 * snapshot of it (it keeps running) and new sandboxes from that snapshot, with its labels, idle timeout, network rules,
 * secrets and published ports. The snapshot stays: the copies start from it, and it can start more.
 */
export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("fork")
    .description("Copy a running sandbox, with its memory and running programs, into new sandboxes (it keeps running)")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[name]", "the copy's name (its name with -copy if left out); with --count, numbered from it")
    .option("--count <n>", "how many copies, 1 to 10", "1")
    .option("--env <KEY=VALUE>", "a variable for the copies' commands, over the original's (repeat for more); programs already running keep theirs", collect)
    .addHelpText(
      "after",
      `
Examples:
  fibre fork my-app                  my-app-copy, where my-app is now
  fibre fork my-app try-b            a copy named try-b
  fibre fork my-app try --count 3    try-1, try-2 and try-3, to try three ideas at once
  fibre fork my-app staging --env API_URL=https://staging.example.com`,
    )
    .action(async (nameOrId: string, name: string | undefined, o) => {
      const count = Number(o.count);
      if (!Number.isInteger(count) || count < 1 || count > 10) throw new CliError("--count is a number from 1 to 10", EXIT.usage);
      const fibre = client(g());
      const source = await Sandbox.get(await sandboxId(fibre, nameOrId), fibre);
      const sourceName = source.labels[NAME_LABEL] ?? source.id;
      const base = name ? checkName(name) : `${sourceName}-copy`;
      const names = count === 1 ? [base] : Array.from({ length: count }, (_, i) => `${base}-${i + 1}`);
      for (const n of names) await freeName(fibre, n);

      const t0 = performance.now();
      const snapshotName = `${sourceName}-fork-${Date.now().toString(36)}`.slice(0, 100);
      const snap = await source.snapshot({ name: snapshotName });
      const d: any = source.data;
      const { [NAME_LABEL]: _, ...labels } = source.labels;
      const copies: any[] = [];
      for (const n of names) {
        const copy = await fibre.json<any>("POST", "/v1/sandboxes", {
          body: {
            snapshot: snap.name,
            labels: { ...labels, [NAME_LABEL]: n },
            idle_timeout_sec: d.idle_timeout_sec,
            ...(o.env ? { env_vars: pairs(o.env, "--env") } : {}),
            ...(d.network ? { network: d.network } : {}),
            // as the source has them: under another variable's name or as files where it does
            ...(Array.isArray(d.secret_bindings) && d.secret_bindings.length ? { secrets: d.secret_bindings } : Array.isArray(d.secrets) && d.secrets.length ? { secrets: d.secrets } : {}),
            ...(Array.isArray(d.public_ports) && d.public_ports.length ? { public_ports: d.public_ports } : {}),
            // a copy of a private sandbox is private too
            ...(d.private ? { private: true } : {}),
          },
          headers: { "idempotency-key": `fork-${snap.name}-${n}` },
        });
        copies.push(copy);
        if (!g().json) process.stdout.write(`${n}  ${copy.id}\n`);
      }
      if (g().json) return printJson({ source: source.id, snapshot: snap.name, copies: copies.map((c) => ({ id: c.id, name: c.labels?.[NAME_LABEL] })) });
      process.stderr.write(
        dim(`${count === 1 ? "A copy" : `${count} copies`} of ${nameOrId} in ${((performance.now() - t0) / 1000).toFixed(1)} s, from snapshot ${snap.name} (kept: it can start more with fibre create --snapshot ${snap.name}; delete it with fibre snapshot delete once the copies are gone).`) + "\n",
      );
    });
}
