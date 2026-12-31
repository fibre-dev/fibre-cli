import { Command } from "commander";
import { hostname, platform } from "node:os";
import { writeCredentials } from "../config.js";
import { CliError, DEFAULT_API_URL, EXIT, type GlobalOptions } from "../context.js";
import { bold, dim, green, printJson } from "../output.js";

/**
 * `fibre signup`: a new Fibre account for an agent without a browser (fibre-context research/dx/63-). It shows a page
 * and a code for its person to open anywhere; the person confirms with their email address, and the key to the new
 * account arrives here and is saved like `fibre login`'s. Existing accounts are never handed over this way.
 */
interface Started {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
}

async function post(apiUrl: string, path: string, body: unknown): Promise<{ status: number; data: any }> {
  const r = await fetch(`${apiUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("signup")
    .description("Create a new Fibre account from a machine without a browser: a person opens the page it shows and confirms, and the key arrives here")
    .option("--name <machine>", "how this machine is named on the page (its hostname if left out)")
    .addHelpText(
      "after",
      `
For an agent on a server, in CI or in a sandbox: it shows a link and a code to relay to its person, who confirms on
any device with their email address. Only new accounts: for an existing one, make a key on the console's API keys page.

  fibre signup             waits up to 10 minutes, then saves the key
  fibre signup --json      the link and code as a first JSON line (relay them), then the result`,
    )
    .action(async (o) => {
      const apiUrl = (g().apiUrl || process.env.FIBRE_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
      const name = (o.name ?? `${hostname()} (${platform()})`).slice(0, 64);
      const s = await post(apiUrl, "/v1/auth/signup/start", { name });
      if (s.status !== 201) throw new CliError(s.data.error ?? `Starting the sign-up failed (${s.status})`, EXIT.failed, s.data.code);
      const started = s.data as Started;
      if (g().json) {
        process.stdout.write(JSON.stringify({ status: "waiting", url: started.verification_url, code: started.user_code, expires_in: started.expires_in }) + "\n");
      } else {
        process.stderr.write(
          `To create a Fibre account, a person opens this page and checks the code:\n  ${bold(started.verification_url)}\n  code: ${bold(started.user_code)}   ${dim(`(works for ${Math.round(started.expires_in / 60)} minutes)`)}\nWaiting for the account…\n`,
        );
      }
      const until = Date.now() + started.expires_in * 1000;
      let wait = started.interval;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        const p = await post(apiUrl, "/v1/auth/signup/poll", { device_code: started.device_code });
        if (p.status === 202) continue;
        if (p.status === 429) {
          wait += 2;
          continue;
        }
        if (p.status === 200 && typeof p.data.api_key === "string") {
          const file = writeCredentials({ apiKey: p.data.api_key, ...(apiUrl !== DEFAULT_API_URL ? { apiUrl } : {}) });
          if (g().json) return printJson({ status: "created", email: p.data.email, key_prefix: p.data.api_key.slice(0, 12), saved_to: file });
          process.stdout.write(`${green(`Account created for ${p.data.email}.`)} ${dim(`The key is saved in ${file}, readable only by you.`)}\nNext: ${bold("fibre create --name my-app")}\n`);
          return;
        }
        throw new CliError(p.data.error ?? `The sign-up did not finish (${p.status}): run fibre signup again`, EXIT.auth, p.data.code ?? "expired_token");
      }
      throw new CliError("Nobody confirmed within 10 minutes: run fibre signup again. (An address that already has an account gets an email instead: make a key on its console's API keys page.)", EXIT.auth, "expired_token");
    });
}
