import { Command } from "commander";
import { Fibre, FibreError } from "@fibre-dev/sdk";
import { removeCredentials, writeCredentials } from "../config.js";
import { CliError, DEFAULT_API_URL, EXIT, resolveKey, type GlobalOptions } from "../context.js";
import { bold, dim, green, printFields, printJson } from "../output.js";
import { openInBrowser } from "./links.js";

/** Where keys are created. */
export const KEYS_PAGE = "https://fibre.dev/dashboard/api-keys";

/** Read a line from the terminal without showing it. */
export function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (b: Buffer) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new CliError("Cancelled.", EXIT.failed));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    const done = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      err ? reject(err) : resolve(value.trim());
    };
    stdin.on("data", onData);
  });
}

export async function readAll(): Promise<string> {
  let s = "";
  for await (const b of process.stdin as AsyncIterable<Buffer>) s += b.toString("utf8");
  return s.trim();
}

/** Is this a working key? A key limited to some areas, or to one sandbox, still counts. */
async function check(apiKey: string, apiUrl: string): Promise<void> {
  try {
    await new Fibre({ apiKey, baseUrl: apiUrl }).json("GET", "/v1/sandboxes", { query: { limit: 1 } });
  } catch (e) {
    if (e instanceof FibreError && e.status === 403) return;
    if (e instanceof FibreError && e.status === 401) throw new CliError("That key was not accepted: it is wrong, revoked or expired.", EXIT.auth, "invalid_api_key");
    throw e;
  }
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("login")
    .description("Sign in with an API key, saved for the next commands")
    .option("--stdin", "read the key from standard input (for scripts: echo $KEY | fibre login --stdin)")
    .action(async (o) => {
      const apiUrl = (g().apiUrl || process.env.FIBRE_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
      let apiKey = g().apiKey;
      if (!apiKey && o.stdin) apiKey = await readAll();
      if (!apiKey) {
        if (!process.stdin.isTTY) throw new CliError("No key given: pass --api-key, or pipe it in with --stdin.", EXIT.usage);
        process.stderr.write(`Create an API key in the Fibre dashboard, under ${bold("API keys")}:\n  ${KEYS_PAGE}\n\n`);
        openInBrowser(KEYS_PAGE);
        apiKey = await readHidden("Paste the key here (it starts with fb_live_): ");
      }
      if (!apiKey.startsWith("fb_")) throw new CliError("That does not look like a Fibre API key: keys start with fb_live_.", EXIT.usage, "invalid_api_key");
      await check(apiKey, apiUrl);
      const file = writeCredentials({ apiKey, ...(apiUrl !== DEFAULT_API_URL ? { apiUrl } : {}) });
      if (g().json) return printJson({ signed_in: true, key_prefix: apiKey.slice(0, 12), saved_to: file });
      process.stdout.write(`${green("Signed in.")} ${dim(`The key is saved in ${file}, readable only by you.`)}\n`);
    });

  program
    .command("logout")
    .description("Forget the saved key")
    .action(() => {
      const removed = removeCredentials();
      if (g().json) return printJson({ signed_out: removed });
      process.stdout.write(removed ? "Signed out.\n" : "You were not signed in with `fibre login`.\n");
      if (process.env.FIBRE_API_KEY) process.stderr.write(dim("FIBRE_API_KEY is still set in this shell.\n"));
    });

  program
    .command("whoami")
    .description("Show which key and account the CLI uses")
    .action(async () => {
      const { apiKey, apiUrl, source } = resolveKey(g());
      if (!apiKey) throw new CliError("You are not signed in. Run `fibre login`, or set FIBRE_API_KEY.", EXIT.auth, "not_signed_in");
      let org: any;
      try {
        org = await new Fibre({ apiKey, baseUrl: apiUrl }).json("GET", "/v1/org");
      } catch (e) {
        if (!(e instanceof FibreError) || e.status !== 403) throw e; // a limited key may not read the account
      }
      const out = { key_prefix: apiKey.slice(0, 12), source, api_url: apiUrl, organization: org?.name ?? org?.slug ?? null };
      if (g().json) return printJson(out);
      printFields([
        ["organization", out.organization ?? dim("(this key cannot read it)")],
        ["key", `${out.key_prefix}…`],
        ["from", source],
        ["api", apiUrl],
      ]);
    });
}
