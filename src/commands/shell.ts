import { Command } from "commander";
import { dim } from "../output.js";
import { costLine, statsOf } from "./top.js";
import type { Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { sshShell } from "./ssh.js";

/**
 * An interactive terminal in a sandbox, over a WebSocket: a single-use ticket first, then JSON frames with
 * base64 data both ways (`input` and `resize` out; `output` and `exit` back). Resolves with the shell's exit code.
 */
export async function openShell(fibre: Fibre, id: string): Promise<number> {
  const { ticket } = await fibre.json<{ ticket: string }>("POST", `/v1/sandboxes/${encodeURIComponent(id)}/shell/ticket`);
  const url = `${fibre.baseUrl.replace(/^http/, "ws")}/v1/sandboxes/${encodeURIComponent(id)}/shell?ticket=${encodeURIComponent(ticket)}`;
  if (typeof WebSocket === "undefined") throw new CliError("This Node.js has no WebSocket support: use Node 22 or later, or the standalone fibre binary.", EXIT.failed);

  const ws = new WebSocket(url);
  const stdin = process.stdin;
  const raw = !!stdin.isTTY;

  return new Promise<number>((resolve, reject) => {
    let exitCode: number | null = null;
    const send = (frame: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(frame));
    const resize = () => send({ type: "resize", cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
    const onInput = (b: Buffer) => send({ type: "input", data: b.toString("base64") });

    const cleanup = () => {
      stdin.off("data", onInput);
      process.stdout.off("resize", resize);
      if (raw) stdin.setRawMode(false);
      stdin.pause();
    };

    ws.addEventListener("open", () => {
      if (raw) stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onInput);
      process.stdout.on("resize", resize);
      resize();
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      const frame = JSON.parse(String(ev.data));
      if (frame.type === "output") process.stdout.write(Buffer.from(frame.data, "base64"));
      else if (frame.type === "exit") {
        exitCode = frame.code;
        ws.close();
      }
    });
    ws.addEventListener("close", (ev: CloseEvent) => {
      cleanup();
      if (exitCode === null && ev.code !== 1000) reject(new CliError(`The shell closed: ${ev.reason || `code ${ev.code}`}`, EXIT.failed));
      else resolve(exitCode ?? 0);
    });
    ws.addEventListener("error", () => {
      // a "close" event follows with the reason
    });
  });
}

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("shell")
    .description("Open an interactive shell in a sandbox (wakes it if it is asleep)")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--no-ssh", "use Fibre's own terminal instead of SSH")
    .option("--no-paste", "no clipboard bridge: Ctrl+V of an image inside cannot read this computer's clipboard")
    .action(async (id: string, o) => {
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      const before = g().json ? null : await statsOf(fibre, sid);
      const t0 = Date.now();
      const viaSsh = o.ssh === false ? null : await sshShell(fibre, sid, o.paste !== false);
      process.exitCode = viaSsh ?? (await openShell(fibre, sid));
      // what the session cost: the sandbox's cost before and after it
      const line = before && costLine("this session", id, (Date.now() - t0) / 1000, before, await statsOf(fibre, sid));
      if (line) process.stderr.write(dim(line) + "\n");
    });
}
