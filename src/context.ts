import { Fibre, FibreError } from "@fibre-dev/sdk";
import { readCredentials } from "./config.js";
import { printJson, red } from "./output.js";

export const DEFAULT_API_URL = "https://api.fibre.dev";

/** Exit codes: stable, so scripts can rely on them. */
export const EXIT = { ok: 0, failed: 1, usage: 2, api: 3, auth: 4 } as const;

/** The options every command accepts. */
export interface GlobalOptions {
  json?: boolean;
  apiKey?: string;
  apiUrl?: string;
}

/** An error the CLI reports itself, with its exit code. */
export class CliError extends Error {
  constructor(message: string, readonly exitCode: number = EXIT.failed, readonly code?: string) {
    super(message);
  }
}

/** Where the key comes from, in order: `--api-key`, `FIBRE_API_KEY` (or `FIBRE_TOKEN`), then `fibre login`. */
export function resolveKey(o: GlobalOptions): { apiKey?: string; apiUrl: string; source: string } {
  const saved = readCredentials();
  const env = process.env.FIBRE_API_KEY || process.env.FIBRE_TOKEN;
  const apiKey = o.apiKey || env || saved?.apiKey;
  const source = o.apiKey ? "--api-key" : env ? (process.env.FIBRE_API_KEY ? "FIBRE_API_KEY" : "FIBRE_TOKEN") : saved ? "fibre login" : "none";
  const apiUrl = (o.apiUrl || process.env.FIBRE_API_URL || saved?.apiUrl || DEFAULT_API_URL).replace(/\/+$/, "");
  return { apiKey, apiUrl, source };
}

/** A client for this invocation; fails clearly when there is no key. */
export function client(o: GlobalOptions): Fibre {
  const { apiKey, apiUrl } = resolveKey(o);
  if (!apiKey) throw new CliError("You are not signed in. Run `fibre login`, or set FIBRE_API_KEY.", EXIT.auth, "not_signed_in");
  return new Fibre({ apiKey, baseUrl: apiUrl });
}

/** Report an error and choose the exit code. With `--json`, the error is printed as JSON on stdout. */
export function reportError(e: unknown, json: boolean): number {
  if (e instanceof CliError) {
    if (json) printJson({ error: { code: e.code ?? "cli_error", message: e.message } });
    else process.stderr.write(`${red("error")} ${e.message}\n`);
    return e.exitCode;
  }
  if (e instanceof FibreError) {
    const exitCode = e.status === 401 ? EXIT.auth : EXIT.api;
    if (json) printJson({ error: { code: e.code, message: e.message, status: e.status, request_id: e.requestId } });
    else {
      process.stderr.write(`${red("error")} ${e.message}${e.code ? ` (${e.code})` : ""}\n`);
      if (e.requestId) process.stderr.write(`      request ID: ${e.requestId}\n`);
      if (e.status === 401) process.stderr.write("      Run `fibre login` to sign in again.\n");
    }
    return exitCode;
  }
  const message = e instanceof Error ? e.message : String(e);
  if (json) printJson({ error: { code: "unexpected", message } });
  else process.stderr.write(`${red("error")} ${message}\n`);
  return EXIT.failed;
}

/** `600`, `90s`, `10m`, `2h`, `1d` → seconds. */
export function seconds(value: string): number {
  const m = /^(\d+)\s*([smhd]?)$/i.exec(value.trim());
  if (!m) throw new CliError(`"${value}" is not a duration: use seconds, or a number with s, m, h or d (10m, 2h)`, EXIT.usage);
  const n = Number(m[1]);
  return n * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2].toLowerCase()];
}

/** Repeated `key=value` options → an object. */
export function pairs(values: string[] | undefined, what: string): Record<string, string> | undefined {
  if (!values?.length) return undefined;
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf("=");
    if (i <= 0) throw new CliError(`${what} must be written as key=value, got "${v}"`, EXIT.usage);
    out[v.slice(0, i)] = v.slice(i + 1);
  }
  return out;
}

/** For repeatable options: commander collects them into an array. */
export const collect = (value: string, previous: string[] = []) => [...previous, value];

/** A comma-separated list → an array. */
export const list = (value: string) => value.split(",").map((s) => s.trim()).filter(Boolean);
