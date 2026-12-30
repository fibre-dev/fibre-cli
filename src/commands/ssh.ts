import { Command } from "commander";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { FibreError, Sandbox, type Fibre } from "@fibre-dev/sdk";
import { configDir } from "../config.js";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { NAME_LABEL, SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, relative } from "../output.js";
import { clipboardBridge } from "../clipboard.js";

/**
 * SSH into a sandbox: the real `ssh`, through fibre's SSH service, with a key this CLI
 * makes and adds to the account the first time, and the service's host key checked against what the API says. So
 * scp, rsync, git, port forwards, VS Code and Cursor all work once `fibre ssh <sandbox> --config` has named the sandbox.
 */
const sshDir = () => join(configDir(), "ssh");
const keyFile = () => join(sshDir(), "id_ed25519");
const knownHosts = () => join(sshDir(), "known_hosts");
const hostsFile = () => join(sshDir(), "config");

interface SshInfo {
  host: string;
  port: number;
  host_key: string | null;
}

function needSsh(tool = "ssh"): void {
  const r = spawnSync(tool, ["-V"], { stdio: "ignore" });
  if (r.error) throw new CliError(`\`${tool}\` was not found. Install OpenSSH (it comes with macOS, Linux and Windows 10 and later).`, EXIT.failed);
}

const fingerprint = (pub: string) => "SHA256:" + createHash("sha256").update(Buffer.from(pub.trim().split(/\s+/)[1] ?? "", "base64")).digest("base64").replace(/=+$/, "");

/** This CLI's own key, made once, and added to the account if it is not there yet. */
async function ensureKey(fibre: Fibre): Promise<void> {
  if (!existsSync(keyFile())) {
    needSsh("ssh-keygen");
    mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
    const r = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `fibre CLI on ${hostname()}`, "-f", keyFile()], { stdio: "inherit" });
    if (r.status !== 0) throw new CliError("ssh-keygen could not make a key.", EXIT.failed);
  }
  const pub = readFileSync(`${keyFile()}.pub`, "utf8").trim();
  const { ssh_keys } = await fibre.json<{ ssh_keys: { fingerprint: string }[] }>("GET", "/v1/ssh-keys");
  if (ssh_keys.some((k) => k.fingerprint === fingerprint(pub))) return;
  try {
    await fibre.json("POST", "/v1/ssh-keys", { body: { name: `CLI on ${hostname().replace(/\.local$/, "")}`.slice(0, 255), public_key: pub } });
  } catch (e) {
    if (!(e instanceof FibreError && e.code === "ssh_key_exists")) throw e;
  }
}

/** Where to connect, with the host key pinned in this CLI's own known_hosts. */
async function connection(fibre: Fibre): Promise<{ info: SshInfo; options: string[] }> {
  const info = await fibre.json<SshInfo>("GET", "/v1/ssh");
  const entry = info.port === 22 ? info.host : `[${info.host}]:${info.port}`;
  if (info.host_key) writeFileSync(knownHosts(), `${entry} ${info.host_key}\n`, { mode: 0o600 });
  return {
    info,
    options: [
      "-i", keyFile(),
      "-o", "IdentitiesOnly=yes",
      "-o", `UserKnownHostsFile=${knownHosts()}`,
      "-o", `StrictHostKeyChecking=${info.host_key ? "yes" : "accept-new"}`,
      "-o", "ServerAliveInterval=30",
      "-p", String(info.port),
    ],
  };
}

/** The sandbox as SSH names it: its name if it has one, else its ID. */
async function sshUser(fibre: Fibre, nameOrId: string): Promise<{ id: string; user: string; alias: string }> {
  const id = await sandboxId(fibre, nameOrId);
  const sbx = await Sandbox.get(id, fibre);
  const name = sbx.labels[NAME_LABEL];
  return { id, user: name ?? id, alias: `${name ?? id}.fibre` };
}

/** A path as SSH's config file needs it: quoted if it has a space (a Windows user name, say). */
const q = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

/** `Host <sandbox>.fibre` in this CLI's file, and that file included from ~/.ssh/config, once. */
function writeHost(alias: string, user: string, info: SshInfo): string[] {
  const block = [
    `Host ${alias}`,
    `  HostName ${info.host}`,
    `  Port ${info.port}`,
    `  User ${user}`,
    `  IdentityFile ${q(keyFile())}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${q(knownHosts())}`,
    "  ServerAliveInterval 30",
    "",
  ].join("\n");
  const old = existsSync(hostsFile()) ? readFileSync(hostsFile(), "utf8") : "";
  const kept = old.split(/(?=^Host )/m).filter((b) => b.trim() && !b.startsWith(`Host ${alias}\n`));
  writeFileSync(hostsFile(), [...kept.map((b) => b.trimEnd() + "\n\n"), block].join(""), { mode: 0o600 });

  const done = [`added ${alias} to ${hostsFile()}`];
  const home = join(homedir(), ".ssh");
  const main = join(home, "config");
  const include = `Include ${q(hostsFile())}`;
  const current = existsSync(main) ? readFileSync(main, "utf8") : "";
  if (!current.split("\n").some((l) => l.trim() === include)) {
    if (existsSync(main) && lstatSync(main).isSymbolicLink()) {
      done.push(`~/.ssh/config is a link, so it was left alone: put this line at its top yourself:\n  ${include}`);
    } else {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      // at the top: an Include after a Host block would belong to that block
      writeFileSync(main, `${include}\n\n${current}`, { mode: 0o600 });
      done.push(`~/.ssh/config now starts with: ${include}`);
    }
  }
  return done;
}

/** `ssh` with this terminal; a signal this CLI gets (a script's kill, a closed terminal) is passed on, so ssh never outlives it. */
function runSsh(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    // a terminal with no TERM would reach the sandbox as "unknown", which tmux and editors refuse
    const env = process.env.TERM ? process.env : { ...process.env, TERM: "xterm-256color" };
    const child = spawn("ssh", args, { stdio: "inherit", env });
    const pass = (sig: NodeJS.Signals) => () => child.kill(sig);
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((sig) => [sig, pass(sig)] as const);
    for (const [sig, h] of handlers) process.on(sig, h);
    const done = () => { for (const [sig, h] of handlers) process.off(sig, h); };
    child.on("error", (e) => { done(); reject(new CliError(`ssh did not start: ${e.message}`, EXIT.failed)); });
    child.on("close", (code, signal) => { done(); resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : EXIT.failed)); });
  });
}

/**
 * `ssh` for an interactive shell, with the clipboard bridge unless `paste` is false: Ctrl+V of an image in an agent
 * inside (Claude Code) reads this computer's clipboard image while the shell is open. Said once on first use, and on
 * the way out when images were sent.
 */
async function runShell(args: string[], paste: boolean): Promise<number> {
  const bridge = paste ? await clipboardBridge(sshDir()) : null;
  if (bridge) {
    const marker = join(sshDir(), "clipboard-notice");
    if (!existsSync(marker)) {
      process.stderr.write(dim("Ctrl+V of an image in an agent inside (Claude Code) reads this computer's clipboard image while the shell is open; never text. --no-paste turns it off.\n"));
      try { writeFileSync(marker, ""); } catch {}
    }
  }
  try {
    // LogLevel=ERROR: a second shell to the same sandbox shares the first one's bridge without a warning
    return await runSsh([...(bridge ? ["-R", bridge.forward] : []), "-o", "LogLevel=ERROR", ...args]);
  } finally {
    bridge?.close();
    const n = bridge?.served() ?? 0;
    if (n) process.stderr.write(dim(`sent ${n} clipboard image${n === 1 ? "" : "s"} to the sandbox\n`));
  }
}

/**
 * A shell through SSH, for `fibre shell` and `fibre create --shell`: on Fibre's default image the SSH server runs in the
 * sandbox's own process tree, so what is started from the shell (tmux, an agent) outlives a long sleep or a fork; the
 * SSH service gives other images a plain shell itself. Null when SSH cannot be used here (no ssh program, or a key that
 * may not add SSH keys): the caller opens the engine's terminal instead.
 */
export async function sshShell(fibre: Fibre, nameOrId: string, paste = true): Promise<number | null> {
  if (spawnSync("ssh", ["-V"], { stdio: "ignore" }).error) return null;
  let target: { user: string; info: SshInfo; options: string[] };
  try {
    const { user } = await sshUser(fibre, nameOrId);
    await ensureKey(fibre);
    const { info, options } = await connection(fibre);
    target = { user, info, options };
  } catch (e) {
    if (e instanceof FibreError) return null;
    throw e;
  }
  return runShell([...target.options, "-t", `${target.user}@${target.info.host}`], paste);
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("ssh")
    .description("SSH into a sandbox: a shell, or one command after --. --config names it <sandbox>.fibre for scp, rsync, git, VS Code and Cursor")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[command...]", "a command to run instead of a shell, after --")
    .option("--config", "add <sandbox>.fibre to your SSH settings instead of connecting")
    .option("--no-paste", "no clipboard bridge: Ctrl+V of an image inside cannot read this computer's clipboard")
    .addHelpText(
      "after",
      `
Examples:
  fibre ssh my-app                       a shell
  fibre ssh my-app -- ls /work           one command
  fibre ssh my-app --config              then: ssh my-app.fibre, scp file my-app.fibre:/work/,
                                         rsync -a ./ my-app.fibre:/work/app, git clone my-app.fibre:/work/repo,
                                         and "my-app.fibre" in VS Code's or Cursor's Remote-SSH`,
    )
    .action(async (nameOrId: string, command: string[], o) => {
      needSsh();
      const fibre = client(g());
      const { user, alias } = await sshUser(fibre, nameOrId);
      await ensureKey(fibre);
      const { info, options } = await connection(fibre);
      if (o.config) {
        const done = writeHost(alias, user, info);
        if (g().json) return printJson({ host: alias, config: hostsFile() });
        for (const line of done) process.stdout.write(`${line}\n`);
        process.stdout.write(`\nConnect with: ssh ${alias}\nIn VS Code or Cursor: Remote-SSH: Connect to Host…, then ${alias}\n`);
        return;
      }
      process.exitCode = command.length
        ? await runSsh([...options, `${user}@${info.host}`, ...command])
        : await runShell([...options, "-t", `${user}@${info.host}`], o.paste !== false);
    });

  program
    .command("port-forward")
    .description("Open a sandbox's port on this computer: fibre port-forward my-app 3000, then http://localhost:3000")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<ports...>", "ports to open: 3000, or local:remote such as 8080:3000")
    .action(async (nameOrId: string, ports: string[]) => {
      needSsh();
      const fibre = client(g());
      const { user } = await sshUser(fibre, nameOrId);
      const pairs = ports.map((p) => {
        const m = /^(?:(\d{1,5}):)?(\d{1,5})$/.exec(p);
        if (!m) throw new CliError(`"${p}" is not a port: write 3000, or local:remote such as 8080:3000`, EXIT.usage);
        return { local: Number(m[1] ?? m[2]), remote: Number(m[2]) };
      });
      await ensureKey(fibre);
      const { info, options } = await connection(fibre);
      for (const p of pairs) process.stderr.write(`http://localhost:${p.local} → ${user}:${p.remote}\n`);
      process.stderr.write(dim("Keep this running; Ctrl+C closes the ports.\n"));
      const forwards = pairs.flatMap((p) => ["-L", `127.0.0.1:${p.local}:127.0.0.1:${p.remote}`]);
      process.exitCode = await runSsh([...options, "-N", "-o", "ExitOnForwardFailure=yes", ...forwards, `${user}@${info.host}`]);
    });

  const key = program.command("ssh-key").description("Your SSH keys, for ssh from a computer without this CLI (fibre ssh adds its own)");

  key
    .command("add")
    .description("Add a public key: fibre ssh-key add ~/.ssh/id_ed25519.pub")
    .argument("<file>", "a .pub file")
    .option("--name <name>", "a name to recognise it by (the key's comment if left out)")
    .action(async (file: string, o) => {
      if (!existsSync(file)) throw new CliError(`${file} does not exist`, EXIT.usage);
      const pub = readFileSync(file, "utf8").trim();
      if (pub.includes("PRIVATE KEY")) throw new CliError(`${file} is a private key: give the .pub file next to it.`, EXIT.usage);
      const name = o.name ?? (pub.split(/\s+/).slice(2).join(" ") || file);
      const r = await client(g()).json<{ ssh_key: any }>("POST", "/v1/ssh-keys", { body: { name, public_key: pub } });
      g().json ? printJson(r.ssh_key) : process.stdout.write(`added ${r.ssh_key.name} (${r.ssh_key.fingerprint})\n`);
    });

  key
    .command("list")
    .alias("ls")
    .description("List your SSH keys")
    .action(async () => {
      const { ssh_keys } = await client(g()).json<{ ssh_keys: any[] }>("GET", "/v1/ssh-keys");
      if (g().json) return printJson(ssh_keys);
      if (!ssh_keys.length) return void process.stdout.write("No SSH keys. `fibre ssh <sandbox>` adds one for this computer.\n");
      printTable(
        ["ID", "NAME", "FINGERPRINT", "LAST USED"],
        ssh_keys.map((k) => [k.id, k.name, k.fingerprint, k.last_used_at ? relative(k.last_used_at) : "never"]),
      );
    });

  key
    .command("remove")
    .alias("rm")
    .description("Remove an SSH key; it stops working at once")
    .argument("<key-id>", "the key's ID (from fibre ssh-key list)")
    .action(async (id: string) => {
      await client(g()).json("DELETE", `/v1/ssh-keys/${encodeURIComponent(id)}`);
      g().json ? printJson({ deleted: true, id }) : process.stdout.write(`removed ${id}\n`);
    });
}
