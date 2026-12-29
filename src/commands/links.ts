import { Command } from "commander";
import { spawn } from "node:child_process";
import { Sandbox, type Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT, client, seconds, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printFields, printJson, yellow } from "../output.js";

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
}

/** Add `port` to the sandbox's published ports (or take it off); the port's public address. */
async function publishPort(fibre: Fibre, sid: string, port: number, open: boolean): Promise<string> {
  const now = await fibre.json<PortView>("GET", `/v1/sandboxes/${sid}`);
  const listed = (now.public_ports ?? []).includes(port);
  if (open && listed) return now.port_urls[String(port)];
  if (!open && !listed) return "";
  const ports = open ? [...(now.public_ports ?? []), port] : now.public_ports.filter((p) => p !== port);
  const after = await fibre.json<PortView>("PATCH", `/v1/sandboxes/${sid}`, { body: { public_ports: ports } });
  return after.port_urls[String(port)] ?? "";
}

export function register(program: Command, g: () => GlobalOptions): void {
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
        return g().json ? printJson({ id: sbx.id, url: sbx.url, hostname: sbx.hostname }) : void process.stdout.write(sbx.url + "\n");
      }
      const n = Number(port);
      if (!/^\d{1,5}$/.test(port) || n < 1 || n > 65535) throw new CliError(`"${port}" is not a port: write a number such as 3000`, EXIT.usage);
      const url = await publishPort(fibre, sid, n, !o.close);
      if (g().json) return printJson({ id: sid, port: n, url: o.close ? null : url, published: !o.close });
      process.stdout.write(o.close ? `port ${n} of ${id} has no public address now\n` : `${url}\n`);
    });

  program
    .command("open")
    .description("Open a sandbox's public address in your browser (a visit wakes it); with a port, that port's (published if needed)")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[port]", "a port inside the sandbox, such as 3000")
    .action(async (id: string, port: string | undefined) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      let url: string;
      if (port === undefined) url = (await Sandbox.get(sid, fibre)).url;
      else {
        const n = Number(port);
        if (!/^\d{1,5}$/.test(port) || n < 1 || n > 65535) throw new CliError(`"${port}" is not a port: write a number such as 3000`, EXIT.usage);
        url = await publishPort(fibre, sid, n, true);
      }
      openInBrowser(url);
      g().json ? printJson({ url }) : process.stdout.write(`${url}\n`);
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
