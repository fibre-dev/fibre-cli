import { Command } from "commander";
import { spawn } from "node:child_process";
import { Sandbox } from "@fibre-dev/sdk";
import { client, seconds, type GlobalOptions } from "../context.js";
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

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("url")
    .description("Print a sandbox's public HTTPS address (it serves the sandbox's exposed port)")
    .argument("<sandbox>", SANDBOX_ARG)
    .action(async (id: string) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      g().json ? printJson({ id: sbx.id, url: sbx.url, hostname: sbx.hostname }) : process.stdout.write(sbx.url + "\n");
    });

  program
    .command("open")
    .description("Open a sandbox's public address in your browser (a visit wakes it)")
    .argument("<sandbox>", SANDBOX_ARG)
    .action(async (id: string) => {
      const fibre = client(g());
      const sbx = await Sandbox.get(await sandboxId(fibre, id), fibre);
      openInBrowser(sbx.url);
      g().json ? printJson({ url: sbx.url }) : process.stdout.write(`${sbx.url}\n`);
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
