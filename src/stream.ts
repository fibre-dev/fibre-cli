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
  /** a name the command's routes take in place of its ID */
  name?: string;
  /** start a kept command again when it exits with a non-zero code */
  restart?: boolean;
  /** with restart: at most this many times (0: no limit) */
  max_restarts?: number;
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

type Writers = { stdout: (b: Buffer) => void; stderr: (b: Buffer) => void };
type End = { status: string; exit_code: number | null };

/**
 * Write the output lines of one answer and return its end line, if it came. The answer is read to its close, the
 * end line included: one closed unread drops its connection, and the next request pays a new one.
 */
async function writeLines(lines: AsyncIterable<any>, write: Writers, offsets: { stdout: number; stderr: number }): Promise<End | undefined> {
  let end: End | undefined;
  for await (const line of lines) {
    if (line.event === "end") end = { status: line.status, exit_code: line.exit_code ?? null };
    if (line.stream !== "stdout" && line.stream !== "stderr") continue;
    const stream = line.stream as "stdout" | "stderr";
    let bytes = line.encoding === "base64" ? Buffer.from(line.data, "base64") : Buffer.from(line.data, "utf8");
    const skip = offsets[stream] - line.offset;
    if (skip > 0) bytes = bytes.subarray(skip);
    offsets[stream] = Math.max(offsets[stream], line.offset + (line.encoding === "base64" ? Buffer.from(line.data, "base64").length : Buffer.byteLength(line.data)));
    if (bytes.length) write[stream](bytes);
  }
  return end;
}

async function readLogs(
  fibre: Fibre,
  sandbox: string,
  id: string,
  follow: boolean,
  write: Writers,
  offsets: { stdout: number; stderr: number },
  signal: AbortSignal | undefined,
): Promise<End> {
  for (let attempt = 0; ; attempt++) {
    const res = await fibre.fetch("GET", `${commandPath(sandbox, id)}/logs`, {
      query: { follow: follow ? 1 : undefined, stdout_offset: offsets.stdout, stderr_offset: offsets.stderr },
      timeout: follow ? 0 : undefined,
      signal,
    });
    const end = await writeLines(ndjson(res), write, offsets);
    if (end) return end;
    const now = await fibre.json<CommandStatus>("GET", commandPath(sandbox, id), { signal });
    if (!follow || now.status !== "running" || attempt >= 5) return { status: now.status, exit_code: now.exit_code };
  }
}

/**
 * Start a command and follow its output in the same request (`follow=1`): `onStart` gets the command as soon as it
 * has started, its output goes to `out` and `err`, and its end comes back as with `streamOutput`. An API without it
 * answers with the command alone, whose output is then followed with a request of its own; a stream cut short is
 * picked up from its offsets.
 */
export async function startAndStream(
  fibre: Fibre,
  sandbox: string,
  body: CommandBody,
  o: { out?: (b: Buffer) => void; err?: (b: Buffer) => void; signal?: AbortSignal; onStart?: (started: CommandStatus) => void } = {},
): Promise<{ started: CommandStatus; status: string; exit_code: number | null; offsets: { stdout: number; stderr: number } }> {
  const write = { stdout: o.out ?? ((b: Buffer) => process.stdout.write(b)), stderr: o.err ?? ((b: Buffer) => process.stderr.write(b)) };
  const offsets = { stdout: 0, stderr: 0 };
  const res = await fibre.fetch("POST", `/v1/sandboxes/${encodeURIComponent(sandbox)}/commands`, { body, query: { follow: 1 }, timeout: 0, signal: o.signal });
  let started: CommandStatus;
  if ((res.headers.get("content-type") ?? "").includes("ndjson")) {
    const lines = ndjson(res);
    const first = await lines.next();
    if (first.done) throw new Error("The connection closed before the command started.");
    const { event: _, ...command } = first.value;
    started = command as CommandStatus;
    o.onStart?.(started);
    try {
      const end = await writeLines(lines, write, offsets);
      if (end) return { started, ...end, offsets };
    } catch (e) {
      if (o.signal?.aborted) return { started, status: "running", exit_code: null, offsets };
      // the connection dropped: picked up below, from the offsets
    }
  } else {
    started = (await res.json()) as CommandStatus;
    o.onStart?.(started);
  }
  return { started, ...(await streamOutput(fibre, sandbox, started.command_id, { out: o.out, err: o.err, signal: o.signal, from: offsets })) };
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
  let id = "";
  let interrupted = false;
  const onInterrupt = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    process.stderr.write("\nStopping the command (Ctrl-C again to leave it running)…\n");
    killCommand(fibre, sandbox, id, "INT").catch(() => {});
  };

  let feeding: Promise<void> = Promise.resolve();
  try {
    // started and followed in one request; Ctrl-C and this process's input reach it once it has started
    const end = await startAndStream(fibre, sandbox, body, {
      onStart: (started) => {
        id = started.command_id;
        process.on("SIGINT", onInterrupt);
        if (body.stdin) {
          feeding = (async () => {
            for await (const piece of process.stdin as AsyncIterable<Buffer>) await writeStdin(fibre, sandbox, id, piece);
            await closeStdin(fibre, sandbox, id);
          })().catch(() => {});
        }
      },
    });
    await Promise.race([feeding, Promise.resolve()]);
    if (end.exit_code !== null && end.exit_code !== undefined) return end.exit_code;
    return end.status === "exited" ? 0 : 1;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}
