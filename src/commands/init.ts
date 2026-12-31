import { Command } from "commander";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fibre, Sandbox } from "@fibre-dev/sdk";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { unpackIn } from "../copy.js";
import { NAME_LABEL } from "../names.js";
import { bold, dim, printJson, yellow } from "../output.js";
import { CONFIG_FILE, filesTo, initialToml, packProject, type Found } from "../project.js";
import { startAndStream, startCommand } from "../stream.js";

/**
 * `fibre init` and what `fibre create` does with a project (fibre-context research/dx/59-): the sandbox as the
 * repository describes it, its files copied in, its setup run once and its start command kept running.
 */

/** The create options as the flags give them, from the file: what a flag was given for wins. */
function merged(found: Found, o: any, given: (k: string) => boolean): any {
  const p = found.project;
  const fromFile: any = {
    name: p.name,
    size: p.size,
    image: p.image,
    runtime: p.runtime,
    needs: p.needs,
    label: p.labels ? Object.entries(p.labels).map(([k, v]) => `${k}=${v}`) : undefined,
    env: p.env ? Object.entries(p.env).map(([k, v]) => `${k}=${v}`) : undefined,
    secret: p.secrets,
    lifetime: p.lifetime === undefined ? undefined : String(p.lifetime),
    idleTimeout: p.idle_timeout === undefined ? undefined : String(p.idle_timeout),
    port: p.port,
    ports: p.ports,
    private: p.private,
    beforeSleep: p.hooks?.before_sleep,
    afterWake: p.hooks?.after_wake,
  };
  const out: any = { ...o };
  for (const [k, v] of Object.entries(fromFile)) if (v !== undefined && !given(k)) out[k] = v;
  return out;
}

/** `name`, or `name-2`, `name-3`… when it is taken: the file names the project, not one sandbox. */
async function freeProjectName(fibre: Fibre, name: string): Promise<string> {
  const { sandboxes } = await fibre.json<{ sandboxes: any[] }>("GET", "/v1/sandboxes", { query: { [`label.${NAME_LABEL}`]: name } });
  if (!sandboxes.length) return name;
  for (let i = 2; i <= 50; i++) {
    const n = `${name}-${i}`;
    const r = await fibre.json<{ sandboxes: any[] }>("GET", "/v1/sandboxes", { query: { [`label.${NAME_LABEL}`]: n } });
    if (!r.sandboxes.length) return n;
  }
  throw new CliError(`Every name from ${name} to ${name}-50 is taken: give one with --name`, EXIT.usage);
}

export async function createProject(
  fibre: Fibre,
  g: GlobalOptions,
  found: Found,
  o: any,
  given: (k: string) => boolean,
  createNamed: (o: any, fibre: Fibre) => Promise<Sandbox>,
): Promise<void> {
  const p = found.project;
  const say = (s: string) => (g.json ? undefined : process.stderr.write(s + "\n"));
  say(dim(`using ${found.file}`));
  for (const s of found.skipped) say(yellow(`not used from ${found.file}: ${s}`));
  // packed first: a folder too big to copy is refused before any sandbox is made
  const packed = p.files?.copy !== false ? packProject(found.dir) : null;
  const opts = merged(found, o, given);
  if (opts.name !== undefined && !given("name")) opts.name = await freeProjectName(fibre, opts.name);
  const sbx = await createNamed(opts, fibre);
  const name = opts.name ?? sbx.id;
  say(`${bold(name)}  ${sbx.id}`);
  const report: any = { id: sbx.id, name: opts.name ?? null, url: (sbx.data as any).url, private: !!(sbx.data as any).private };

  const to = filesTo(found);
  if (packed) {
    const { archive, files } = packed;
    await unpackIn(fibre, sbx.id, archive, to);
    report.files = { to, count: files, bytes: archive.length };
    say(`copied ${files.toLocaleString()} file${files === 1 ? "" : "s"} (${(archive.length / 1024 / 1024).toFixed(1)} MB packed) → ${to}`);
  }
  if (p.setup) {
    say(dim(`setup: ${p.setup.run}`));
    const t0 = Date.now();
    const end = await startAndStream(fibre, sbx.id, { command: ["sh", "-c", p.setup.run], cwd: to }, g.json ? { out: () => {}, err: () => {} } : {});
    const took = Math.round((Date.now() - t0) / 1000);
    report.setup = { exit_code: end.exit_code, seconds: took };
    if (end.exit_code !== 0) {
      if (g.json) printJson(report);
      throw new CliError(`setup failed (exit ${end.exit_code}) after ${took} s. The sandbox is kept: fibre shell ${name}, fix it, and run the setup again there`, EXIT.failed);
    }
    say(dim(`setup done in ${took} s`));
  }
  if (p.start) {
    const started = await startCommand(fibre, sbx.id, { command: ["sh", "-c", p.start.run], cwd: to, keep: true, name: "start", ...(p.start.restart ? { restart: true } : {}) });
    report.start = { command_id: started.command_id, name: "start" };
    say(`start: ${p.start.run} ${dim(`(kept running, across sleep and wake${p.start.restart ? "; started again if it fails" : ""})`)}`);
    say(dim(`its output: fibre logs ${name} start -f`));
  }
  if (g.json) return printJson(report);
  process.stdout.write(`${report.url}\n`);
  if (report.private) say(dim(`private: open it with a link from fibre share ${name}`));
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("init")
    .description(`Write a ${CONFIG_FILE} for this folder: the sandbox \`fibre create\` makes for it (from package.json, Python files or a devcontainer.json when there is one)`)
    .option("--force", `overwrite an existing ${CONFIG_FILE}`)
    .option("--print", "print it instead of writing it")
    .addHelpText(
      "after",
      `
Then, in this folder:
  fibre create      a sandbox as the file says: its files copied in, the setup run once, the start command kept running`,
    )
    .action((o) => {
      const { text, from } = initialToml(process.cwd());
      if (o.print) return void process.stdout.write(text);
      const path = join(process.cwd(), CONFIG_FILE);
      if (existsSync(path) && !o.force) throw new CliError(`${CONFIG_FILE} is already here: change it, or write a new one with --force`, EXIT.usage);
      writeFileSync(path, text);
      if (g().json) return printJson({ path, from });
      process.stdout.write(`wrote ${CONFIG_FILE}${from === "a skeleton" ? "" : ` (from ${from})`}. Next: fibre create\n`);
    });
}
