import { Command } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, red, relative } from "../output.js";
import { readFileSync } from "node:fs";
import { readAll, readHidden } from "./auth.js";
import { registerCheck } from "./secret-check.js";

/**
 * `fibre secret`: store secrets and give them to sandboxes by name. A secret is **protected** unless you say
 * `--direct`: the sandbox holds a stand-in, and Fibre adds the real value to requests to the secret's hosts only, so
 * code in the sandbox can use the key but never read it. A direct secret is the value itself in the sandbox.
 * A protected secret can also be limited in what it is used for: `--read-only`, `--allow`, `--deny`.
 */
interface Rules {
  read_only?: boolean;
  allow?: string[];
  deny?: string[];
  /** the most requests one sandbox may send with it in a minute, and in 24 hours */
  per_minute?: number | null;
  per_day?: number | null;
}

/** `--per-minute`, `--per-day`: a whole number from 1 to a million. */
function capOption(flag: string) {
  return (v: string): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new CliError(`${flag} takes a whole number from 1 to 1000000.`, EXIT.usage);
    return n;
  };
}

interface SecretInfo extends Rules {
  name: string;
  mode?: "protected" | "direct";
  hosts?: string[];
  headers?: string[];
  /** in one sandbox's view: the rules that sandbox narrowed a stored secret with */
  narrowed_to?: Rules | null;
  version: number;
  last_used_at?: string | null;
  updated_at: string;
}

const goesTo = (s: SecretInfo): string => {
  const hosts = s.hosts ?? [];
  return hosts.length > 2 ? `${hosts[0]} (+${hosts.length - 1})` : hosts.join(", ");
};

/** What a secret may be used for, in a few words (a table cell). */
export function allowed(r: Rules | null | undefined): string {
  const a = r?.allow ?? [];
  const d = r?.deny ?? [];
  const caps = [r?.per_minute ? `${r.per_minute}/min` : "", r?.per_day ? `${r.per_day}/day` : ""].filter(Boolean);
  if (!r?.read_only && !a.length && !d.length) return ["any request", ...caps].join(", ");
  const parts: string[] = [];
  if (r?.read_only) parts.push(a.length ? `read-only +${a.length}` : "read-only");
  else if (a.length === 1) parts.push(a[0]);
  else if (a.length) parts.push(`${a.length} allow rules`);
  if (d.length === 1) parts.push(`not ${d[0]}`);
  else if (d.length) parts.push(`${d.length} deny rules`);
  return [...parts, ...caps].join(", ");
}

/** The same in sentences, every rule shown. Empty when the secret has no rules. */
export function describeRules(r: Rules): string {
  const a = r.allow ?? [];
  const d = r.deny ?? [];
  const lines: string[] = [];
  if (r.read_only) lines.push(`Read-only: Fibre adds it to requests that read (GET, HEAD, OPTIONS, GraphQL queries, git fetch)${a.length ? " and to:" : " and refuses the others."}`);
  else if (a.length) lines.push("Fibre adds it only to:");
  for (const rule of a) lines.push(`  ${rule}`);
  if (d.length) lines.push("Never to:", ...d.map((rule) => `  ${rule}`));
  const caps = [r.per_minute ? `${r.per_minute} a minute` : "", r.per_day ? `${r.per_day} a day` : ""].filter(Boolean);
  if (caps.length) lines.push(`At most ${caps.join(" and ")} from each sandbox; past that Fibre answers 429 until it works again.`);
  return lines.length ? lines.join("\n") + "\n" : "";
}

/** One line of a sandbox's request log. */
interface LogEntry {
  at: string;
  secret: string;
  method: string;
  host: string;
  path: string;
  kind: "query" | "mutation" | null;
  status: number;
  refused: "rule" | "cap" | "misplaced" | null;
  reason: string | null;
}

/** `--since`: a time, or how far back from now (`90s`, `10m`, `2h`, `3d`). */
export function sinceTime(when: string, now = Date.now()): string {
  const back = /^(\d+)\s*(s|m|h|d)$/.exec(when.trim());
  if (back) return new Date(now - Number(back[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[back[2] as "s" | "m" | "h" | "d"] * 1000).toISOString();
  const t = new Date(when);
  if (Number.isNaN(t.getTime())) throw new CliError(`--since ${when}: give how far back (10m, 2h, 3d) or a time (2026-12-30T09:00:00Z).`, EXIT.usage);
  return t.toISOString();
}

/** A log line's cells: when, which secret, the request, and how it was answered. */
export function logRow(e: LogEntry, now = new Date()): string[] {
  const at = new Date(e.at);
  const clock = at.toTimeString().slice(0, 8);
  const sameDay = at.toDateString() === now.toDateString();
  const answer = e.refused ? red(`refused: ${e.reason ?? (e.refused === "rule" ? "outside its rules" : e.refused === "cap" ? "over its cap" : "the key was sent where it is not added")}`) : String(e.status);
  return [sameDay ? clock : `${at.toISOString().slice(0, 10)} ${clock}`, e.secret, `${e.method} ${e.host}${e.path}${e.kind ? ` (${e.kind})` : ""}`, answer];
}

/** What a `set` did, in words: where the value can go, and how to use it. */
export function describeSet(s: SecretInfo): string {
  const use = `Give it to a sandbox: fibre create --secret ${s.name}, or to one command: fibre exec <sandbox> --secret ${s.name} -- …`;
  if (s.mode === "protected") {
    const hosts = s.hosts ?? [];
    const where = hosts.length === 1 ? `Only ${hosts[0]} receives it` : `Only these hosts receive it: ${hosts.join(", ")}`;
    const headers = s.headers?.length ? `, also in the header${s.headers.length > 1 ? "s" : ""} ${s.headers.join(", ")}` : "";
    return `${s.name} set (version ${s.version}): protected. ${where}${headers}; sandboxes hold a stand-in, never the value.\n${describeRules(s)}${use}\n`;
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
    .option("--read-only", "add it only to requests that read: GET, HEAD, OPTIONS, GraphQL queries and git's fetch")
    .option("--allow <rule>", 'add it only to these requests: "METHODS PATH", such as "POST /v1/messages" or "GET /repos/acme/**" (repeat for more)', collect)
    .option("--deny <rule>", 'never add it to these requests, such as "DELETE /**" (repeat for more)', collect)
    .option("--per-minute <n>", "the most requests one sandbox may send with it in a minute", capOption("--per-minute"))
    .option("--per-day <n>", "the most requests one sandbox may send with it in 24 hours", capOption("--per-day"))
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

Limit what a protected secret may be used for (change it later with fibre secret update, without the value):
  fibre secret set GITHUB_TOKEN --read-only                           clone, fetch, gh pr list: yes. push, merge: refused
  fibre secret set ANTHROPIC_API_KEY --allow "POST /v1/messages"      the model, and nothing else on the account
  fibre secret set STRIPE_KEY --host api.stripe.com --deny "DELETE /**"
  fibre secret set OPENAI_API_KEY --per-minute 60 --per-day 5000      a runaway agent meets a ceiling
`,
    )
    .action(async (name: string, o: { host?: string[]; header?: string[]; direct?: boolean; readOnly?: boolean; allow?: string[]; deny?: string[]; perMinute?: number; perDay?: number }) => {
      if (o.direct && (o.host?.length || o.header?.length)) throw new CliError("--direct puts the value in the sandbox: leave out --host and --header with it.", EXIT.usage);
      if (o.direct && (o.readOnly || o.allow?.length || o.deny?.length || o.perMinute || o.perDay)) {
        throw new CliError("--direct puts the value in the sandbox, where Fibre does not see its requests: --read-only, --allow, --deny and the caps are for protected secrets.", EXIT.usage);
      }
      let value: string;
      if (process.stdin.isTTY) value = await readHidden(`Value for ${name}: `);
      else value = (await readAll()).replace(/\r?\n$/, "");
      if (!value) throw new CliError("The value is empty: nothing was set.", EXIT.usage);
      const body: Record<string, unknown> = { name, value };
      if (o.host?.length) body.hosts = o.host;
      if (o.header?.length) body.headers = o.header;
      if (o.direct) body.direct = true;
      if (o.readOnly) body.read_only = true;
      if (o.allow?.length) body.allow = o.allow;
      if (o.deny?.length) body.deny = o.deny;
      if (o.perMinute) body.per_minute = o.perMinute;
      if (o.perDay) body.per_day = o.perDay;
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
    .command("update")
    .description("Change what a protected secret may be used for, or where it goes, without giving its value again")
    .argument("<name>", "the secret's name")
    .option("--read-only", "add it only to requests that read: GET, HEAD, OPTIONS, GraphQL queries and git's fetch")
    .option("--read-write", "take read-only off")
    .option("--allow <rule>", 'add a rule: requests the key is added to, such as "POST /v1/messages" (repeat for more)', collect)
    .option("--deny <rule>", 'add a rule: requests the key is never added to, such as "DELETE /**" (repeat for more)', collect)
    .option("--remove <rule>", "take one rule off, as fibre secret list --json shows it (repeat for more)", collect)
    .option("--any-request", "take every rule off: the key is added to any request to its hosts")
    .option("--per-minute <n>", "the most requests one sandbox may send with it in a minute", capOption("--per-minute"))
    .option("--per-day <n>", "the most requests one sandbox may send with it in 24 hours", capOption("--per-day"))
    .option("--no-cap", "take both caps off")
    .option("--host <host>", "replace the hosts it may be sent to (repeat for more)", collect)
    .option("--header <name>", "replace the headers of its own it is added in (repeat for more)", collect)
    .addHelpText(
      "after",
      `
A rule is "METHODS PATH". METHODS is * or names joined by commas (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS, and for
GraphQL QUERY and MUTATION). In the path, * stays inside one segment and ** crosses them: /repos/acme/** covers
/repos/acme and everything under it. A deny rule wins over an allow rule. Running sandboxes follow on their next request.

Examples:
  fibre secret update GITHUB_TOKEN --read-only
  fibre secret update GITHUB_TOKEN --allow "POST /repos/acme/app/issues"     read-only, and this one write
  fibre secret update STRIPE_KEY --deny "DELETE /**" --deny "POST /v1/refunds"
  fibre secret update STRIPE_KEY --any-request                               back to no rules
  fibre secret update ANTHROPIC_API_KEY --per-minute 60 --per-day 5000       each sandbox, at most; a 429 past it
  fibre secret update ANTHROPIC_API_KEY --no-cap
`,
    )
    .action(async (name: string, o: { readOnly?: boolean; readWrite?: boolean; allow?: string[]; deny?: string[]; remove?: string[]; anyRequest?: boolean; perMinute?: number; perDay?: number; cap?: boolean; host?: string[]; header?: string[] }) => {
      const noCap = o.cap === false;
      if (noCap && (o.perMinute || o.perDay)) throw new CliError("--no-cap takes both caps off: leave out --per-minute and --per-day with it.", EXIT.usage);
      if (o.readOnly && o.readWrite) throw new CliError("--read-only and --read-write cannot go together.", EXIT.usage);
      if (o.anyRequest && (o.readOnly || o.allow?.length || o.deny?.length)) throw new CliError("--any-request takes every rule off: leave out --read-only, --allow and --deny with it.", EXIT.usage);
      if (!(o.readOnly || o.readWrite || o.allow?.length || o.deny?.length || o.remove?.length || o.anyRequest || o.perMinute || o.perDay || noCap || o.host?.length || o.header?.length)) {
        throw new CliError(`Nothing to change. For example: fibre secret update ${name} --read-only`, EXIT.usage);
      }
      const fibre = client(g());
      const path = `/v1/secrets/${encodeURIComponent(name)}`;
      const now = await fibre.json<SecretInfo>("GET", path);
      const tidy = (r: string) => r.trim().replace(/\s+/g, " ");
      const gone = new Set((o.remove ?? []).map((r) => tidy(r).toLowerCase()));
      const missing = [...gone].filter((r) => ![...(now.allow ?? []), ...(now.deny ?? [])].some((x) => x.toLowerCase() === r));
      if (missing.length) throw new CliError(`${name} has no rule ${missing.map((r) => `"${r}"`).join(", ")}. Its rules: fibre secret list --json`, EXIT.usage);
      const keep = (list: string[] | undefined) => (list ?? []).filter((r) => !gone.has(r.toLowerCase()));
      const body: Record<string, unknown> = {};
      if (o.anyRequest) Object.assign(body, { read_only: false, allow: [], deny: [] });
      else {
        if (o.readOnly) body.read_only = true;
        if (o.readWrite) body.read_only = false;
        if (o.allow?.length || o.remove?.length) body.allow = [...keep(now.allow), ...(o.allow ?? []).map(tidy)];
        if (o.deny?.length || o.remove?.length) body.deny = [...keep(now.deny), ...(o.deny ?? []).map(tidy)];
      }
      if (o.perMinute) body.per_minute = o.perMinute;
      if (o.perDay) body.per_day = o.perDay;
      if (noCap) Object.assign(body, { per_minute: null, per_day: null });
      if (o.host?.length) body.hosts = o.host;
      if (o.header?.length) body.headers = o.header;
      const s = await fibre.json<SecretInfo>("PATCH", path, { body });
      if (g().json) return printJson(s);
      const rules = describeRules(s);
      process.stdout.write(`${name} updated.${rules ? "\n" + rules : ` Fibre adds it to any request to ${(s.hosts ?? []).join(", ")}.\n`}` + dim("Running sandboxes follow on their next request.") + "\n");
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
        ["NAME", "KEPT", "GOES TO", "USED FOR", "LAST USED", "VERSION", "UPDATED"],
        secrets.map((s) => [
          s.name,
          s.mode === "protected" ? "protected" : "direct",
          s.mode === "protected" ? goesTo(s) : "in the sandbox",
          s.mode === "protected" ? allowed(s) : "-",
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
    .addHelpText("after", "\nUSED FOR is what the secret is limited to (fibre secret update); \"here:\" is what this sandbox narrowed it to.\nSENT counts the requests Fibre added the value to. REFUSED counts requests Fibre answered itself: outside what the\nsecret may be used for, or with the key somewhere it is not added (a URL, another header, another host). The sandbox's\nprogram got an answer saying what to change.\n")
    .action(async (nameOrId: string) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const { secrets } = await fibre.json<{ secrets: (SecretInfo & { blocked: boolean; requests: number; refused: number })[] }>("GET", `/v1/sandboxes/${id}/secrets`);
      if (g().json) return printJson(secrets);
      if (!secrets.length) return void process.stdout.write(`${nameOrId} has no secrets. Give it one when you create it (fibre create --secret NAME) or for one command (fibre exec ${nameOrId} --secret NAME -- …).\n`);
      printTable(
        ["NAME", "KEPT", "GOES TO", "USED FOR", "STATE", "SENT", "REFUSED", "LAST USED"],
        secrets.map((s) => [
          s.name,
          s.mode === "protected" ? "protected" : "direct",
          s.mode === "protected" ? goesTo(s) : "in the sandbox",
          s.mode === "protected" ? allowed(s) + (s.narrowed_to ? `; here: ${allowed(s.narrowed_to)}` : "") : "-",
          s.blocked ? "blocked" : "in use",
          s.mode === "protected" ? String(s.requests) : "-",
          s.mode === "protected" ? String(s.refused) : "-",
          s.last_used_at ? relative(s.last_used_at) : "-",
        ]),
      );
    });

  secret
    .command("log")
    .description("The requests a sandbox's protected secrets were used for, and the ones Fibre refused: what the agent did with your keys")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[name]", "only this secret's requests")
    .option("--refused", "only the requests Fibre answered itself: outside a secret's rules, past its cap, or with the key where it is not added")
    .option("--since <when>", "only requests after this: how far back (10m, 2h, 3d) or a time (2026-12-30T09:00:00Z)")
    .option("-n, --lines <n>", "how many of the newest to show (100; at most 1000)", (v) => parseInt(v, 10))
    .option("-f, --follow", "keep showing new requests as they are made")
    .addHelpText(
      "after",
      `
Each line is one request that carried a protected secret: when, the secret, the method, host and path, and the service's
answer. Never a header, a body, a query string or a value. Kept 30 days.

Examples:
  fibre secret log my-app                          the last 100 requests
  fibre secret log my-app GITHUB_TOKEN --refused   what its rules stopped: each is a rule you could add
  fibre secret log my-app --since 1h -f            the last hour, then live
`,
    )
    .action(async (nameOrId: string, name: string | undefined, o: { refused?: boolean; since?: string; lines?: number; follow?: boolean }) => {
      if (o.lines !== undefined && !(o.lines >= 1 && o.lines <= 1000)) throw new CliError("--lines takes a number from 1 to 1000.", EXIT.usage);
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const page = async (since?: string) => {
        const q = new URLSearchParams({ limit: String(o.lines ?? 100) });
        if (name) q.set("name", name);
        if (o.refused) q.set("refused", "1");
        if (since) q.set("since", since);
        const r = await fibre.json<{ requests: LogEntry[]; has_more: boolean }>("GET", `/v1/sandboxes/${id}/secrets/log?${q}`);
        return { ...r, requests: r.requests.reverse() }; // oldest first, the newest at the bottom
      };
      const first = await page(o.since ? sinceTime(o.since) : undefined);
      if (g().json && !o.follow) return printJson(first.requests);
      const show = (list: LogEntry[]) => (g().json ? list.forEach((e) => process.stdout.write(JSON.stringify(e) + "\n")) : list.forEach((e) => process.stdout.write(logRow(e).join("  ") + "\n")));
      if (!first.requests.length && !o.follow) {
        return void process.stdout.write(
          o.refused ? `Nothing refused${name ? ` for ${name}` : ""} in ${nameOrId}.\n` : `No requests with ${name ?? "a protected secret"} from ${nameOrId} yet. A request shows here when code in the sandbox sends the secret to its host.\n`,
        );
      }
      if (g().json) show(first.requests);
      else if (first.requests.length) printTable(["TIME", "SECRET", "REQUEST", "ANSWER"], first.requests.map((e) => logRow(e)));
      if (first.has_more && !g().json) process.stdout.write(dim(`Older requests are not shown: -n for more, --since for a window.`) + "\n");
      if (!o.follow) return;
      // live: ask again for what came after the last line shown; a line is shown once
      const key = (e: LogEntry) => `${e.at}|${e.secret}|${e.method}|${e.host}${e.path}|${e.status}`;
      const seen = new Set(first.requests.map(key));
      let last = first.requests.at(-1)?.at ?? new Date(Date.now() - 2000).toISOString();
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        const more = (await page(new Date(new Date(last).getTime() - 1000).toISOString())).requests.filter((e) => !seen.has(key(e)));
        for (const e of more) seen.add(key(e));
        if (more.length) last = more.at(-1)!.at;
        show(more);
      }
    });

  registerCheck(secret, g);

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
