import { Command } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, relative } from "../output.js";
import { readFileSync } from "node:fs";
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

/** The variables of a `.env` file: `KEY=value`, `export KEY=value`, quotes taken off, comments and blank lines skipped. */
export function parseDotenv(text: string): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(value);
    if (quoted) value = quoted[1] === '"' ? quoted[2].replace(/\\n/g, "\n").replace(/\\(["\\$])/g, "$1") : quoted[2];
    else value = value.replace(/\s+#.*$/, "").trim();
    if (value) out.push({ name: m[1], value });
  }
  return out;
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
    .command("import")
    .description("Store every variable of a .env file as a secret, each under its own name (values are read from the file, never shown)")
    .argument("<file>", "the .env file, such as .env or .env.production")
    .option("--host <host>", "where the keys Fibre does not know by name may be sent (repeat for more): they stay out of the sandbox", collect)
    .option("--direct", "store the names Fibre does not know as direct secrets: their values inside the sandbox (database URLs, passwords)")
    .addHelpText(
      "after",
      `
Well-known keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GITHUB_TOKEN …) are protected and go to their own service only.
For the rest of the file, say once how they are kept: --host for API keys of one service, or --direct.

Examples:
  fibre secret import .env --direct                      model keys protected, everything else as it is in the file
  fibre secret import .env.stripe --host api.stripe.com  every other key goes to Stripe's API only
  fibre create --secret OPENAI_API_KEY --secret DATABASE_URL     then give a sandbox the ones it needs
`,
    )
    .action(async (file: string, o: { host?: string[]; direct?: boolean }) => {
      if (o.direct && o.host?.length) throw new CliError("--direct and --host are two ways to keep the names Fibre does not know: use one.", EXIT.usage);
      let vars: { name: string; value: string }[];
      try {
        vars = parseDotenv(readFileSync(file, "utf8"));
      } catch (e: any) {
        throw new CliError(`Cannot read ${file}: ${e.code === "ENOENT" ? "no such file" : e.message}`, EXIT.usage);
      }
      if (!vars.length) throw new CliError(`${file} has no KEY=value lines: nothing was stored.`, EXIT.usage);
      const fibre = client(g());
      const done: SecretInfo[] = [];
      const untold: string[] = [];
      const refused: { name: string; why: string }[] = [];
      for (const v of vars) {
        const upper = v.name.toUpperCase();
        const set = (extra: Record<string, unknown>) => fibre.json<SecretInfo>("POST", "/v1/secrets", { body: { name: upper, value: v.value, ...extra } });
        try {
          // as its name says first: a well-known key keeps its own service
          done.push(await set({}));
        } catch (e: any) {
          if (e?.code !== "secret_hosts_required") {
            refused.push({ name: upper, why: e?.message ?? String(e) });
            continue;
          }
          if (o.direct) done.push(await set({ direct: true }));
          else if (o.host?.length) done.push(await set({ hosts: o.host }));
          else untold.push(upper);
        }
      }
      if (g().json) printJson({ stored: done, needs_host_or_direct: untold, refused });
      else {
        if (done.length) printTable(["NAME", "KEPT", "GOES TO"], done.map((s) => [s.name, s.mode === "protected" ? "protected" : "direct", s.mode === "protected" ? goesTo(s) : "in the sandbox"]));
        for (const r of refused) process.stderr.write(`${r.name}: ${r.why}\n`);
        if (untold.length) {
          process.stderr.write(
            `\nNot stored yet: ${untold.join(", ")}. Say how to keep them and run it again:\n` +
              `  fibre secret import ${file} --host api.example.com   API keys of one service: they stay out of the sandbox\n` +
              `  fibre secret import ${file} --direct                 database URLs, passwords: their values inside the sandbox\n`,
          );
        } else if (done.length) process.stdout.write(`\n${done.length} stored. Give a sandbox the ones it needs: fibre create --secret NAME\n`);
      }
      // what was said above is the message: only the exit code is left to set
      if (untold.length || refused.length) process.exitCode = EXIT.usage;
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
