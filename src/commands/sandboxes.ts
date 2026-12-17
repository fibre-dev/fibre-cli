import { Command, Option } from "commander";
import { Sandbox, type SandboxCreateOptions } from "@fibre-dev/sdk";
import { client, collect, list, pairs, seconds, type GlobalOptions } from "../context.js";
import { bold, dim, printFields, printJson, printTable, relative, status } from "../output.js";
import { openShell } from "./shell.js";

/** The options that describe a new sandbox, shared by `create` and `run`. */
export function withCreateOptions(cmd: Command): Command {
  return cmd
    .addOption(new Option("--size <size>", "how much machine: xsmall, small, medium, large or xlarge (small if left out)").choices(["xsmall", "small", "medium", "large", "xlarge"]))
    .option("--image <image>", "the image to start from (Fibre's default image if left out)")
    .addOption(new Option("--runtime <runtime>", "standard, or vm for a full virtual machine, the fastest for package installs, builds and test suites (Fibre picks if left out)").choices(["standard", "vm"]))
    .option("--needs <list>", "what it must be able to do, comma-separated: docker, fuse, cgroups, loop, iptables, browser, desktop", list)
    .option("--snapshot <name>", "start from this snapshot, already running where it was")
    .option("--label <key=value>", "a label to find it again (repeat for more)", collect)
    .option("--env <KEY=VALUE>", "an environment variable for every command (repeat for more)", collect)
    .option("--secret <NAME>", "a stored secret every command in it gets as an environment variable (repeat for more; to give it to one command only, use fibre exec --secret)", collect)
    .option("--lifetime <duration>", "delete it automatically after this long, such as 2h or 30d (left out, it is kept until you delete it)")
    .option("--idle-timeout <duration>", "quiet time before it sleeps, such as 2m (5m if left out; 0 never sleeps)")
    .option("--port <port>", "the port its public URL serves", (v) => Number(v))
    .option("--allow <hosts>", "the only hosts it may reach, comma-separated (such as pypi.org,*.github.com)", list)
    .option("--no-network", "no network access at all")
    .option("--process-ready", "count it as ready as soon as it runs (for your own image that serves nothing)");
}

export function createOptionsFrom(o: any): SandboxCreateOptions {
  const network = o.network === false ? { block: true } : o.allow ? { allow: o.allow } : undefined;
  return {
    size: o.size,
    image: o.image,
    runtime: o.runtime,
    needs: o.needs,
    snapshot: o.snapshot,
    labels: pairs(o.label, "--label"),
    env: pairs(o.env, "--env"),
    secrets: o.secret,
    lifetime: o.lifetime !== undefined ? seconds(o.lifetime) : undefined,
    idleTimeout: o.idleTimeout !== undefined ? seconds(o.idleTimeout) : undefined,
    exposedPort: o.port,
    network,
    ready: o.processReady ? "process" : undefined,
  } as SandboxCreateOptions;
}

const sizeOf = (d: any) => `${d.cpu_cores} vCPU, ${Math.round(d.memory_mb / 1024)} GB`;
const labelsOf = (l: Record<string, string> | undefined) => Object.entries(l ?? {}).map(([k, v]) => `${k}=${v}`).join(",");

export function printSandbox(d: any): void {
  printFields([
    ["id", bold(d.id)],
    ["status", status(d.status)],
    ["runtime", d.runtime + (d.runtime_reason && d.runtime_reason !== "default" ? dim(` (${d.runtime_reason})`) : "")],
    ["size", `${sizeOf(d)}, ${d.disk_gb} GB disk`],
    ["image", d.image],
    ["url", d.url],
    ["labels", labelsOf(d.labels)],
    ["sleeps after", d.idle_timeout_sec === 0 ? "never" : `${d.idle_timeout_sec}s idle`],
    ["deleted", d.expires_at ? `${relative(d.expires_at)} (${d.expires_at})` : dim("when you delete it (no lifetime)")],
  ]);
}

export function register(program: Command, g: () => GlobalOptions): void {
  withCreateOptions(
    program.command("create").description("Start a sandbox and print its ID").option("--shell", "open a shell in it once it is running"),
  ).action(async (o) => {
    const fibre = client(g());
    const sbx = await Sandbox.create(createOptionsFrom(o), fibre);
    if (g().json) printJson(sbx.data);
    else if (o.shell) process.stderr.write(`${dim("sandbox")} ${bold(sbx.id)}\n`);
    else printSandbox(sbx.data);
    if (o.shell) process.exitCode = await openShell(fibre, sbx.id);
  });

  program
    .command("list")
    .alias("ls")
    .description("List your sandboxes, newest first")
    .option("--label <key=value>", "only sandboxes with this label (repeat to narrow)", collect)
    .option("--limit <n>", "at most this many", (v) => Number(v), 100)
    .action(async (o) => {
      const fibre = client(g());
      const rows: any[] = [];
      for await (const s of Sandbox.list({ labels: pairs(o.label, "--label") }, fibre)) {
        rows.push(s.data);
        if (rows.length >= o.limit) break;
      }
      if (g().json) return printJson(rows);
      if (!rows.length) return void process.stdout.write("No sandboxes. Start one with `fibre create`.\n");
      printTable(
        ["ID", "STATUS", "RUNTIME", "SIZE", "LABELS", "DELETED"],
        rows.map((d) => [d.id, status(d.status), d.runtime, sizeOf(d), labelsOf(d.labels), d.expires_at ? relative(d.expires_at) : "-"]),
      );
    });

  program
    .command("get")
    .description("Show one sandbox (reading it does not wake it)")
    .argument("<id>", "the sandbox's ID")
    .action(async (id) => {
      const sbx = await Sandbox.get(id, client(g()));
      g().json ? printJson(sbx.data) : printSandbox(sbx.data);
    });

  program
    .command("update")
    .description("Change a sandbox's lifetime, idle timeout or labels")
    .argument("<id>", "the sandbox's ID")
    .option("--lifetime <duration>", "a new lifetime, counted from now, such as 2h or 30d")
    .option("--no-lifetime", "remove its lifetime: kept until you delete it")
    .option("--idle-timeout <duration>", "quiet time before it sleeps (0 never sleeps)")
    .option("--label <key=value>", "replaces all its labels (repeat for more)", collect)
    .action(async (id, o) => {
      const sbx = await Sandbox.get(id, client(g()));
      await sbx.update({
        lifetime: o.lifetime === false ? null : o.lifetime !== undefined ? seconds(o.lifetime) : undefined,
        idleTimeout: o.idleTimeout !== undefined ? seconds(o.idleTimeout) : undefined,
        labels: pairs(o.label, "--label"),
      });
      g().json ? printJson(sbx.data) : printSandbox(sbx.data);
    });

  program
    .command("delete")
    .alias("rm")
    .description("Delete sandboxes, with their files and memory (this cannot be undone)")
    .argument("<ids...>", "the sandboxes' IDs")
    .action(async (ids: string[]) => {
      const fibre = client(g());
      const done: string[] = [];
      for (const id of ids) {
        await (await Sandbox.get(id, fibre)).delete();
        done.push(id);
        if (!g().json) process.stdout.write(`deleted ${id}\n`);
      }
      if (g().json) printJson({ deleted: done });
    });
}
