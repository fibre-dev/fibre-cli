import { Command } from "commander";
import { spawn } from "node:child_process";
import { Sandbox, type Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT, client, seconds, type GlobalOptions } from "../context.js";
import { startAndStream } from "../stream.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printFields, printJson, printTable, relative, yellow } from "../output.js";

/** Open an address in the system's browser; quietly does nothing where there is none. */
export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] :
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] :
    ["xdg-open", [url]];
  try {
    spawn(cmd, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // no browser here (a server, a container): the address is printed anyway
  }
}

interface PortView {
  public_ports: number[];
  port_urls: Record<string, string>;
  /** true: its addresses open only with a share link */
  private?: boolean;
}

/** Add `port` to the sandbox's published ports (or take it off); the port's public address, and whether the sandbox is private. */
async function publishPort(fibre: Fibre, sid: string, port: number, open: boolean): Promise<{ url: string; private: boolean }> {
  const now = await fibre.json<PortView>("GET", `/v1/sandboxes/${sid}`);
  const listed = (now.public_ports ?? []).includes(port);
  if (open && listed) return { url: now.port_urls[String(port)], private: !!now.private };
  if (!open && !listed) return { url: "", private: !!now.private };
  const ports = open ? [...(now.public_ports ?? []), port] : now.public_ports.filter((p) => p !== port);
  const after = await fibre.json<PortView>("PATCH", `/v1/sandboxes/${sid}`, { body: { public_ports: ports } });
  return { url: after.port_urls[String(port)] ?? "", private: !!after.private };
}

interface Link {
  id: string;
  port: number | null;
  note: string | null;
  expires_at: string;
  last_used_at: string | null;
  created_at: string;
}
interface NewLink extends Link {
  token: string;
  url: string;
  private: boolean;
}

const portOf = (port: string): number => {
  const n = Number(port);
  if (!/^\d{1,5}$/.test(port) || n < 1 || n > 65535) throw new CliError(`"${port}" is not a port: write a number such as 3000`, EXIT.usage);
  return n;
};
const privateNote = (name: string) => dim(`${name} is private: this address opens with a link. Make one with: fibre share ${name}`) + "\n";

/** Waits until something listens on a port in the sandbox: the kernel's socket tables, any image (research/dx/60-). */
const WAIT_PORT = `p=\$(printf '%04X' "\$1"); end=\$(( \$(date +%s) + \$2 ))
while :; do
  if grep -Eq "^ *[0-9]+: [0-9A-F]+:\$p [0-9A-F]+:0000 0A" /proc/net/tcp /proc/net/tcp6 2>/dev/null; then exit 0; fi
  [ "\$(date +%s)" -ge "\$end" ] && exit 124
  sleep 0.2
done`;

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("wait-port")
    .description("Wait until a program in the sandbox listens on a port (on any address): after starting a server, before using it")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<port>", "the port, such as 3000")
    .option("--timeout <duration>", "give up after this long (30s)", "30s")
    .addHelpText("after", "\nExample:\n  fibre exec my-app --detach --keep -- npm run dev\n  fibre wait-port my-app 5173 && fibre open my-app 5173\n")
    .action(async (id: string, port: string, o) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      const n = portOf(port);
      const limit = seconds(o.timeout);
      const t0 = Date.now();
      const end = await startAndStream(fibre, sid, { command: ["sh", "-c", WAIT_PORT, "fibre-wait-port", String(n), String(limit)] }, { out: () => {}, err: () => {} });
      const took = ((Date.now() - t0) / 1000).toFixed(1);
      if (end.exit_code === 124) throw new CliError(`Nothing listens on port ${n} in ${id} after ${o.timeout}`, EXIT.failed, "timeout");
      if (end.exit_code !== 0) throw new CliError(`Waiting for port ${n} failed (exit ${end.exit_code})`, EXIT.failed);
      if (g().json) return printJson({ id: sid, port: n, listening: true, seconds: Number(took) });
      process.stderr.write(dim(`port ${n} of ${id} is listening (${took} s)`) + "\n");
    });

  program
    .command("url")
    .description("Print a sandbox's public HTTPS address; with a port, publish that port at its own address and print it")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[port]", "a port inside the sandbox, such as 3000 (5173 for Vite): published at its own address")
    .option("--close", "take the port's address down again (the port stays reachable with fibre port-forward)")
    .addHelpText(
      "after",
      `
Examples:
  fibre url my-app                 the address of its exposed port
  fibre url my-app 3000            publish port 3000 and print its address
  fibre url my-app 3000 --close    take that address down`,
    )
    .action(async (id: string, port: string | undefined, o) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      if (port === undefined) {
        if (o.close) throw new CliError("--close needs a port: fibre url <sandbox> <port> --close", EXIT.usage);
        const sbx = await Sandbox.get(sid, fibre);
        const isPrivate = !!(sbx.data as any).private;
        if (g().json) return printJson({ id: sbx.id, url: sbx.url, hostname: sbx.hostname, private: isPrivate });
        process.stdout.write(sbx.url + "\n");
        if (isPrivate) process.stderr.write(privateNote(id));
        return;
      }
      const n = portOf(port);
      const { url, private: isPrivate } = await publishPort(fibre, sid, n, !o.close);
      if (g().json) return printJson({ id: sid, port: n, url: o.close ? null : url, published: !o.close, private: isPrivate });
      process.stdout.write(o.close ? `port ${n} of ${id} has no public address now\n` : `${url}\n`);
      if (isPrivate && !o.close) process.stderr.write(privateNote(id));
    });

  program
    .command("open")
    .description("Open a sandbox's public address in your browser (a visit wakes it); with a port, that port's (published if needed). A private sandbox opens with a one-hour link made for you")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[port]", "a port inside the sandbox, such as 3000")
    .action(async (id: string, port: string | undefined) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      let url: string;
      let isPrivate: boolean;
      const n = port === undefined ? undefined : portOf(port);
      if (n === undefined) {
        const sbx = await Sandbox.get(sid, fibre);
        url = sbx.url;
        isPrivate = !!(sbx.data as any).private;
      } else ({ url, private: isPrivate } = await publishPort(fibre, sid, n, true));
      if (isPrivate) {
        // your own way in: a link that works for an hour
        url = (await fibre.json<NewLink>("POST", `/v1/sandboxes/${sid}/links`, { body: { port: n, expires_in_sec: 3600, note: "fibre open" } })).url;
        if (!g().json) process.stderr.write(dim(`${id} is private: opened with a link that works for one hour`) + "\n");
      }
      openInBrowser(url);
      g().json ? printJson({ url, private: isPrivate }) : process.stdout.write(`${url}\n`);
    });

  program
    .command("share")
    .description("Make a link that opens a private sandbox's address for whoever you send it to; list the links, or revoke one")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[port]", "only this port's address, such as 3000 (left out: every address of the sandbox)")
    .option("--expires <duration>", "how long the link works, such as 1h or 7d (24h if left out, a year at most)")
    .option("--note <text>", "who or what it is for, shown in --list")
    .option("--list", "the sandbox's live links: what each opens, until when, when it was last used (never the link itself)")
    .option("--revoke <id>", "stop a link working (its ID from --list)")
    .option("--open", "also open the link in your browser")
    .addHelpText(
      "after",
      `
Examples:
  fibre update my-app --private           only links open it from now on
  fibre share my-app                      a link to send: works for 24 hours, in a browser or with curl
  fibre share my-app 3000 --expires 1h    port 3000 only, for an hour
  fibre share my-app --note "for Sam"     say who it is for
  fibre share my-app --list               the live links
  fibre share my-app --revoke <id>        stop one working

A program sends the link's token in the x-fibre-link header instead of the address:
  curl -H "x-fibre-link: <token>" https://<address>/api`,
    )
    .action(async (id: string, port: string | undefined, o) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      if (o.list || o.revoke) {
        if (port !== undefined || o.expires !== undefined || o.note !== undefined) throw new CliError(`--${o.list ? "list" : "revoke"} goes alone: fibre share ${id} --${o.list ? "list" : "revoke <id>"}`, EXIT.usage);
      }
      if (o.revoke) {
        await fibre.fetch("DELETE", `/v1/sandboxes/${sid}/links/${encodeURIComponent(o.revoke)}`);
        return g().json ? printJson({ id: sid, link: o.revoke, revoked: true }) : void process.stdout.write(`link ${o.revoke} of ${id} is revoked: it opens nothing from now on\n`);
      }
      if (o.list) {
        const r = await fibre.json<{ private: boolean; links: Link[] }>("GET", `/v1/sandboxes/${sid}/links`);
        if (g().json) return printJson(r);
        if (!r.links.length) process.stdout.write(`No live links. Make one with: fibre share ${id}\n`);
        else {
          printTable(
            ["ID", "OPENS", "WORKS UNTIL", "LAST USED", "NOTE"],
            r.links.map((l) => [l.id, l.port === null ? "every address" : `port ${l.port}`, relative(l.expires_at), l.last_used_at ? relative(l.last_used_at) : "never", l.note ?? ""]),
          );
        }
        if (!r.private) process.stderr.write(yellow(`${id} is public: anybody with its address reaches it, link or not. Keep it to links with: fibre update ${id} --private`) + "\n");
        return;
      }
      const n = port === undefined ? undefined : portOf(port);
      const now = await fibre.json<PortView>("GET", `/v1/sandboxes/${sid}`);
      if (n !== undefined && !(now.public_ports ?? []).includes(n)) {
        // giving a port an address is safe on a private sandbox; on a public one it opens the port to everybody, so that is asked for by name
        if (!now.private) throw new CliError(`port ${n} of ${id} has no address yet, and ${id} is public. Make it private first (fibre update ${id} --private), or publish the port for everybody with: fibre url ${id} ${n}`, EXIT.usage);
        await fibre.json<PortView>("PATCH", `/v1/sandboxes/${sid}`, { body: { public_ports: [...(now.public_ports ?? []), n] } });
      }
      const link = await fibre.json<NewLink>("POST", `/v1/sandboxes/${sid}/links`, {
        body: { port: n, expires_in_sec: o.expires !== undefined ? seconds(o.expires) : undefined, note: o.note },
      });
      if (o.open) openInBrowser(link.url);
      if (g().json) return printJson(link);
      process.stdout.write(`${link.url}\n`);
      process.stderr.write(dim(`Opens ${n === undefined ? `${id}'s addresses` : `port ${n} of ${id}`} for anybody who has it, until ${new Date(link.expires_at).toLocaleString()}. Stop it with: fibre share ${id} --revoke ${link.id}`) + "\n");
      if (!link.private) process.stderr.write(yellow(`${id} is public: anybody with its address reaches it, link or not. Keep it to links with: fibre update ${id} --private`) + "\n");
    });

  program
    .command("embed")
    .description("A link for your web app's <iframe>: the sandbox's terminal, desktop, browser or app, framed only by the sites you name")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[view]", "terminal, desktop, browser or preview (the app at its address)", "terminal")
    .option("--origin <sites>", "the sites that may frame it, comma-separated, such as https://app.example.com (http://localhost:3000 while developing)")
    .option("--expires <duration>", "how long the link works, such as 30m or 8h (1h if left out, a day at most)")
    .option("--read-only", "watch only: the desktop or browser takes no keys, pointer or clipboard")
    .option("--port <port>", "preview: one published port's address")
    .option("--revoke", "revoke every embed link of the sandbox: pages stop, connections close")
    .addHelpText(
      "after",
      `
Examples:
  fibre embed my-app terminal --origin https://app.example.com            a shell in your page
  fibre embed my-app desktop --origin https://app.example.com --read-only  watch the agent's desktop
  fibre embed my-app preview --origin http://localhost:3000 --port 5173    the app it builds, while developing
  fibre embed my-app --revoke                                              end them all

Your server asks for the link (your key stays there) and your page shows it:
  <iframe src="<the link>" style="width:100%;height:480px;border:0"></iframe>`,
    )
    .action(async (id: string, view: string, o) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      if (o.revoke) {
        const r = await fibre.json<{ revoked: number }>("DELETE", `/v1/sandboxes/${sid}/embed`);
        return g().json ? printJson({ id: sid, revoked: r.revoked }) : void process.stdout.write(`${r.revoked} embed link(s) of ${id} revoked\n`);
      }
      if (!["terminal", "desktop", "browser", "preview"].includes(view)) throw new CliError(`"${view}" is not a view: terminal, desktop, browser or preview`, EXIT.usage);
      const origins = String(o.origin ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!origins.length) throw new CliError(`name the sites that may frame it: fibre embed ${id} ${view} --origin https://app.example.com`, EXIT.usage);
      const link = await fibre.json<{ url: string; expires_at: string | null; read_only: boolean }>("POST", `/v1/sandboxes/${sid}/embed`, {
        body: { view, origins, expires_in_sec: o.expires !== undefined ? seconds(o.expires) : undefined, read_only: o.readOnly ? true : undefined, port: o.port !== undefined ? portOf(String(o.port)) : undefined },
        timeout: 120,
      });
      if (g().json) return printJson(link);
      process.stdout.write(`${link.url}\n`);
      process.stderr.write(dim(`For an <iframe> on ${origins.join(", ")}${link.read_only ? ", watch only" : ""}${link.expires_at ? `, until ${new Date(link.expires_at).toLocaleString()}` : ""}. End it with: fibre embed ${id} --revoke`) + "\n");
    });

  program
    .command("browser")
    .description("Start a sandbox's browser and print its links: one for your code, one to watch it")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--ttl <duration>", "how long the links work (1h if left out)")
    .option("--watch", "also open the live view in your browser")
    .action(async (id: string, o) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      const links = await sbx.browser({ ttl: o.ttl !== undefined ? seconds(o.ttl) : undefined });
      if (o.watch) openInBrowser(links.liveViewUrl);
      if (g().json) return printJson({ cdp_url: links.cdpUrl, live_view_url: links.liveViewUrl, expires_at: links.expiresAt });
      printFields([
        ["live view", links.liveViewUrl],
        ["cdp url", links.cdpUrl],
        ["works until", links.expiresAt.toISOString()],
      ]);
      process.stderr.write(yellow("Keep the cdp url private: whoever has it controls the browser.\n"));
    });

  program
    .command("desktop")
    .description("Print a single-use link to a sandbox's desktop (a sandbox created with --needs desktop)")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--watch", "open it in your browser now")
    .action(async (id: string, o) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      const link = await sbx.desktop();
      if (o.watch) openInBrowser(link.url);
      if (g().json) return printJson({ url: link.url, expires_in: link.expiresIn });
      process.stdout.write(`${link.url}\n`);
      process.stderr.write(dim(`Works once; expires in ${link.expiresIn}s if not opened.\n`));
    });
}
