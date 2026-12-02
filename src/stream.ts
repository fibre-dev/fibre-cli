import type { Fibre } from "@fibre-dev/sdk";

export interface CommandBody {
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** stored secrets this command alone gets as environment variables, by name */
  secrets?: string[];
  stdin?: boolean;
  keep?: boolean;
  timeout_sec?: number;
}

export interface CommandStatus {
  command_id: string;
  status: string;
  exit_code: number | null;
  [key: string]: unknown;
}

export const startCommand = (fibre: Fibre, sandbox: string, body: CommandBody) =>
  fibre.json<CommandStatus>("POST", `/v1/sandboxes/${encodeURIComponent(sandbox)}/commands`, { body });

const commandPath = (sandbox: string, id: string) =>
  `/v1/sandboxes/${encodeURIComponent(sandbox)}/commands/${encodeURIComponent(id)}`;

/** The lines of a newline-delimited JSON answer, parsed, as they arrive. */
async function* ndjson(res: Response): AsyncGenerator<any> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(piece, { stream: true });
    let i: number;
    while ((i = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, i).trim();
      buffered = buffered.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffered.trim()) yield JSON.parse(buffered);
}

/**
 * Write a command's output, byte for byte, to `out` and `err` as it is produced, until it ends. Binary output
 * (sent base64-encoded) is decoded. A dropped connection is picked up again from the last byte received, so
 * nothing is lost or repeated. Returns the command's final status and exit code, and the byte offsets reached.
 *
 * With `signal`, it stops early when the signal fires and reports the command as still `running`; passing the
 * offsets back in `from` carries on where it stopped.
 */
export async function streamOutput(
  fibre: Fibre,
  sandbox: string,
  id: string,
  o: {
    follow?: boolean;
    out?: (b: Buffer) => void;
    err?: (b: Buffer) => void;
    signal?: AbortSignal;
    from?: { stdout: number; stderr: number };
  } = {},
): Promise<{ status: string; exit_code: number | null; offsets: { stdout: number; stderr: number } }> {
  const follow = o.follow ?? true;
  const write = { stdout: o.out ?? ((b: Buffer) => process.stdout.write(b)), stderr: o.err ?? ((b: Buffer) => process.stderr.write(b)) };
  const offsets = { stdout: o.from?.stdout ?? 0, stderr: o.from?.stderr ?? 0 };
  try {
    return { ...(await readLogs(fibre, sandbox, id, follow, write, offsets, o.signal)), offsets };
  } catch (e) {
    if (o.signal?.aborted) return { status: "running", exit_code: null, offsets };
    throw e;
  }
}

async function readLogs(
  fibre: Fibre,
  sandbox: string,
  id: string,
  follow: boolean,
  write: { stdout: (b: Buffer) => void; stderr: (b: Buffer) => void },
  offsets: { stdout: number; stderr: number },
  signal: AbortSignal | undefined,
): Promise<{ status: string; exit_code: number | null }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fibre.fetch("GET", `${commandPath(sandbox, id)}/logs`, {
      query: { follow: follow ? 1 : undefined, stdout_offset: offsets.stdout, stderr_offset: offsets.stderr },
      timeout: follow ? 0 : undefined,
      signal,
    });
    for await (const line of ndjson(res)) {
      if (line.event === "end") return { status: line.status, exit_code: line.exit_code ?? null };
      if (line.stream !== "stdout" && line.stream !== "stderr") continue;
      const stream = line.stream as "stdout" | "stderr";
      let bytes = line.encoding === "base64" ? Buffer.from(line.data, "base64") : Buffer.from(line.data, "utf8");
      const skip = offsets[stream] - line.offset;
      if (skip > 0) bytes = bytes.subarray(skip);
      offsets[stream] = Math.max(offsets[stream], line.offset + (line.encoding === "base64" ? Buffer.from(line.data, "base64").length : Buffer.byteLength(line.data)));
      if (bytes.length) write[stream](bytes);
    }
    const now = await fibre.json<CommandStatus>("GET", commandPath(sandbox, id), { signal });
    if (!follow || now.status !== "running" || attempt >= 5) return { status: now.status, exit_code: now.exit_code };
  }
}

export const writeStdin = (fibre: Fibre, sandbox: string, id: string, data: Uint8Array) =>
  fibre.json("POST", `${commandPath(sandbox, id)}/stdin`, { raw: data as unknown as BodyInit, headers: { "content-type": "application/octet-stream" } });

export const closeStdin = (fibre: Fibre, sandbox: string, id: string) =>
  fibre.json("POST", `${commandPath(sandbox, id)}/stdin/close`);

export const killCommand = (fibre: Fibre, sandbox: string, id: string, signal = "TERM") =>
  fibre.json<CommandStatus>("POST", `${commandPath(sandbox, id)}/kill`, { body: { signal } });

/**
 * Run a command in a sandbox as if it ran here: its output on this terminal's stdout and stderr, this process's
 * input piped to it when `stdin` is set, Ctrl-C passed on to it. Returns its exit code (128 + signal when killed).
 */
export async function runAttached(fibre: Fibre, sandbox: string, body: CommandBody): Promise<number> {
  const started = await startCommand(fibre, sandbox, body);
  const id = started.command_id;

  let interrupted = false;
  const onInterrupt = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    process.stderr.write("\nStopping the command (Ctrl-C again to leave it running)…\n");
    killCommand(fibre, sandbox, id, "INT").catch(() => {});
  };
  process.on("SIGINT", onInterrupt);

  let feeding: Promise<void> = Promise.resolve();
  if (body.stdin) {
    feeding = (async () => {
      for await (const piece of process.stdin as AsyncIterable<Buffer>) await writeStdin(fibre, sandbox, id, piece);
      await closeStdin(fibre, sandbox, id);
    })().catch(() => {});
  }

  try {
    const end = await streamOutput(fibre, sandbox, id);
    await Promise.race([feeding, Promise.resolve()]);
    if (end.exit_code !== null && end.exit_code !== undefined) return end.exit_code;
    return end.status === "exited" ? 0 : 1;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}
