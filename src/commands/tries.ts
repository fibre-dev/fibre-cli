import { Command } from "commander";
import { Sandbox } from "@fibre-dev/sdk";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { NAME_LABEL, SANDBOX_ARG, freeName, sandboxId } from "../names.js";
import { bold, dim, green, printJson, printTable, red } from "../output.js";
import { startAndStream, startCommand, type CommandBody } from "../stream.js";

/**
 * Parallel tries: `fibre prompt <sandbox> --tries N "task"` copies the sandbox N times, each copy where the sandbox
 * is now (files, memory, running programs), and gives the agent in each the same task at once. Each try is a whole
 * sandbox with its own address, so the results can be opened side by side. `fibre keep <sandbox> <n>` makes the
 * sandbox what try n made, in place (its name, URL, secrets and keys stay; where it was is saved first), and deletes
 * the tries. `fibre tries <sandbox>` lists them.
 */
export const TRY_OF = "try-of";
export const TRY = "try";
export const MAX_TRIES = 5;

type Fibre = ReturnType<typeof client>;
interface TryInfo {
  n: number;
  id: string;
  name: string;
  url?: string;
  status?: string;
}

/** The tries of a sandbox that exist now, by number. */
export async function triesOf(fibre: Fibre, sourceId: string): Promise<TryInfo[]> {
  const out: TryInfo[] = [];
  for await (const s of Sandbox.list({ labels: { [TRY_OF]: sourceId } }, fibre)) {
    const d: any = s.data;
    out.push({ n: Number(s.labels[TRY]), id: s.id, name: s.labels[NAME_LABEL] ?? s.id, url: d.url, status: d.status });
  }
  return out.sort((a, b) => a.n - b.n);
}

/** What changed in a try's project folder since the tries began, in a few words (when the folder is a git repository). */
const CHANGED = `d="$FIBRE_PROMPT_DIR"
if [ -z "$d" ]; then set -- /work/*/; if [ "$#" -eq 1 ] && [ -d "$1" ]; then d="\${1%/}"; else d=/work; fi; fi
cd "$d" 2>/dev/null || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
echo "$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ') $(git diff --shortstat HEAD 2>/dev/null | sed -E 's/.* ([0-9]+) insertion.*/+\\1/; t; s/.*/+0/') $(git diff --shortstat HEAD 2>/dev/null | sed -E 's/.* ([0-9]+) deletion.*/-\\1/; t; s/.*/-0/')"`;

export async function runTries(
  fibre: Fibre,
  g: GlobalOptions,
  p: {
    nameOrId: string;
    sourceId: string;
    count: number;
    body: CommandBody;
    dir?: string;
    detach?: boolean;
    raw?: boolean;
    /** prints one event line of the agent's output as steps, through `out` */
    onLine: (line: string, out: (s: string) => void, state: { result?: any }) => void;
  },
): Promise<number> {
  const source = await Sandbox.get(p.sourceId, fibre);
  const sourceName = source.labels[NAME_LABEL] ?? source.id;
  const old = await triesOf(fibre, source.id);
  if (old.length) {
    throw new CliError(
      `${p.nameOrId} still has ${old.length} ${old.length === 1 ? "try" : "tries"} from before (${old.map((t) => t.name).join(", ")}). Keep one (fibre keep ${p.nameOrId} <n>) or delete them (fibre tries ${p.nameOrId} --delete) first.`,
      EXIT.usage,
    );
  }
  const names = Array.from({ length: p.count }, (_, i) => `${sourceName}-try-${i + 1}`);
  for (const n of names) await freeName(fibre, n);

  // the copies: each where the sandbox is now, with what it has (labels, secrets, ports, network rules)
  const t0 = performance.now();
  const snap = await source.snapshot({ name: `${sourceName}-tries-${Date.now().toString(36)}`.slice(0, 100) });
  const d: any = source.data;
  const { [NAME_LABEL]: _, ...labels } = source.labels;
  const tries: TryInfo[] = await Promise.all(
    names.map(async (name, i) => {
      const copy = await fibre.json<any>("POST", "/v1/sandboxes", {
        body: {
          snapshot: snap.name,
          labels: { ...labels, [NAME_LABEL]: name, [TRY_OF]: source.id, [TRY]: String(i + 1) },
          idle_timeout_sec: d.idle_timeout_sec,
          ...(d.network ? { network: d.network } : {}),
          ...(Array.isArray(d.secret_bindings) && d.secret_bindings.length ? { secrets: d.secret_bindings } : Array.isArray(d.secrets) && d.secrets.length ? { secrets: d.secrets } : {}),
          ...(Array.isArray(d.public_ports) && d.public_ports.length ? { public_ports: d.public_ports } : {}),
          // a copy of a private sandbox is private too
          ...(d.private ? { private: true } : {}),
        },
        headers: { "idempotency-key": `tries-${snap.name}-${i + 1}` },
      });
      return { n: i + 1, id: copy.id, name, url: copy.url };
    }),
  );
  const say = (s: string) => process.stdout.write(s);
  if (!g.json && !p.raw) {
    process.stderr.write(dim(`${p.count} copies of ${p.nameOrId}, each where it is now, in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${names.join(", ")}`) + "\n");
  }

  if (p.detach) {
    const started = await Promise.all(tries.map((t) => startCommand(fibre, t.id, p.body)));
    if (g.json) printJson(tries.map((t, i) => ({ try: t.n, id: t.id, name: t.name, url: t.url, command_id: started[i].command_id })));
    else {
      for (const [i, t] of tries.entries()) say(`${t.n}  ${t.name}  ${started[i].command_id}\n`);
      process.stderr.write(dim(`The agents are working. Follow one with: fibre logs ${names[0]} <command> -f; see them all with: fibre tries ${p.nameOrId}`) + "\n");
    }
    return 0;
  }

  // every try at once; each line of each agent's steps is marked with its try
  const results = await Promise.all(
    tries.map(async (t) => {
      const mark = dim(`[${t.n}] `);
      const out = (s: string) => {
        for (const line of s.split("\n")) if (line.trim()) say(p.raw ? `${JSON.stringify({ try: t.n, line })}\n` : `${mark}${line}\n`);
      };
      const state: { result?: any } = {};
      let pending = "";
      let errors = "";
      const started = Date.now();
      let end: Awaited<ReturnType<typeof startAndStream>> | null = null;
      try {
        end = await startAndStream(fibre, t.id, p.body, {
          out: (b) => {
            pending += b.toString("utf8");
            let i: number;
            while ((i = pending.indexOf("\n")) >= 0) {
              const line = pending.slice(0, i);
              pending = pending.slice(i + 1);
              if (line.trim()) p.raw ? out(line) : p.onLine(line, out, state);
            }
          },
          err: (b) => {
            if (errors.length < 2048) errors += b.toString("utf8");
          },
        });
        if (pending.trim()) p.raw ? out(pending) : p.onLine(pending, out, state);
      } catch (e: any) {
        errors += e?.message ?? String(e);
      }
      let changed = "";
      try {
        const out2: Buffer[] = [];
        await startAndStream(fibre, t.id, { command: ["sh", "-c", CHANGED], env: p.dir ? { FIBRE_PROMPT_DIR: p.dir } : undefined, timeout_sec: 30 }, { out: (b) => out2.push(b), err: () => {} });
        const [files, plus, minus] = Buffer.concat(out2).toString("utf8").trim().split(/\s+/);
        if (files) changed = `${files} ${files === "1" ? "file" : "files"}${plus ? `, ${plus} ${(minus ?? "").replace("-", "−")}` : ""}`;
      } catch {
        // a try that cannot be asked is still a try: its row says so by its result
      }
      const r = state.result;
      const ok = end !== null && end.exit_code === 0 && !r?.is_error;
      return { ...t, ok, exit_code: end?.exit_code ?? null, seconds: Math.round((r?.duration_ms ?? Date.now() - started) / 1000), cost: typeof r?.total_cost_usd === "number" ? r.total_cost_usd : null, changed, error: ok ? "" : (r?.result ?? errors).toString().split("\n")[0].slice(0, 120) };
    }),
  );

  if (g.json) {
    printJson({ source: source.id, snapshot: snap.name, tries: results.map((r) => ({ try: r.n, id: r.id, name: r.name, url: r.url, ok: r.ok, exit_code: r.exit_code, seconds: r.seconds, cost_usd: r.cost, changed: r.changed || null })) });
  } else {
    const time = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
    say("\n");
    printTable(
      ["TRY", "RESULT", "TIME", "COST", "CHANGED", "LOOK"],
      results.map((r) => [String(r.n), r.ok ? green("done") : red("failed"), time(r.seconds), r.cost === null ? "-" : `$${r.cost.toFixed(2)}`, r.changed || "-", r.url ?? r.name]),
    );
    for (const r of results.filter((x) => !x.ok && x.error)) process.stderr.write(dim(`[${r.n}] ${r.error}`) + "\n");
    process.stderr.write(
      `\nEach try is a sandbox of its own: open it, run it, read its diff (fibre exec ${names[0]} -- git diff).\n` +
        `${bold(`fibre keep ${p.nameOrId} <n>`)} makes ${p.nameOrId} what that try made, in place, and deletes the tries.\n`,
    );
  }
  return results.some((r) => r.ok) ? 0 : EXIT.failed;
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("tries")
    .description("List the tries of a sandbox (the copies `fibre prompt --tries` made); --delete removes them all")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--delete", "delete every try of this sandbox")
    .action(async (nameOrId: string, o: { delete?: boolean }) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const tries = await triesOf(fibre, id);
      if (o.delete) {
        await Promise.all(tries.map((t) => fibre.json("DELETE", `/v1/sandboxes/${t.id}`)));
        return g().json ? printJson({ source: id, deleted: tries.map((t) => t.id) }) : void process.stdout.write(`deleted ${tries.length} ${tries.length === 1 ? "try" : "tries"} of ${nameOrId}\n`);
      }
      if (g().json) return printJson(tries);
      if (!tries.length) return void process.stdout.write(`${nameOrId} has no tries. Start some with: fibre prompt ${nameOrId} --tries 3 "…"\n`);
      printTable(["TRY", "NAME", "ID", "STATUS", "LOOK"], tries.map((t) => [String(t.n), t.name, t.id, t.status ?? "-", t.url ?? "-"]));
    });

  program
    .command("keep")
    .description("Keep one try: the sandbox becomes what that try made, in place, and the tries are deleted")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<try>", "the try's number, as `fibre tries` lists it")
    .option("--leave-tries", "do not delete the tries afterwards")
    .addHelpText(
      "after",
      `
The sandbox stays the same sandbox: its name, URL, published ports, secrets and keys do not change. What it holds
becomes what the try holds now: files, memory and kept programs. Where the sandbox was is saved first as a checkpoint,
so keeping a try can be undone with fibre rewind.

Example:
  fibre prompt my-app --tries 3 "make the checkout page load faster"
  fibre keep my-app 2
`,
    )
    .action(async (nameOrId: string, which: string, o: { leaveTries?: boolean }) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const tries = await triesOf(fibre, id);
      const n = Number(which);
      const kept = tries.find((t) => t.n === n);
      if (!kept) {
        throw new CliError(tries.length ? `${nameOrId} has no try ${which}. Its tries: ${tries.map((t) => t.n).join(", ")} (fibre tries ${nameOrId})` : `${nameOrId} has no tries. Start some with: fibre prompt ${nameOrId} --tries 3 "…"`, EXIT.usage);
      }
      const t0 = Date.now();
      const r = await fibre.json<{ checkpoint: { name: string }; undo: string | null }>("POST", `/v1/sandboxes/${id}/adopt`, { body: { from: kept.id } });
      const took = ((Date.now() - t0) / 1000).toFixed(1);
      let deleted = 0;
      if (!o.leaveTries) {
        await Promise.all(tries.map((t) => fibre.json("DELETE", `/v1/sandboxes/${t.id}`)));
        deleted = tries.length;
      }
      if (g().json) return printJson({ sandbox: id, kept: kept.n, from: kept.id, checkpoint: r.checkpoint.name, undo: r.undo, deleted_tries: deleted });
      process.stdout.write(
        `${nameOrId} is now what try ${kept.n} made, in ${took} s.${deleted ? ` ${deleted} ${deleted === 1 ? "try" : "tries"} deleted.` : ""}\n` +
          (r.undo ? dim(`Where it was is saved as ${r.undo}: fibre rewind ${nameOrId} ${r.undo} undoes this.`) : dim("Where it was could not be saved first (a command was running in it): this cannot be undone.")) +
          "\n",
      );
    });
}
