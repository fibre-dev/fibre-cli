import { Command } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, relative } from "../output.js";
import { readAll, readHidden } from "./auth.js";

/**
 * `fibre secret`: store secrets and give them to sandboxes by name. A secret is **protected** unless you say
 * `--direct`: the sandbox holds a stand-in, and Fibre adds the real value to requests to the secret's hosts only, so
 * code in the sandbox can use the key but never read it. A direct secret is the value itself in the sandbox.
 */
interface SecretInfo {
  name: string;
  mode?: "protected" | "direct";
  hosts?: string[];
  headers?: string[];
  version: number;
  last_used_at?: string | null;
  updated_at: string;
}

const goesTo = (s: SecretInfo): string => {
  const hosts = s.hosts ?? [];
  return hosts.length > 2 ? `${hosts[0]} (+${hosts.length - 1})` : hosts.join(", ");
};

/** What a `set` did, in words: where the value can go, and how to use it. */
export function describeSet(s: SecretInfo): string {
  const use = `Give it to a sandbox: fibre create --secret ${s.name}, or to one command: fibre exec <sandbox> --secret ${s.name} -- …`;
  if (s.mode === "protected") {
    const hosts = s.hosts ?? [];
    const where = hosts.length === 1 ? `Only ${hosts[0]} receives it` : `Only these hosts receive it: ${hosts.join(", ")}`;
    const headers = s.headers?.length ? `, also in the header${s.headers.length > 1 ? "s" : ""} ${s.headers.join(", ")}` : "";
    return `${s.name} set (version ${s.version}): protected. ${where}${headers}; sandboxes hold a stand-in, never the value.\n${use}\n`;
  }
  return (
    `${s.name} set (version ${s.version}): direct. Its value is inside the sandboxes you give it to.\n${use}\n` +
    dim(`To keep an API key out of sandboxes, set it again with --host <where it is sent>.`) +
    "\n"
  );
}

export function register(program: Command, g: () => GlobalOptions): void {
  const secret = program
    .command("secret")
    .description("Store secrets, and give them to sandboxes by name. Protected by default: the sandbox uses the key but never holds it");

  secret
    .command("set")
    .description("Set a secret: create it, or replace its value. The value is read from your input, never from the command line")
    .argument("<name>", "the secret's name: UPPER_SNAKE_CASE, such as OPENAI_API_KEY")
    .option("--host <host>", "where the secret may be sent, such as api.stripe.com or *.example.com (repeat for more). Well-known names know theirs", collect)
    .option("--header <name>", "a header the service takes this key in, when it is not Authorization or x-api-key (repeat for more)", collect)
    .option("--direct", "put the value itself in the sandbox: for a database password, an SSH key, a key sent in a URL or a signature")
    .addHelpText(
      "after",
      `
A secret is protected unless you say --direct: sandboxes get a stand-in in the variable, and Fibre adds the real value
to requests to the secret's hosts only. Code in the sandbox can use the key; it cannot read it or send it elsewhere.

Examples:
  fibre secret set ANTHROPIC_API_KEY                                  asks for the value, hidden; goes to api.anthropic.com only
  printf %s "$TOKEN" | fibre secret set GITHUB_TOKEN                  reads it from a pipe; git, gh and the API work as usual
  fibre secret set STRIPE_KEY --host api.stripe.com                   any other key: say where it is sent
  fibre secret set SHOP_TOKEN --host acme.myshopify.com --header x-shopify-access-token
  fibre secret set DATABASE_URL --direct                              the value itself, for what is not an HTTPS API key
`,
    )
    .action(async (name: string, o: { host?: string[]; header?: string[]; direct?: boolean }) => {
      if (o.direct && (o.host?.length || o.header?.length)) throw new CliError("--direct puts the value in the sandbox: leave out --host and --header with it.", EXIT.usage);
      let value: string;
      if (process.stdin.isTTY) value = await readHidden(`Value for ${name}: `);
      else value = (await readAll()).replace(/\r?\n$/, "");
      if (!value) throw new CliError("The value is empty: nothing was set.", EXIT.usage);
      const body: Record<string, unknown> = { name, value };
      if (o.host?.length) body.hosts = o.host;
      if (o.header?.length) body.headers = o.header;
      if (o.direct) body.direct = true;
      let s: SecretInfo;
      try {
        s = await client(g()).json<SecretInfo>("POST", "/v1/secrets", { body });
      } catch (e: any) {
        if (e?.code === "secret_hosts_required") {
          throw new CliError(
            `Where may ${name} be sent? Fibre keeps a secret out of the sandbox and adds it only to requests to its hosts.\n` +
              `  an API key:        fibre secret set ${name} --host api.example.com\n` +
              `  anything else:     fibre secret set ${name} --direct   (a database password, an SSH key: the value itself in the sandbox)`,
            EXIT.usage,
            "secret_hosts_required",
          );
        }
        throw e;
      }
      g().json ? printJson(s) : process.stdout.write(describeSet(s));
    });

  secret
    .command("list")
    .alias("ls")
    .description("List your secrets: how each is kept, where it may go and when it was last used (values are never shown)")
    .action(async () => {
      const { secrets } = await client(g()).json<{ secrets: SecretInfo[] }>("GET", "/v1/secrets");
      if (g().json) return printJson(secrets);
      if (!secrets.length) return void process.stdout.write("No secrets. Set one with `fibre secret set NAME`.\n");
      printTable(
        ["NAME", "KEPT", "GOES TO", "LAST USED", "VERSION", "UPDATED"],
        secrets.map((s) => [
          s.name,
          s.mode === "protected" ? "protected" : "direct",
          s.mode === "protected" ? goesTo(s) : "in the sandbox",
          s.last_used_at ? relative(s.last_used_at) : "-",
          String(s.version),
          relative(s.updated_at),
        ]),
      );
    });

  secret
    .command("show")
    .description("One sandbox's secrets: how each is kept, where it may go, and how this sandbox has used it")
    .argument("<sandbox>", SANDBOX_ARG)
    .addHelpText("after", "\nSENT counts the requests Fibre added the value to. REFUSED counts requests where the key was sent somewhere it is not\nadded (a URL, another header, another host): the sandbox's program got an answer saying what to change.\n")
    .action(async (nameOrId: string) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const { secrets } = await fibre.json<{ secrets: (SecretInfo & { blocked: boolean; requests: number; refused: number })[] }>("GET", `/v1/sandboxes/${id}/secrets`);
      if (g().json) return printJson(secrets);
      if (!secrets.length) return void process.stdout.write(`${nameOrId} has no secrets. Give it one when you create it (fibre create --secret NAME) or for one command (fibre exec ${nameOrId} --secret NAME -- …).\n`);
      printTable(
        ["NAME", "KEPT", "GOES TO", "STATE", "SENT", "REFUSED", "LAST USED"],
        secrets.map((s) => [
          s.name,
          s.mode === "protected" ? "protected" : "direct",
          s.mode === "protected" ? goesTo(s) : "in the sandbox",
          s.blocked ? "blocked" : "in use",
          s.mode === "protected" ? String(s.requests) : "-",
          s.mode === "protected" ? String(s.refused) : "-",
          s.last_used_at ? relative(s.last_used_at) : "-",
        ]),
      );
    });

  secret
    .command("block")
    .description("Take a protected secret away from one sandbox, at once: its requests no longer get the value")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<name>", "the secret's name")
    .action(async (nameOrId: string, name: string) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      await fibre.json("POST", `/v1/sandboxes/${id}/secrets/${encodeURIComponent(name)}/block`);
      g().json ? printJson({ sandbox: id, name, blocked: true }) : process.stdout.write(`${name} is blocked for ${nameOrId}: it no longer reaches its hosts from this sandbox. Give it back with: fibre secret unblock ${nameOrId} ${name}\n`);
    });

  secret
    .command("unblock")
    .description("Give a blocked secret back to a sandbox")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<name>", "the secret's name")
    .action(async (nameOrId: string, name: string) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      await fibre.json("DELETE", `/v1/sandboxes/${id}/secrets/${encodeURIComponent(name)}/block`);
      g().json ? printJson({ sandbox: id, name, blocked: false }) : process.stdout.write(`${name} works again in ${nameOrId}\n`);
    });

  secret
    .command("delete")
    .alias("rm")
    .description("Delete a secret; running sandboxes lose it at once, and sandboxes that name it start without it from then on")
    .argument("<name>", "the secret's name")
    .action(async (name: string) => {
      await client(g()).json("DELETE", `/v1/secrets/${encodeURIComponent(name)}`);
      g().json ? printJson({ name, deleted: true }) : process.stdout.write(`deleted secret ${name}\n`);
    });
}
