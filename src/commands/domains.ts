import { Command } from "commander";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, green, printJson, printTable, yellow } from "../output.js";

/**
 * `fibre domain`: serve a sandbox, or one of its published ports, at your own domain. `add` prints the CNAME record to
 * create; the domain turns active by itself once the record resolves, and the certificate is handled.
 */
interface Domain {
  domain: string;
  port: number | null;
  status: "pending" | "active";
  target: string;
  records: { type: string; name: string; value: string }[];
  /** for a root domain (no CNAME possible): this TXT record proves it is yours */
  verification?: { type: string; name: string; value: string };
  error?: string;
  url: string;
}

export function register(program: Command, g: () => GlobalOptions): void {
  const domain = program
    .command("domain")
    .description("Serve a sandbox at your own domain: add, list, remove")
    .addHelpText(
      "after",
      `
Examples:
  fibre domain add my-app app.example.com            then add the CNAME record it prints
  fibre domain add my-app app.example.com --wait     …and wait until it is active
  fibre domain add my-app api.example.com --port 3000   a published port (fibre url my-app 3000 first)
  fibre domain list my-app
  fibre domain remove my-app app.example.com`,
    );

  domain
    .command("add")
    .description("Add a domain to a sandbox; prints the DNS record to create")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<domain>", "a host name you own, such as app.example.com")
    .option("--port <port>", "a published port of the sandbox (its own address if left out)")
    .option("--wait", "wait until the domain is active (up to 10 minutes)")
    .action(async (id: string, name: string, o: { port?: string; wait?: boolean }) => {
      if (o.port !== undefined && !/^\d+$/.test(o.port)) throw new CliError(`--port is a port number, not "${o.port}"`, EXIT.usage);
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      let d = await fibre.json<Domain>("POST", `/v1/sandboxes/${sid}/domains`, { body: { domain: name, ...(o.port ? { port: Number(o.port) } : {}) } });
      if (!g().json && d.status === "pending") {
        process.stdout.write(`Add this record where ${d.domain}'s DNS is hosted:\n\n`);
        for (const r of d.records) process.stdout.write(`  ${r.type}  ${r.name}  →  ${r.value}\n`);
        process.stdout.write("\n");
        process.stderr.write(dim("Behind a CDN's proxy, set the record to DNS only. A root domain (example.com) needs your DNS provider's CNAME flattening or ALIAS record, and this TXT record:") + "\n");
        if (d.verification) process.stderr.write(dim(`  ${d.verification.type}  ${d.verification.name}  →  ${d.verification.value}`) + "\n");
      }
      if (o.wait && d.status === "pending") {
        const end = Date.now() + 600_000;
        let said = "";
        while (d.status === "pending" && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 10_000));
          d = (await fibre.json<{ domains: Domain[] }>("GET", `/v1/sandboxes/${sid}/domains`)).domains.find((x) => x.domain === d.domain) ?? d;
          if (!g().json && d.error && d.error !== said) process.stderr.write(dim(`waiting: ${d.error}`) + "\n");
          said = d.error ?? "";
        }
        if (d.status === "pending") {
          if (g().json) printJson(d);
          throw new CliError(`${d.domain} is not active yet: ${d.error ?? "its record has not resolved"}. It keeps being checked; see fibre domain list ${id}`, EXIT.failed);
        }
      }
      if (g().json) return printJson(d);
      process.stdout.write(d.status === "active" ? `${green("active")}  ${d.url}\n` : `${yellow("pending")}  ${d.error ?? "checked every minute until the record resolves"}\n`);
    });

  domain
    .command("list")
    .description("A sandbox's domains and their status")
    .argument("<sandbox>", SANDBOX_ARG)
    .action(async (id: string) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      const { domains } = await fibre.json<{ domains: Domain[] }>("GET", `/v1/sandboxes/${sid}/domains`);
      if (g().json) return printJson({ domains });
      if (!domains.length) return void process.stdout.write(`No domains on ${id} yet: fibre domain add ${id} app.example.com\n`);
      printTable(
        ["DOMAIN", "PORT", "STATUS", "CNAME TARGET", "NOTE"],
        domains.map((d) => [d.domain, d.port === null ? "-" : String(d.port), d.status === "active" ? green("active") : yellow("pending"), d.target, d.error ?? ""]),
      );
    });

  domain
    .command("remove")
    .alias("rm")
    .description("Remove a domain: it stops serving the sandbox at once")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<domain>", "the domain")
    .action(async (id: string, name: string) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      await fibre.json("DELETE", `/v1/sandboxes/${sid}/domains/${encodeURIComponent(name.toLowerCase())}`);
      if (g().json) return printJson({ domain: name.toLowerCase(), removed: true });
      process.stdout.write(`${name} removed from ${id}\n`);
    });
}
