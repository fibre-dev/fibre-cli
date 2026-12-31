/**
 * A repository's sandbox, described in the repository (fibre-context research/dx/59-): `fibre.toml` at its top, or
 * its `devcontainer.json` when there is none. `fibre create` reads it, copies the files in, runs the setup once and
 * keeps the start command running; `fibre init` writes one from what is in the folder.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative as relPath, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseToml } from "smol-toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { z } from "zod";
import { CliError, EXIT } from "./context.js";

export const CONFIG_FILE = "fibre.toml";

const duration = z.union([z.string().regex(/^\d+\s*[smhd]?$/i, "a duration such as 30s, 10m, 2h or 7d"), z.number().int().nonnegative()]);
const port = z.number().int().min(1).max(65535);

export const ProjectSchema = z
  .object({
    name: z.string().min(1).optional(),
    size: z.enum(["xsmall", "small", "medium", "large", "xlarge"]).optional(),
    runtime: z.enum(["standard", "vm"]).optional(),
    image: z.string().min(1).optional(),
    needs: z.array(z.enum(["docker", "fuse", "cgroups", "loop", "iptables", "browser", "desktop"])).optional(),
    port: port.optional(),
    ports: z.array(port).max(10).optional(),
    private: z.boolean().optional(),
    idle_timeout: duration.optional(),
    lifetime: duration.optional(),
    secrets: z.array(z.string().min(1)).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    files: z.object({ copy: z.boolean().optional(), to: z.string().startsWith("/").optional() }).strict().optional(),
    setup: z.object({ run: z.string().min(1) }).strict().optional(),
    start: z.object({ run: z.string().min(1), restart: z.boolean().optional() }).strict().optional(),
    hooks: z.object({ before_sleep: z.string().min(1).optional(), after_wake: z.string().min(1).optional() }).strict().optional(),
  })
  .strict();
export type Project = z.infer<typeof ProjectSchema>;

export interface Found {
  /** where the files are: the folder of the file read */
  dir: string;
  /** the file read, relative to the current folder */
  file: string;
  from: "fibre.toml" | "devcontainer.json";
  project: Project;
  /** what a devcontainer.json has that Fibre does not take */
  skipped: string[];
}

/** The repository's top: the nearest folder up from `start` with a `.git`, or null. */
function gitTop(start: string): string | null {
  for (let d = resolve(start); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

/** The folders to look in: from `start` up to the repository's top (only `start` outside a repository). */
function searchPath(start: string): string[] {
  const top = gitTop(start);
  const out: string[] = [];
  for (let d = resolve(start); ; d = dirname(d)) {
    out.push(d);
    if (!top || d === top || dirname(d) === d) return out;
  }
}

/** Why a parsed file is not a project, in words that name the field. */
function explain(file: string, e: z.ZodError): string {
  return e.issues
    .map((i) => {
      const where = i.path.join(".");
      if (i.code === "unrecognized_keys") return `${file}: ${i.keys.map((k) => (where ? `${where}.${k}` : k)).join(", ")} ${i.keys.length === 1 ? "is not a setting" : "are not settings"} Fibre knows`;
      return `${file}: ${where || "the file"}: ${i.message}`;
    })
    .join("\n");
}

/** A devcontainer.json as a project: what maps, and what is skipped (named, so nothing is ignored silently). */
export function fromDevcontainer(dc: any): { project: Project; skipped: string[] } {
  const skipped: string[] = [];
  const project: Project = {};
  if (typeof dc.image === "string") project.image = dc.image;
  if (dc.build || dc.dockerFile || dc.dockerfile) skipped.push("build (a Dockerfile): give fibre.toml an image instead");
  if (dc.dockerComposeFile) skipped.push("dockerComposeFile");
  if (dc.features && Object.keys(dc.features).length) skipped.push(`features (${Object.keys(dc.features).join(", ")}): install them in setup`);
  const ports = (Array.isArray(dc.forwardPorts) ? dc.forwardPorts : []).filter((p: unknown) => typeof p === "number");
  if (ports.length) {
    project.port = ports[0];
    if (ports.length > 1) project.ports = ports.slice(1, 11);
  }
  const env = { ...(dc.containerEnv ?? {}) };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.includes("${")) {
      delete env[k];
      skipped.push(`containerEnv.${k} (it reads the host's variables)`);
    }
  }
  if (Object.keys(env).length) project.env = env as Record<string, string>;
  const command = (c: unknown): string | undefined =>
    typeof c === "string" ? c : Array.isArray(c) ? c.map(String).join(" ") : c && typeof c === "object" ? Object.values(c).map((x) => (Array.isArray(x) ? x.join(" ") : String(x))).join(" && ") : undefined;
  const setup = [dc.onCreateCommand, dc.updateContentCommand, dc.postCreateCommand].map(command).filter(Boolean).join(" && ");
  if (setup) project.setup = { run: setup };
  const start = command(dc.postStartCommand);
  if (start) project.start = { run: start };
  if (dc.workspaceFolder && typeof dc.workspaceFolder === "string" && dc.workspaceFolder.startsWith("/")) project.files = { to: dc.workspaceFolder };
  return { project, skipped };
}

/** The project of the folder `start` is in, or null when there is neither a fibre.toml nor a devcontainer.json. */
export function findProject(start = process.cwd()): Found | null {
  const folders = searchPath(start);
  for (const d of folders) {
    const path = join(d, CONFIG_FILE);
    if (!existsSync(path)) continue;
    const file = relPath(process.cwd(), path) || CONFIG_FILE;
    let raw: unknown;
    try {
      raw = parseToml(readFileSync(path, "utf8"));
    } catch (e: any) {
      throw new CliError(`${file} is not valid TOML: ${String(e.message).split("\n")[0]}`, EXIT.usage);
    }
    const p = ProjectSchema.safeParse(raw);
    if (!p.success) throw new CliError(explain(file, p.error), EXIT.usage);
    return { dir: d, file, from: "fibre.toml", project: p.data, skipped: [] };
  }
  for (const d of folders) {
    for (const name of [join(".devcontainer", "devcontainer.json"), ".devcontainer.json"]) {
      const path = join(d, name);
      if (!existsSync(path)) continue;
      const errors: ParseError[] = [];
      const dc = parseJsonc(readFileSync(path, "utf8"), errors, { allowTrailingComma: true });
      const file = relPath(process.cwd(), path) || name;
      if (errors.length || !dc || typeof dc !== "object") throw new CliError(`${file} could not be read as JSON`, EXIT.usage);
      const { project, skipped } = fromDevcontainer(dc);
      return { dir: d, file, from: "devcontainer.json", project, skipped };
    }
  }
  return null;
}

/**
 * The project's files as one archive: in a git repository what git tracks plus untracked files it does not ignore,
 * and `.git` itself; otherwise the folder without dependency folders. Returns the archive and how many files.
 */
/** Outside git there is no ignore file to say what belongs: past this much, ask for one instead of copying it all. */
export const LOOSE_MAX_FILES = 10_000;
export const LOOSE_MAX_BYTES = 100 * 1024 * 1024;

export function packProject(dir: string): { archive: Buffer; files: number; git: boolean } {
  const git = spawnSync("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 256 * 1024 ** 2 });
  let list: string[];
  if (git.status === 0 && existsSync(join(dir, ".git"))) {
    list = git.stdout.toString("utf8").split("\0").filter((f) => f && existsSync(join(dir, f)));
    list.push(".git");
  } else {
    const t = spawnSync("tar", ["-C", dir, "--exclude=./node_modules", "--exclude=./.venv", "--exclude=__pycache__", "-czf", "-", "."], { maxBuffer: 4 * 1024 ** 3, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    if (t.status !== 0) throw new CliError(`Packing ${dir} failed: ${t.stderr.toString().trim()}`, EXIT.failed);
    const count = spawnSync("tar", ["-tzf", "-"], { input: t.stdout, maxBuffer: 256 * 1024 ** 2 }).stdout.toString().split("\n").filter((l) => l && !l.endsWith("/")).length;
    if (count > LOOSE_MAX_FILES || t.stdout.length > LOOSE_MAX_BYTES) {
      throw new CliError(
        `${dir} is not a git repository and holds ${count.toLocaleString()} files (${(t.stdout.length / 1024 / 1024).toFixed(0)} MB packed): too much to copy without a .gitignore to say what belongs. Make it a git repository (git init, with a .gitignore), or set copy = false under [files] in fibre.toml`,
        EXIT.usage,
      );
    }
    return { archive: t.stdout, files: count, git: false };
  }
  const t = spawnSync("tar", ["-C", dir, "--null", "-T", "-", "-czf", "-"], { input: Buffer.from(list.join("\0") + "\0"), maxBuffer: 4 * 1024 ** 3, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (t.status !== 0) throw new CliError(`Packing ${dir} failed: ${t.stderr.toString().trim()}`, EXIT.failed);
  return { archive: t.stdout, files: list.length - 1, git: true };
}

/** Where the files go: `files.to`, else /work/<the folder's name>. */
export const filesTo = (f: Found): string => f.project.files?.to ?? `/work/${basename(f.dir).replace(/[^A-Za-z0-9._-]/g, "-") || "project"}`;

// ── fibre init ─────────────────────────────────────────────────────────────

const q = (s: string) => JSON.stringify(s);

/** A fibre.toml for the folder, from what is in it. */
export function initialToml(dir: string): { text: string; from: string } {
  const has = (f: string) => existsSync(join(dir, f));
  const name = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "my-app";
  const dc = [join(".devcontainer", "devcontainer.json"), ".devcontainer.json"].find(has);
  let setup: string | undefined;
  let start: string | undefined;
  let portN: number | undefined;
  let ports: number[] | undefined;
  let image: string | undefined;
  let env: Record<string, string> | undefined;
  let from = "a skeleton";
  if (dc) {
    const parsed = parseJsonc(readFileSync(join(dir, dc), "utf8"), [], { allowTrailingComma: true }) ?? {};
    const { project } = fromDevcontainer(parsed);
    ({ image, env } = project);
    setup = project.setup?.run;
    start = project.start?.run;
    portN = project.port;
    ports = project.ports;
    from = dc;
  } else if (has("package.json")) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    setup = has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : has("yarn.lock") ? "yarn install --frozen-lockfile" : has("bun.lockb") || has("bun.lock") ? "bun install" : has("package-lock.json") ? "npm ci" : "npm install";
    const scripts = pkg.scripts ?? {};
    const runner = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun run" : "npm run";
    const vite = /\bvite\b/.test(String(scripts.dev ?? "")) || !!(pkg.devDependencies?.vite ?? pkg.dependencies?.vite);
    if (scripts.dev) start = `${runner} dev${vite ? " -- --host 0.0.0.0" : ""}`;
    else if (scripts.start) start = `${runner} start`;
    portN = vite ? 5173 : 3000;
    from = "package.json";
  } else if (has("requirements.txt") || has("pyproject.toml")) {
    setup = has("requirements.txt") ? "pip install -r requirements.txt" : "pip install -e .";
    from = has("requirements.txt") ? "requirements.txt" : "pyproject.toml";
  }
  const lines = [
    `# The sandbox for this repository: \`fibre create\` here reads this file (docs: https://docs.fibre.dev/setup/fibre-toml)`,
    `name = ${q(name)}`,
    `# size = "small"            # xsmall, small, medium, large, xlarge`,
    `# runtime = "vm"            # or standard; left out, Fibre picks`,
    image ? `image = ${q(image)}` : `# image = "node:22"         # left out: Fibre's default image`,
    portN ? `port = ${portN}` : `# port = 3000               # the port its address serves`,
    ports?.length ? `ports = [${ports.join(", ")}]` : `# ports = [8000]            # more ports with their own address`,
    `# private = true            # its addresses open only with a share link`,
    `idle_timeout = "10m"`,
    `# lifetime = "7d"           # left out: kept until you delete it`,
    `# secrets = ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]   # stored secrets, protected: the sandbox holds stand-ins`,
    ``,
    `[env]`,
    ...(env && Object.keys(env).length ? Object.entries(env).map(([k, v]) => `${k} = ${q(v)}`) : [`# NODE_ENV = "development"`]),
    ``,
    `[files]`,
    `copy = true                 # this folder into the sandbox; git's ignore rules apply`,
    `# to = "/work/${name}"`,
    ``,
    `[setup]                     # once, after the files are in`,
    setup ? `run = ${q(setup)}` : `# run = "make deps"`,
    ``,
    `[start]                     # kept running, across sleep and wake`,
    start ? `run = ${q(start)}` : `# run = "make serve"`,
    `restart = true              # started again if it fails`,
    ``,
    `[hooks]                     # commands run around sleep`,
    `# before_sleep = "make save" # before it sleeps when idle, 10 seconds to finish`,
    `# after_wake = "make reconnect" # in the background, each time it wakes`,
    ``,
  ];
  return { text: lines.join("\n"), from };
}

/** A duration from the file (a number is seconds) as seconds. */
export function seconds(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "number") return v;
  const m = /^(\d+)\s*([smhd]?)$/i.exec(v.trim())!;
  return Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2].toLowerCase()];
}

export const isFolder = (p: string) => existsSync(p) && statSync(p).isDirectory();
