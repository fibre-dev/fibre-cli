import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { CliError, EXIT } from "./context.js";

/** The console, where the user allows this computer. */
export const CONSOLE = "https://console.fibre.dev";
const WAIT_MS = 15 * 60_000;

/** Is there a browser on this computer? Not over SSH, in a container, or on Linux without a display. */
export function hasBrowser(): boolean {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.CI) return false;
  return process.platform !== "linux" || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.WSL_DISTRO_NAME);
}

/**
 * Sign in through the browser (RFC 8252, with PKCE): listen on this computer only, send the user to the console with a
 * hash of a secret kept here, and trade the one-time code that comes back, with the secret, for an API key.
 */
export async function browserLogin(apiUrl: string, consoleUrl: string, open: (url: string) => void, signal: AbortSignal): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      // anything else on this computer, or a page guessing the port: not ours
      if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) return void res.writeHead(404).end();
      const got = url.searchParams.get("code");
      res.writeHead(302, { location: `${consoleUrl}/cli${got ? "?done" : ""}`, "cache-control": "no-store", connection: "close" }).end();
      finish(got ? () => resolve(got) : () => reject(new CliError("Cancelled in the browser: not signed in.", EXIT.auth, "access_denied")));
    });
    const timer = setTimeout(() => finish(() => reject(new CliError("Nobody answered in the browser for 15 minutes. Run `fibre login` again.", EXIT.auth, "login_timeout"))), WAIT_MS);
    const stop = () => finish(() => reject(new CliError("Cancelled.", EXIT.failed)));
    let over = false;
    function finish(then: () => void) {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      server.close();
      server.closeIdleConnections();
      then();
    }
    signal.addEventListener("abort", stop);
    server.on("error", (e) => finish(() => reject(new CliError(`Could not listen for the browser: ${e.message}`, EXIT.failed))));
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      const q = new URLSearchParams({ port: String(port), state, challenge: createHash("sha256").update(secret).digest("base64url"), name: hostname().replace(/\.local$/, "").slice(0, 64) || "this computer" });
      open(`${consoleUrl}/cli?${q}`);
    });
  });
  const res = await fetch(`${apiUrl}/v1/auth/cli/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, verifier: secret }) });
  const body = (await res.json().catch(() => ({}))) as { api_key?: string; error?: string; code?: string };
  if (!res.ok || !body.api_key) throw new CliError(body.error ?? `Signing in failed (${res.status}).`, EXIT.auth, body.code);
  return body.api_key;
}
