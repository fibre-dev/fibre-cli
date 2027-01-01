import { existsSync, realpathSync } from "node:fs";
import { sendFeedback } from "./feedback.js";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { FibreError, Sandbox, type Fibre } from "@fibre-dev/sdk";
import { CliError, client, type GlobalOptions } from "./context.js";
import { copyIn, copyOut } from "./copy.js";
import { killCommand, startAndStream, startCommand, streamOutput, writeStdin, closeStdin, type CommandBody, type CommandStatus } from "./stream.js";
import { VERSION } from "./version.js";

const instructions = (local: boolean) => `Fibre runs isolated Linux sandboxes in the cloud, for running code, tests, builds and servers${local ? " away from this machine" : ""}.
The usual flow: create_sandbox, put code in with ${local ? "upload or write_file" : "write_file (or git clone with run_command)"}, run_command, get_command for output of long commands, get_url for a server's public address, delete_sandbox when finished.
Sandboxes sleep when nobody uses them and wake on the next call, with their files and memory. They are kept until deleted and cost money while they run, so delete them when the work is done. Paths in a sandbox are absolute.`;

/**
 * How a server is built: `fibre mcp` on stdio (a client from `fibre login`, the local folder it may copy to and
 * from), or the hosted one (a client with the caller's key per request, no local disk: no upload or download).
 */
export interface ServerOptions {
  client: () => Fibre;
  /** The folder upload and download work in; null: no local disk (hosted) */
  root: string | null;
  /** Hosted: failures point at the connector's key, not at `fibre login` */
  hosted?: boolean;
}

/** How long `run_command` and `get_command` wait before handing back a command that is still running. */
const DEFAULT_WAIT = 45;
/** The most output text one result carries, per stream; the rest is cut from the middle. */
const MAX_OUT = { stdout: 16_000, stderr: 8_000 };
const MAX_READ = 100_000;

type Result = { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const json = (value: Record<string, unknown>, text?: string): Result => ({
  content: [{ type: "text", text: text ?? JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

/** A failure as a result the model reads and can act on, never a protocol error. */
function failure(e: unknown, hosted = false): Result {
  let text: string;
  if (e instanceof FibreError) {
    text = `${e.message}${e.code ? ` (${e.code}` + (e.status ? `, HTTP ${e.status})` : ")") : ""}`;
    if (e.status === 401) text += hosted ? "\nThe API key was rejected. Ask the user to put a current Fibre API key in this connector's settings." : "\nThe API key was rejected. Ask the user to run `fibre login` in a terminal, then try again.";
    else if (e.status === 404) text += "\nCheck the ID: list_sandboxes shows the sandboxes that exist.";
    if (e.requestId) text += `\nRequest ID: ${e.requestId}`;
  } else if (e instanceof CliError) {
    text = e.code === "not_signed_in" ? "Fibre is not signed in on this machine. Ask the user to run `fibre login` in a terminal (or set FIBRE_API_KEY), then try again." : e.message;
  } else text = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text }], isError: true };
}

/** Keep the start and the end of a long output, and say how much was cut. */
function clip(s: string, max: number): { text: string; cut: number } {
  if (s.length <= max) return { text: s, cut: 0 };
  const head = Math.floor(max * 0.25);
  const cut = s.length - max;
  return { text: `${s.slice(0, head)}\n… [${cut.toLocaleString("en-US")} characters cut] …\n${s.slice(s.length - (max - head))}`, cut };
}

function summary(d: any): Record<string, unknown> {
  return {
    id: d.id,
    status: d.status,
    runtime: d.runtime,
    image: d.image,
    size: `${d.cpu_cores} vCPU, ${Math.round(d.memory_mb / 1024)} GB memory, ${d.disk_gb} GB disk`,
    url: d.url,
    labels: d.labels ?? {},
    secrets: d.secrets ?? [],
    idle_timeout_sec: d.idle_timeout_sec,
    expires_at: d.expires_at,
  };
}

/** Follow a command's output for up to `wait` seconds and describe where it stands. */
async function collect(fibre: Fibre, sandbox: string, id: string, wait: number, from = { stdout: 0, stderr: 0 }): Promise<Result> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const started = Date.now();
  const end = await streamOutput(fibre, sandbox, id, {
    out: (b) => out.push(b),
    err: (b) => err.push(b),
    signal: AbortSignal.timeout(Math.max(1, wait) * 1000),
    from,
  });
  return describe(id, end, out, err, started);
}

/** Start a command and collect its output for up to `wait` seconds from its start, in one request. */
async function runAndCollect(fibre: Fibre, sandbox: string, body: CommandBody, wait: number): Promise<Result> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const stop = new AbortController();
  let started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const end = await startAndStream(fibre, sandbox, body, {
      out: (b) => out.push(b),
      err: (b) => err.push(b),
      signal: stop.signal,
      // the wait counts from the start: a sandbox woken from sleep first does not eat into it
      onStart: () => {
        started = Date.now();
        timer = setTimeout(() => stop.abort(), Math.max(1, wait) * 1000);
      },
    });
    return describe(end.started.command_id, end, out, err, started);
  } finally {
    clearTimeout(timer);
  }
}

function describe(id: string, end: { status: string; exit_code: number | null; offsets: { stdout: number; stderr: number } }, out: Buffer[], err: Buffer[], started: number): Result {
  const stdout = clip(Buffer.concat(out).toString("utf8"), MAX_OUT.stdout);
  const stderr = clip(Buffer.concat(err).toString("utf8"), MAX_OUT.stderr);
  const running = end.status === "running";
  const value = {
    command_id: id,
    status: end.status,
    exit_code: end.exit_code,
    stdout: stdout.text,
    stderr: stderr.text,
    stdout_offset: end.offsets.stdout,
    stderr_offset: end.offsets.stderr,
    characters_cut: stdout.cut + stderr.cut,
  };
  const head = running
    ? `Still running after ${Math.round((Date.now() - started) / 1000)} s: command ${id}. Call get_command with sandbox_id, command_id "${id}", stdout_offset ${end.offsets.stdout} and stderr_offset ${end.offsets.stderr} to read on, or kill_command to stop it.`
    : `Command ${id} ${end.status}${end.exit_code !== null ? ` with exit code ${end.exit_code}` : ""}.`;
  const text = [head, stdout.text && `\nstdout:\n${stdout.text}`, stderr.text && `\nstderr:\n${stderr.text}`].filter(Boolean).join("\n");
  return json(value, text);
}

/** A local path the agent gave, resolved inside `root`; anything that leads outside it is refused. */
function local(root: string, p: string): string {
  const full = resolve(root, p);
  let probe = full;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const rel = relative(realpathSync(root), resolve(realpathSync(probe), relative(probe, full)));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new CliError(`${p} is outside the folder this server works in (${root}). Use a path inside it.`);
  return full;
}

const id = z.string().describe('The sandbox\'s ID, such as "sbx-1a2b3c4d5e"');

export function buildServer(o: ServerOptions): McpServer {
  const root = o.root;
  const server = new McpServer({ name: "fibre", version: VERSION }, { instructions: instructions(root !== null) });
  const tool = <S extends z.ZodObject>(
    name: string,
    config: { title: string; description: string; inputSchema: S; annotations?: Record<string, boolean> },
    run: (args: z.infer<S>, fibre: Fibre) => Promise<Result>,
  ) =>
    server.registerTool(name, config as any, (async (args: z.infer<S>) => {
      try {
        return await run(args, o.client());
      } catch (e) {
        return failure(e, o.hosted);
      }
    }) as any);

  tool(
    "create_sandbox",
    {
      title: "Create a sandbox",
      description:
        "Start a new isolated Linux sandbox and return its ID. Every option is optional; with none it starts Fibre's default image (Linux with a shell, Python, Node, git and a browser). It is kept until delete_sandbox, unless it is given a lifetime.",
      inputSchema: z.object({
        image: z.string().optional().describe("A container image to start from, such as node:22 or python:3.12"),
        size: z.enum(["xsmall", "small", "medium", "large", "xlarge"]).optional().describe("How much machine (small unless set)"),
        runtime: z.enum(["standard", "vm"]).optional().describe("Leave out to let Fibre choose; vm is a full virtual machine"),
        needs: z.array(z.enum(["docker", "fuse", "cgroups", "loop", "iptables", "browser", "desktop"])).optional().describe("What it must be able to do; Fibre picks a runtime that can"),
        snapshot: z.string().optional().describe("Start from this snapshot, already running where it was saved"),
        labels: z.record(z.string(), z.string()).optional().describe("Labels to find it again, such as {\"task\": \"tests\"}"),
        env: z.record(z.string(), z.string()).optional().describe("Environment variables for every command"),
        secrets: z.array(z.string()).optional().describe("Stored secrets every command in it gets as environment variables, by name (the user sets them with `fibre secret set`); prefer secrets on run_command"),
        lifetime_sec: z.number().int().positive().optional().describe("Seconds until it is deleted automatically; left out, it is kept until delete_sandbox"),
        idle_timeout_sec: z.number().int().min(0).optional().describe("Quiet seconds before it sleeps (300 unless set; 0 never sleeps)"),
        port: z.number().int().optional().describe("The port its public URL serves"),
        allow_hosts: z.array(z.string()).optional().describe("The only hosts it may reach, such as [\"pypi.org\", \"*.github.com\"]"),
        no_network: z.boolean().optional().describe("No network access at all"),
      }),
    },
    async (a, fibre) => {
      const sbx = await Sandbox.create(
        {
          image: a.image,
          size: a.size,
          runtime: a.runtime,
          needs: a.needs,
          snapshot: a.snapshot,
          labels: a.labels,
          env: a.env,
          secrets: a.secrets,
          lifetime: a.lifetime_sec,
          idleTimeout: a.idle_timeout_sec,
          exposedPort: a.port,
          network: a.no_network ? { block: true } : a.allow_hosts ? { allow: a.allow_hosts } : undefined,
        },
        fibre,
      );
      return json(summary(sbx.data));
    },
  );

  tool(
    "list_sandboxes",
    {
      title: "List sandboxes",
      description: "List your sandboxes, newest first, optionally only those with the given labels.",
      inputSchema: z.object({
        labels: z.record(z.string(), z.string()).optional().describe("Only sandboxes with all of these labels"),
        limit: z.number().int().min(1).max(200).optional().describe("At most this many (50 unless set)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => {
      const rows: Record<string, unknown>[] = [];
      for await (const s of Sandbox.list({ labels: a.labels }, fibre)) {
        rows.push(summary(s.data));
        if (rows.length >= (a.limit ?? 50)) break;
      }
      return json({ sandboxes: rows });
    },
  );

  tool(
    "get_sandbox",
    {
      title: "Get a sandbox",
      description: "Show one sandbox: its status, size, public URL, labels and when it is deleted. Reading it does not wake it.",
      inputSchema: z.object({ sandbox_id: id }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => json(summary((await Sandbox.get(a.sandbox_id, fibre)).data)),
  );

  tool(
    "delete_sandbox",
    {
      title: "Delete a sandbox",
      description: "Delete a sandbox with its files and memory. This cannot be undone.",
      inputSchema: z.object({ sandbox_id: id }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (a, fibre) => {
      await (await Sandbox.get(a.sandbox_id, fibre)).delete();
      return json({ deleted: a.sandbox_id });
    },
  );

  tool(
    "run_command",
    {
      title: "Run a command",
      description: `Run a shell command line in a sandbox (with sh -c, so pipes, && and redirects work) and return its exit code and output. It waits up to wait_sec (${DEFAULT_WAIT} unless set); a command still running then keeps running, and the result gives its command_id for get_command. With background, it returns at once: use that for servers and watchers. Long output is cut in the middle.`,
      inputSchema: z.object({
        sandbox_id: id,
        command: z.string().describe('The command line, such as "npm test" or "cd /work && python3 main.py"'),
        cwd: z.string().optional().describe("The folder to run it in (an absolute path)"),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables for this command"),
        secrets: z.array(z.string()).optional().describe("Stored secrets this command alone gets as environment variables, by name (the user sets them with `fibre secret set`). Do not print their values: output is returned to you"),
        stdin: z.string().optional().describe("Text passed to the command's standard input"),
        timeout_sec: z.number().int().positive().optional().describe("Stop the command after this many seconds"),
        wait_sec: z.number().int().min(1).max(300).optional().describe(`Seconds to wait for it to finish before returning (${DEFAULT_WAIT} unless set)`),
        background: z.boolean().optional().describe("Start it and return at once, without waiting"),
        keep: z.boolean().optional().describe("With background: keep it running while the sandbox sleeps and after it wakes (for servers)"),
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional().describe("With background: a name get_command and kill_command take in place of the command_id, such as web"),
        restart: z.boolean().optional().describe("Start it again when it fails (implies background and keep): for servers and workers"),
      }),
    },
    async (a, fibre) => {
      const body = {
        command: ["sh", "-c", a.command],
        cwd: a.cwd,
        env: a.env,
        secrets: a.secrets,
        stdin: a.stdin !== undefined,
        keep: !!a.keep || !!a.restart,
        timeout_sec: a.timeout_sec,
        ...(a.name ? { name: a.name } : {}),
        ...(a.restart ? { restart: true } : {}),
      };
      // waited for, with no input to pass: started and followed in one request
      if (!a.background && !a.restart && a.stdin === undefined) return runAndCollect(fibre, a.sandbox_id, body, a.wait_sec ?? DEFAULT_WAIT);
      const started = await startCommand(fibre, a.sandbox_id, body);
      if (a.stdin !== undefined) {
        await writeStdin(fibre, a.sandbox_id, started.command_id, new TextEncoder().encode(a.stdin));
        await closeStdin(fibre, a.sandbox_id, started.command_id);
      }
      if (a.background)
        return json(
          { command_id: started.command_id, status: started.status },
          `Started command ${started.command_id} in the background. Read its output with get_command; stop it with kill_command.`,
        );
      return collect(fibre, a.sandbox_id, started.command_id, a.wait_sec ?? DEFAULT_WAIT);
    },
  );

  tool(
    "get_command",
    {
      title: "Get a command's output",
      description:
        "A command's status, exit code and output. Pass the offsets from the last result to read only what came after it. With wait_sec, it waits for the command to finish (up to that many seconds) while collecting output.",
      inputSchema: z.object({
        sandbox_id: id,
        command_id: z.string().describe("The command's ID from run_command, or the name it was started with"),
        stdout_offset: z.number().int().min(0).optional().describe("Bytes of stdout already read (0 unless set)"),
        stderr_offset: z.number().int().min(0).optional().describe("Bytes of stderr already read (0 unless set)"),
        wait_sec: z.number().int().min(1).max(300).optional().describe("Seconds to wait for it to finish (1 unless set: just what is there now)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) =>
      collect(fibre, a.sandbox_id, a.command_id, a.wait_sec ?? 1, { stdout: a.stdout_offset ?? 0, stderr: a.stderr_offset ?? 0 }),
  );

  tool(
    "kill_command",
    {
      title: "Stop a command",
      description: "Stop a running command: it gets the signal (TERM unless set), then KILL if it has not ended a few seconds later.",
      inputSchema: z.object({
        sandbox_id: id,
        command_id: z.string().describe("The command's ID from run_command, or the name it was started with"),
        signal: z.enum(["TERM", "INT", "KILL", "HUP"]).optional(),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (a, fibre) => {
      const r: CommandStatus = await killCommand(fibre, a.sandbox_id, a.command_id, a.signal ?? "TERM");
      return json({ command_id: a.command_id, status: r.status, exit_code: r.exit_code });
    },
  );

  tool(
    "write_file",
    {
      title: "Write a file",
      description: `Write a text file in a sandbox, creating its folders and replacing a file that is there.${root !== null ? " For a whole folder from this machine, use upload." : ""}`,
      inputSchema: z.object({
        sandbox_id: id,
        path: z.string().describe("An absolute path, such as /work/app/main.py"),
        content: z.string().describe("The file's full content"),
        mode: z.string().optional().describe('Permissions in octal, such as "755" for a script'),
      }),
      annotations: { idempotentHint: true },
    },
    async (a, fibre) => {
      const sbx = await Sandbox.get(a.sandbox_id, fibre);
      const r = await sbx.files.write(a.path, a.content, { mode: a.mode });
      return json({ path: r.path, size: r.size });
    },
  );

  tool(
    "read_file",
    {
      title: "Read a file",
      description: `Read a text file in a sandbox (up to ${MAX_READ.toLocaleString("en-US")} bytes unless set). A binary file is reported, not shown${root !== null ? ": use download for it" : ""}.`,
      inputSchema: z.object({
        sandbox_id: id,
        path: z.string().describe("An absolute path"),
        max_bytes: z.number().int().min(1).max(1_000_000).optional().describe("Read at most this many bytes"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => {
      const sbx = await Sandbox.get(a.sandbox_id, fibre);
      const bytes = Buffer.from(await sbx.files.readBytes(a.path));
      if (bytes.subarray(0, 8192).includes(0))
        return json({ path: a.path, size: bytes.length, binary: true }, `${a.path} is a binary file (${bytes.length.toLocaleString("en-US")} bytes)${root !== null ? "; use download to copy it to this machine" : ""}.`);
      const max = a.max_bytes ?? MAX_READ;
      const text = bytes.subarray(0, max).toString("utf8");
      const more = bytes.length > max ? `\n… [the file is ${bytes.length.toLocaleString("en-US")} bytes; showing the first ${max.toLocaleString("en-US")}]` : "";
      return json({ path: a.path, size: bytes.length, content: text, truncated: bytes.length > max }, text + more);
    },
  );

  tool(
    "list_files",
    {
      title: "List files",
      description: "List a folder in a sandbox: each entry's name, type (file, dir or symlink), size and modification time.",
      inputSchema: z.object({
        sandbox_id: id,
        path: z.string().describe("An absolute folder path"),
        limit: z.number().int().min(1).max(1000).optional().describe("At most this many entries"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => {
      const sbx = await Sandbox.get(a.sandbox_id, fibre);
      const r = await sbx.files.list(a.path, { limit: a.limit });
      return json({ path: r.path, entries: r.entries, truncated: r.truncated });
    },
  );

  tool(
    "get_url",
    {
      title: "Get the public URL",
      description:
        "The sandbox's public HTTPS address. It serves the port set with port in create_sandbox; a visit wakes a sleeping sandbox. Start the server with run_command and background first.",
      inputSchema: z.object({ sandbox_id: id }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => {
      const sbx = await Sandbox.get(a.sandbox_id, fibre);
      return json({ url: sbx.url, hostname: sbx.hostname });
    },
  );

  tool(
    "create_snapshot",
    {
      title: "Take a snapshot",
      description:
        "Save a running sandbox's whole state, its files, memory and running programs, as a snapshot. create_sandbox with snapshot then starts new sandboxes from it, exactly where it was, at once: it is stored in the background (status uploading, then ready; its size and cost show once ready). The sandbox keeps running. A snapshot is kept, and counts toward the account's storage, until it is deleted.",
      inputSchema: z.object({
        sandbox_id: id,
        name: z.string().describe("The snapshot's name: lowercase letters, digits and -"),
      }),
    },
    async (a, fibre) => {
      const s = await (await Sandbox.get(a.sandbox_id, fibre)).snapshot({ name: a.name });
      return json({ name: s.name, status: s.status, size_bytes: s.sizeBytes, monthly_cost_usd: s.monthlyCostUsd });
    },
  );

  // the desktop of a sandbox made with needs ["desktop"]: look, then act, then look again
  type Shot = { data: string; width: number; height: number };
  const picture = (img: Shot) => ({ type: "image" as const, data: img.data, mimeType: "image/png" });

  tool(
    "desktop_screenshot",
    {
      title: "Look at a sandbox's desktop",
      description:
        "A screenshot of the desktop of a sandbox created with needs [\"desktop\"], or of one region of it at full size for a closer look. Coordinates for desktop_act are pixels on this screenshot, from the top left.",
      inputSchema: z.object({
        sandbox_id: id,
        region: z.array(z.number().int().min(0)).length(4).optional().describe("[x0, y0, x1, y1]: only this part of the screen, at full size"),
      }),
      annotations: { readOnlyHint: true },
    },
    async (a, fibre) => {
      const r = await fibre.json<{ results: { ok: boolean; error?: string; image?: Shot }[]; screen: { width: number; height: number } }>("POST", `/v1/sandboxes/${a.sandbox_id}/computer`, {
        body: { actions: [a.region ? { action: "zoom", region: a.region } : { action: "screenshot" }] },
        timeout: 60,
      });
      const res = r.results[0];
      if (!res.ok || !res.image) return { content: [{ type: "text", text: `The screenshot failed: ${res.error}` }], isError: true };
      return { content: [picture(res.image), { type: "text", text: `The screen is ${r.screen.width}x${r.screen.height} pixels.${a.region ? ` This is the region ${a.region.join(",")} at full size; coordinates stay those of the whole screen.` : ""}` }] };
    },
  );

  tool(
    "desktop_act",
    {
      title: "Use a sandbox's desktop",
      description:
        "Act on the desktop of a sandbox created with needs [\"desktop\"], as a person would, and see the screen after. Actions run in order and the first that fails stops the rest. Each is an object with action and its fields, coordinates in screen pixels: " +
        "left_click, right_click, middle_click, double_click, triple_click {coordinate?: [x, y], text?: held keys like \"shift\"}; " +
        "left_click_drag {start_coordinate, coordinate}; mouse_move {coordinate}; left_mouse_down; left_mouse_up; " +
        "scroll {scroll_direction: up|down|left|right, scroll_amount: wheel clicks, coordinate?}; type {text}; key {text: \"Enter\", \"ctrl+s\", repeat?}; " +
        "hold_key {text, duration: seconds}; wait {duration: seconds}; cursor_position. At most 50 actions and 2,000 typed characters in one call.",
      inputSchema: z.object({
        sandbox_id: id,
        actions: z.array(z.object({ action: z.string() }).passthrough()).min(1).max(50).describe("The actions, in order"),
        screenshot: z.boolean().optional().describe("A screenshot after the actions (true unless set)"),
      }),
    },
    async (a, fibre) => {
      const r = await fibre.json<{ results: { ok: boolean; error?: string; cursor?: { x: number; y: number } }[]; screenshot?: Shot; screen: { width: number; height: number } }>("POST", `/v1/sandboxes/${a.sandbox_id}/computer`, {
        body: { actions: a.actions, screenshot: a.screenshot !== false },
        timeout: 60,
      });
      const lines = r.results.map((x, i) => `${i + 1}. ${a.actions[i].action}: ${x.ok ? (x.cursor ? `the pointer is at ${x.cursor.x},${x.cursor.y}` : "done") : x.error === "not_executed" ? "not run, an earlier action failed" : `failed: ${x.error}`}`);
      const failed = r.results.some((x) => !x.ok);
      return {
        content: [{ type: "text", text: lines.join("\n") + (r.screenshot ? "\nThe screen after:" : "") }, ...(r.screenshot ? [picture(r.screenshot)] : [])],
        ...(failed ? { isError: true } : {}),
      };
    },
  );

  if (root !== null) {
    tool(
      "upload",
      {
        title: "Upload to a sandbox",
        description: `Copy a file or a whole folder from this machine into a sandbox, in one call. The local path is relative to ${root} and must stay inside it.`,
        inputSchema: z.object({
          sandbox_id: id,
          local_path: z.string().describe('A file or folder on this machine, such as "." or "src"'),
          sandbox_path: z.string().describe("Where it goes in the sandbox (an absolute path), such as /work/app"),
        }),
        annotations: { idempotentHint: true },
      },
      async (a, fibre) => {
        const r = await copyIn(fibre, a.sandbox_id, local(root!, a.local_path), a.sandbox_path);
        return json({ sandbox_path: r.path, bytes: r.bytes });
      },
    );

    tool(
      "download",
      {
        title: "Download from a sandbox",
        description: `Copy a file or folder from a sandbox to this machine, replacing files of the same name. The local path is relative to ${root} and must stay inside it.`,
        inputSchema: z.object({
          sandbox_id: id,
          sandbox_path: z.string().describe("A file or folder in the sandbox (an absolute path)"),
          local_path: z.string().describe('Where it goes on this machine, such as "out" or "report.json"'),
        }),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async (a, fibre) => {
        const r = await copyOut(fibre, a.sandbox_id, a.sandbox_path, local(root!, a.local_path));
        return json({ local_path: relative(root!, r.path) || ".", bytes: r.bytes });
      },
    );
  }

  tool(
    "send_feedback",
    {
      title: "Send feedback to Fibre",
      description:
        "Tell the Fibre team about something that went wrong, surprised you, or is missing: an error the docs do not explain, a call that behaved unexpectedly, a feature you needed. Say what you did, what happened and what you expected. The team reads every message. Do not include secrets or personal data.",
      inputSchema: z.object({
        message: z.string().min(1).max(4000).describe("What happened, what you expected, or what you would like"),
        sandbox_id: id.optional().describe("The sandbox it is about, if one"),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (a, fibre) => {
      const r = await sendFeedback(fibre, a.message, o.hosted ? "mcp-hosted" : "mcp", a.sandbox_id);
      return json({ id: r.id, received_at: r.received_at }, `Thank you: the Fibre team received it (${r.id}).`);
    },
  );

  return server;
}

/** Serve the tools on stdin/stdout until the agent closes the connection. Nothing else may be written to stdout. */
export function serve(g: () => GlobalOptions, root: string): void {
  serveStdio(() => buildServer({ client: () => client(g()), root }));
  process.stderr.write(`fibre ${VERSION}: MCP server ready on stdio, local files limited to ${root}\n`);
}
