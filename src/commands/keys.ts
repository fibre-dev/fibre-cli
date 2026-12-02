import { Command } from "commander";
import { client, list, seconds, type GlobalOptions } from "../context.js";
import { bold, printJson, printTable, relative, yellow } from "../output.js";

interface Key {
  id: string;
  name: string;
  prefix?: string;
  key?: string;
  scopes: string[];
  resource: string | null;
  expires_at: string | null;
  last_used_at?: string | null;
}

export function register(program: Command, g: () => GlobalOptions): void {
  const key = program.command("key").description("Create, list and revoke API keys");

  key
    .command("create")
    .description("Create an API key; it is printed once")
    .argument("<name>", "a name to recognise it by")
    .option("--scope <scopes>", "what it may do, comma-separated, such as sandboxes.read (everything your key can, if left out)", list)
    .option("--sandbox <id>", "make it work on this one sandbox only")
    .option("--expires <duration>", "stop working after this long, such as 1h or 30d")
    .action(async (name: string, o) => {
      const k = await client(g()).json<Key>("POST", "/v1/auth/api-keys", {
        body: { name, scopes: o.scope, resource: o.sandbox, expires_in_sec: o.expires !== undefined ? seconds(o.expires) : undefined },
      });
      if (g().json) return printJson(k);
      process.stdout.write(`${bold(k.key!)}\n`);
      process.stderr.write(yellow("Copy it now: it is not shown again.\n"));
    });

  key
    .command("list")
    .alias("ls")
    .description("List your API keys (never the keys themselves)")
    .action(async () => {
      const { keys } = await client(g()).json<{ keys: Key[] }>("GET", "/v1/auth/api-keys");
      if (g().json) return printJson(keys);
      printTable(
        ["ID", "NAME", "STARTS WITH", "SCOPES", "SANDBOX", "EXPIRES", "LAST USED"],
        keys.map((k) => [k.id, k.name, k.prefix ?? "", k.scopes.join(","), k.resource ?? "", k.expires_at ? relative(k.expires_at) : "never", relative(k.last_used_at)]),
      );
    });

  key
    .command("revoke")
    .description("Revoke an API key; it stops working at once")
    .argument("<key-id>", "the key's ID (from `fibre key list`)")
    .action(async (id: string) => {
      await client(g()).json("DELETE", `/v1/auth/api-keys/${encodeURIComponent(id)}`);
      g().json ? printJson({ revoked: id }) : process.stdout.write(`revoked ${id}\n`);
    });
}
