import { Command } from "commander";
import type { Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT, client, collect, pairs, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { bold, dim, printJson, printTable, relative, status } from "../output.js";

/**
 * `fibre top`, `fibre activity` and the cost line after a turn or a shell (fibre-context research/dx/57-): what each
 * sandbox is doing and costing now, read without waking any, and what happened to one.
 */

interface Cost {
  this_wake: number;
  today: number;
  total: number;
}
export interface Stats {
  id: string;
  name: string | null;
  status: string;
  runtime: string;
  vcpus: number;
  awake_since: string | null;
  awake_seconds: number | null;
  cpu_percent: number | null;
  memory_mb: number | null;
  memory_limit_mb: number;
  disk_mb: number | null;
  network_rx_bytes: number | null;
  network_tx_bytes: number | null;
  cost: Cost;
}

/** $0.0042 under a cent, $0.43 above. */
export const money = (v: number): string => (v > 0 && v < 0.0001 ? "under $0.0001" : v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
const size = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB` : `${Math.round(mb)} MB`);
export const duration = (sec: number): string => {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** A sandbox's stats; null when they cannot be read (the turn or shell still ended well: its line is skipped). */
export async function statsOf(fibre: Fibre, sid: string): Promise<Stats | null> {
  try {
    return await fibre.json<Stats>("GET", `/v1/sandboxes/${encodeURIComponent(sid)}/stats`);
  } catch {
    return null;
  }
}

/** "this turn: 4m 12s, $0.004 · my-app so far: $0.43", from the sandbox's cost before and after. */
export function costLine(what: string, name: string, seconds: number, before: Stats | null, after: Stats | null): string | null {
  if (!before || !after) return null;
  const spent = Math.max(0, after.cost.total - before.cost.total);
  return `${what}: ${duration(seconds)}, ${money(spent)} · ${name} so far: ${money(after.cost.total)}`;
}

function rows(list: Stats[]): string[][] {
  return list.map((s) => {
    const awake = s.status === "running";
    return [
      s.name ?? s.id,
      status(s.status),
      awake && s.cpu_percent !== null ? `${Math.round(s.cpu_percent)}%` : "-",
      awake && s.memory_mb !== null ? `${size(s.memory_mb)} / ${size(s.memory_limit_mb)}` : "-",
      awake && s.disk_mb !== null ? size(s.disk_mb) : "-",
      awake && s.awake_seconds !== null ? duration(s.awake_seconds) : "-",
      money(s.cost.today),
      money(s.cost.total),
    ];
  });
}
const HEAD = ["NAME", "STATUS", "CPU", "MEMORY", "DISK", "AWAKE", "TODAY", "TOTAL"];

/** Awake first, the busiest first; then the rest as the API gave them (newest first). */
function ordered(list: Stats[]): Stats[] {
  const awake = list.filter((s) => s.status === "running").sort((a, b) => (b.cpu_percent ?? 0) - (a.cpu_percent ?? 0));
  return [...awake, ...list.filter((s) => s.status !== "running")];
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("top")
    .description("What your sandboxes are doing and costing now: CPU, memory, disk and time awake, and each one's cost today and in all (reading never wakes one)")
    .argument("[sandboxes...]", "only these, by name or ID (left out: all, awake first)")
    .option("--label <key=value>", "only sandboxes with this label (repeat to narrow)", collect)
    .option("--once", "print once and end (also when the output is not a terminal)")
    .option("--interval <seconds>", "seconds between refreshes (2)", (v) => Number(v), 2)
    .addHelpText(
      "after",
      `
Examples:
  fibre top                 every sandbox, refreshed every 2 s (q quits)
  fibre top my-app agent-2  only these two
  fibre top --once --json   once, as JSON, for a script or an agent`,
    )
    .action(async (names: string[], o) => {
      const fibre = client(g());
      if (!Number.isFinite(o.interval) || o.interval < 1) throw new CliError("--interval is a number of seconds, 1 or more", EXIT.usage);
      const ids = await Promise.all(names.map((n) => sandboxId(fibre, n)));
      const labels = pairs(o.label, "--label");
      const query = labels ? "?" + Object.entries(labels).map(([k, v]) => `label.${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&") : "";
      const read = async (): Promise<Stats[]> =>
        ids.length
          ? Promise.all(ids.map((id) => fibre.json<Stats>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/stats`)))
          : (await fibre.json<{ sandboxes: Stats[] }>("GET", `/v1/sandboxes/stats${query}`)).sandboxes;

      const live = !o.once && !g().json && process.stdout.isTTY && process.stdin.isTTY;
      if (!live) {
        const list = ordered(await read());
        if (g().json) return printJson(list);
        if (!list.length) return void process.stdout.write("No sandboxes. Start one with `fibre create`.\n");
        return printTable(HEAD, rows(list));
      }

      // refreshed in place until q, Esc or Ctrl+C
      let done = false;
      let wake: () => void = () => {};
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", (b) => {
        const k = b.toString();
        if (k === "q" || k === "Q" || k === "\x03" || k === "\x1b") {
          done = true;
          wake();
        }
      });
      process.stdout.write("\x1b[?25l");
      try {
        while (!done) {
          let list: Stats[] = [];
          let problem = "";
          try {
            list = ordered(await read());
          } catch (e: any) {
            problem = e?.message ?? String(e);
          }
          const awake = list.filter((s) => s.status === "running").length;
          const today = list.reduce((sum, s) => sum + s.cost.today, 0);
          process.stdout.write("\x1b[H\x1b[2J");
          process.stdout.write(`${bold("fibre top")}  ${list.length} sandbox${list.length === 1 ? "" : "es"}, ${awake} awake · ${money(today)} today  ${dim(`(every ${o.interval} s; q quits)`)}\n\n`);
          if (problem) process.stdout.write(dim(`could not read them just now: ${problem}`) + "\n");
          else if (!list.length) process.stdout.write("No sandboxes. Start one with `fibre create`.\n");
          else printTable(HEAD, rows(list));
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, o.interval * 1000);
          });
        }
      } finally {
        process.stdout.write("\x1b[?25h");
        process.stdin.setRawMode(false);
        process.stdin.pause();
      }
    });

  program
    .command("activity")
    .description("What happened to a sandbox, newest first: when and why it woke, when it slept and what that cost, crashes, changes, checkpoints, share links, and refused key requests")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--limit <n>", "at most this many (50; 200 at most)", (v) => Number(v), 50)
    .action(async (nameOrId: string, o) => {
      if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > 200) throw new CliError("--limit is a number from 1 to 200", EXIT.usage);
      const fibre = client(g());
      const sid = await sandboxId(fibre, nameOrId);
      const r = await fibre.json<{ activity: { at: string; kind: string; text: string }[]; has_more: boolean }>("GET", `/v1/sandboxes/${encodeURIComponent(sid)}/activity?limit=${o.limit}`);
      if (g().json) return printJson(r.activity);
      if (!r.activity.length) return void process.stdout.write(`Nothing recorded for ${nameOrId} yet.\n`);
      printTable(["WHEN", "WHAT"], r.activity.map((a) => [relative(a.at), a.text]));
      if (r.has_more) process.stderr.write(dim(`More before this: fibre activity ${nameOrId} --limit ${Math.min(200, o.limit * 2)}`) + "\n");
    });
}
