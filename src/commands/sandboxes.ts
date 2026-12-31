import { Command, Option } from "commander";
import { Sandbox, type Fibre, type SandboxCreateOptions } from "@fibre-dev/sdk";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { CliError, EXIT, client, collect, list, pairs, seconds, type GlobalOptions } from "../context.js";
import { NAME_LABEL, SANDBOX_ARG, freeName, sandboxId } from "../names.js";
import { bold, dim, printFields, printJson, printTable, relative, status } from "../output.js";
import { openShell } from "./shell.js";
import { createProject } from "./init.js";
import { CONFIG_FILE, findProject } from "../project.js";
import { sshShell } from "./ssh.js";

/** The options that describe a new sandbox, shared by `create` and `run`. */
export function withCreateOptions(cmd: Command): Command {
  return cmd
    .option("--name <name>", "a name to use instead of its ID, such as my-app")
    .addOption(new Option("--size <size>", "how much machine: xsmall, small, medium, large or xlarge (small if left out)").choices(["xsmall", "small", "medium", "large", "xlarge"]))
    .option("--image <image>", "the image to start from (Fibre's default image if left out)")
    .addOption(new Option("--runtime <runtime>", "standard, or vm for a full virtual machine, the fastest for package installs, builds and test suites (Fibre picks if left out)").choices(["standard", "vm"]))
    .option("--needs <list>", "what it must be able to do, comma-separated: docker, fuse, cgroups, loop, iptables, browser, desktop", list)
    .option("--snapshot <name>", "start from this snapshot, already running where it was")
    .option("--label <key=value>", "a label to find it again (repeat for more)", collect)
    .option("--env <KEY=VALUE>", "an environment variable for every command (repeat for more)", collect)
    .option("--secret <NAME>", "a stored secret every command in it gets as a variable of that name, or VAR=NAME to give it under another variable's name (repeat for more; for one command only, use fibre exec --secret)", collect)
    .option("--secret-file <PATH=NAME>", "a stored secret as a file at this absolute path, readable by the sandbox's user alone: an SSH key, a .npmrc (repeat for more)", collect)
    .option("--lifetime <duration>", "delete it automatically after this long, such as 2h or 30d (left out, it is kept until you delete it)")
    .option("--idle-timeout <duration>", "quiet time before it sleeps, such as 2m (5m if left out; 0 never sleeps)")
    .option("--port <port>", "the port its public URL serves", (v) => Number(v))
    .option("--private", "its addresses open only with a link you hand out (fibre share), not for everybody who has them")
    .option("--before-sleep <command>", "a command it runs before it sleeps when idle, with 10 seconds to finish (fibre logs <sandbox> before-sleep)")
    .option("--after-wake <command>", "a command it runs in the background each time it wakes (fibre logs <sandbox> after-wake)")
    .option("--allow <hosts>", "the only hosts it may reach, comma-separated (such as pypi.org,*.github.com)", list)
    .option("--no-network", "no network access at all")
    .option("--process-ready", "count it as ready as soon as it runs (for your own image that serves nothing)");
}

/** `--secret NAME`, `--secret VAR=NAME` and `--secret-file /path=NAME` as the API takes them. */
export function secretBindings(secrets: string[] | undefined, files: string[] | undefined): (string | { secret: string; env?: string; file?: string })[] | undefined {
  const out: (string | { secret: string; env?: string; file?: string })[] = [];
  for (const s of secrets ?? []) {
    const eq = s.indexOf("=");
    if (eq < 0) out.push(s);
    else if (eq === 0 || eq === s.length - 1) throw new CliError(`--secret ${s}: write NAME, or VAR=NAME to give the secret NAME as the variable VAR.`, EXIT.usage);
    else out.push({ secret: s.slice(eq + 1), env: s.slice(0, eq) });
  }
  for (const f of files ?? []) {
    const eq = f.lastIndexOf("=");
    if (eq <= 0 || eq === f.length - 1 || !f.startsWith("/")) throw new CliError(`--secret-file ${f}: write /absolute/path=NAME, such as /home/user/.ssh/id_ed25519=DEPLOY_KEY.`, EXIT.usage);
    out.push({ secret: f.slice(eq + 1), file: f.slice(0, eq) });
  }
  return out.length ? out : undefined;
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
    secrets: secretBindings(o.secret, o.secretFile),
    lifetime: o.lifetime !== undefined ? seconds(o.lifetime) : undefined,
    idleTimeout: o.idleTimeout !== undefined ? seconds(o.idleTimeout) : undefined,
    exposedPort: o.port,
    network,
    ready: o.processReady ? "process" : undefined,
  } as SandboxCreateOptions;
}

/** `--before-sleep` and `--after-wake` as the API's `hooks`; undefined when neither is given. */
export function hooksFrom(o: any): { before_sleep?: string; after_wake?: string } | undefined {
  const h = { ...(o.beforeSleep ? { before_sleep: o.beforeSleep } : {}), ...(o.afterWake ? { after_wake: o.afterWake } : {}) };
  return Object.keys(h).length ? h : undefined;
}

/** Create a sandbox from the options, with its name kept as a label. */
export async function createNamed(o: any, fibre: Fibre): Promise<Sandbox> {
  const options = createOptionsFrom(o);
  if (o.name !== undefined) options.labels = { ...options.labels, [NAME_LABEL]: await freeName(fibre, o.name) };
  const hooks = hooksFrom(o);
  if (!o.private && !o.ports?.length && !hooks) return Sandbox.create(options, fibre);
  // private from its first second, or with more ports: the fields go in the create itself
  const data = await fibre.json<any>("POST", "/v1/sandboxes", {
    body: {
      image: options.image, size: options.size, runtime: options.runtime, needs: options.needs, env_vars: options.env, secrets: options.secrets,
      labels: options.labels, idle_timeout_sec: options.idleTimeout, lifetime_sec: options.lifetime, exposed_port: options.exposedPort,
      snapshot: options.snapshot, network: options.network, ready: options.ready, private: !!o.private,
      ...(o.ports?.length ? { public_ports: o.ports } : {}),
      ...(hooks ? { hooks } : {}),
    },
    headers: { "idempotency-key": randomUUID() },
    retry: "transient",
    timeout: 300,
  });
  return new Sandbox(fibre, data);
}

const sizeOf = (d: any) => `${d.cpu_cores} vCPU, ${Math.round(d.memory_mb / 1024)} GB`;
const labelsOf = (l: Record<string, string> | undefined) => Object.entries(l ?? {}).filter(([k]) => k !== NAME_LABEL).map(([k, v]) => `${k}=${v}`).join(",");

export function printSandbox(d: any): void {
  printFields([
    ["name", d.labels?.[NAME_LABEL] && bold(d.labels[NAME_LABEL])],
    ["id", bold(d.id)],
    ["status", status(d.status)],
    ["runtime", d.runtime + (d.runtime_reason && d.runtime_reason !== "default" ? dim(` (${d.runtime_reason})`) : "")],
    ["size", `${sizeOf(d)}, ${d.disk_gb} GB disk`],
    ["image", d.image],
    ["url", d.private ? `${d.url}  ${dim("private: opens with a link (fibre share)")}` : d.url],
    ["labels", labelsOf(d.labels)],
    ["sleeps after", d.idle_timeout_sec === 0 ? "never" : `${d.idle_timeout_sec}s idle`],
    ["before sleep", d.hooks?.before_sleep],
    ["after wake", d.hooks?.after_wake],
    ["deleted", d.expires_at ? `${relative(d.expires_at)} (${d.expires_at})` : dim("when you delete it (no lifetime)")],
  ]);
}

/** What a resize did, in words (the API's `resize.applied`). */
function resizeNote(id: string, size: string, applied?: string): string {
  switch (applied) {
    case "live": return `${id} is ${size} now; its programs kept running`;
    case "at_wake": return `${id} becomes ${size} when it next wakes`;
    case "next_start": return `${id} becomes ${size} when it next starts (fibre update ${id} --size ${size} --restart restarts it now)`;
    case "restarted": return `${id} restarted as ${size}, with its files`;
    case "unchanged": return `${id} is already ${size}`;
    default: return `${id}: ${size}`;
  }
}

/** A yes or no from the terminal; anything but y or yes is no. */
function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (a) => {
      rl.close();
      resolve(/^y(es)?$/i.test(a.trim()));
    });
  });
}

export function register(program: Command, g: () => GlobalOptions): void {
  withCreateOptions(
    program
      .command("create")
      .description(`Start a sandbox and print its ID; in a folder with a ${CONFIG_FILE} (or a devcontainer.json), the sandbox it describes, with the folder's files, setup and start command`)
      .option("--shell", "open a shell in it once it is running")
      .option("--no-config", `ignore ${CONFIG_FILE} and devcontainer.json here`),
  ).action(async (o, cmd: Command) => {
    const fibre = client(g());
    const found = o.config === false ? null : findProject();
    if (found) {
      if (o.shell) throw new CliError(`--shell does not go with ${found.file}: run fibre shell <name> after`, EXIT.usage);
      return createProject(fibre, g(), found, o, (k) => cmd.getOptionValueSource(k) === "cli", createNamed);
    }
    const sbx = await createNamed(o, fibre);
    if (g().json) printJson(sbx.data);
    else if (o.shell) process.stderr.write(`${dim("sandbox")} ${bold(sbx.id)}\n`);
    else printSandbox(sbx.data);
    if (o.shell) process.exitCode = (await sshShell(fibre, sbx.id)) ?? (await openShell(fibre, sbx.id));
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
        ["NAME", "ID", "STATUS", "RUNTIME", "SIZE", "LABELS", "DELETED"],
        rows.map((d) => [d.labels?.[NAME_LABEL] ?? "-", d.id, status(d.status), d.runtime, sizeOf(d), labelsOf(d.labels), d.expires_at ? relative(d.expires_at) : "-"]),
      );
    });

  program
    .command("get")
    .description("Show one sandbox (reading it does not wake it)")
    .argument("<sandbox>", SANDBOX_ARG)
    .action(async (id) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      g().json ? printJson(sbx.data) : printSandbox(sbx.data);
    });

  program
    .command("update")
    .description("Change a sandbox's size, name, lifetime, idle timeout, labels or hooks, or make its addresses private or public")
    .argument("<sandbox>", SANDBOX_ARG)
    .addOption(new Option("--size <size>", "a new size: on standard at once, programs kept; asleep, when it wakes; a running vm when it restarts").choices(["xsmall", "small", "medium", "large", "xlarge"]))
    .option("--restart", "with --size: a running vm restarts now to take it (its files are kept, running programs stop)")
    .option("--name <name>", "a new name")
    .option("--lifetime <duration>", "a new lifetime, counted from now, such as 2h or 30d")
    .option("--no-lifetime", "remove its lifetime: kept until you delete it")
    .option("--idle-timeout <duration>", "quiet time before it sleeps (0 never sleeps)")
    .option("--label <key=value>", "replaces all its labels except its name (repeat for more)", collect)
    .option("--private", "its addresses open only with a link you hand out (fibre share)")
    .option("--public", "its addresses answer anybody who has them again")
    .option("--before-sleep <command>", "a command it runs before it sleeps when idle (\"\" removes it)")
    .option("--after-wake <command>", "a command it runs in the background each time it wakes (\"\" removes it)")
    .action(async (id, o) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      if (o.restart && !o.size) throw new CliError("--restart goes with --size", EXIT.usage);
      if (o.private && o.public) throw new CliError("--private or --public, not both", EXIT.usage);
      if (o.private || o.public) {
        await fibre.json<any>("PATCH", `/v1/sandboxes/${sbx.id}`, { body: { private: !!o.private } });
        await sbx.refresh();
        if (!g().json) {
          process.stderr.write(dim(o.private ? `${id} is private now: its addresses open only with a link. Make one with: fibre share ${id}` : `${id} is public now: its addresses answer anybody who has them`) + "\n");
        }
      }
      if (o.beforeSleep !== undefined || o.afterWake !== undefined) {
        const hooks = {
          ...(o.beforeSleep !== undefined ? { before_sleep: o.beforeSleep || null } : {}),
          ...(o.afterWake !== undefined ? { after_wake: o.afterWake || null } : {}),
        };
        await fibre.json<any>("PATCH", `/v1/sandboxes/${sbx.id}`, { body: { hooks } });
        await sbx.refresh();
      }
      if (o.size) {
        let r = await fibre.json<any>("PATCH", `/v1/sandboxes/${sbx.id}`, { body: { size: o.size, ...(o.restart ? { restart: true } : {}) } });
        if (r.resize?.applied === "next_start" && !g().json && process.stdin.isTTY && process.stdout.isTTY) {
          const yes = await askYesNo(`${id} is a running vm: its CPUs and memory change when it restarts. Restart it now? Its files are kept, running programs stop. [y/N] `);
          if (yes) r = await fibre.json<any>("PATCH", `/v1/sandboxes/${sbx.id}`, { body: { size: o.size, restart: true } });
        }
        await sbx.refresh();
        if (!g().json) process.stderr.write(dim(resizeNote(id, o.size, r.resize?.applied)) + "\n");
      }
      if (o.name === undefined && o.label === undefined && o.lifetime === undefined && o.idleTimeout === undefined) {
        return g().json ? printJson(sbx.data) : printSandbox(sbx.data);
      }
      // labels are replaced as a whole: a name it has stays, unless --name or --label name=… gives another
      let labels = pairs(o.label, "--label");
      const name = o.name !== undefined ? await freeName(fibre, o.name, sbx.id) : (labels?.[NAME_LABEL] ?? sbx.labels[NAME_LABEL]);
      if (name && (labels || o.name !== undefined)) labels = { ...(labels ?? sbx.labels), [NAME_LABEL]: name };
      await sbx.update({
        lifetime: o.lifetime === false ? null : o.lifetime !== undefined ? seconds(o.lifetime) : undefined,
        idleTimeout: o.idleTimeout !== undefined ? seconds(o.idleTimeout) : undefined,
        labels,
      });
      g().json ? printJson(sbx.data) : printSandbox(sbx.data);
    });

  program
    .command("delete")
    .alias("rm")
    .description("Delete sandboxes, with their files and memory (this cannot be undone)")
    .argument("<sandboxes...>", "the sandboxes' names or IDs")
    .action(async (ids: string[]) => {
      const fibre = client(g());
      const done: string[] = [];
      for (const id of ids) {
        const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
        await sbx.delete();
        done.push(sbx.id);
        if (!g().json) process.stdout.write(`deleted ${id}\n`);
      }
      if (g().json) printJson({ deleted: done });
    });
}
