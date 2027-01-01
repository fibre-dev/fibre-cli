import { Command } from "commander";
import { readFileSync, writeFileSync } from "node:fs";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson } from "../output.js";

/**
 * `fibre computer`: drive the desktop of a sandbox made with `--needs desktop`, as computer-use models do: look at the
 * screen, click, type, press keys, scroll. Coordinates are screen pixels from the top left. `act` runs a whole list
 * of actions in one call (the names and fields of Claude's computer-use tool); the first that fails stops the rest.
 */
interface ActionResult { ok: boolean; error?: string; cursor?: { x: number; y: number }; image?: { data: string; width: number; height: number } }
interface ComputerResult { results: ActionResult[]; screenshot?: { data: string; width: number; height: number }; cursor?: { x: number; y: number }; screen: { width: number; height: number } }

const int = (v: string, what: string): number => {
  if (!/^\d+$/.test(v)) throw new CliError(`${what} must be a whole number of pixels, not "${v}"`, EXIT.usage);
  return Number(v);
};
const point = (v: string, what: string): [number, number] => {
  const m = /^(\d+),(\d+)$/.exec(v);
  if (!m) throw new CliError(`${what} is x,y in pixels, such as 640,400`, EXIT.usage);
  return [Number(m[1]), Number(m[2])];
};

export function register(program: Command, g: () => GlobalOptions): void {
  const computer = program
    .command("computer")
    .description("Drive a sandbox's desktop (--needs desktop): screenshots, clicks, typing, keys, scrolling")
    .addHelpText(
      "after",
      `
Examples:
  fibre computer screenshot my-desk -o screen.png          the screen as a PNG
  fibre computer screenshot my-desk --region 0,0,640,400   one part of it, at full size
  fibre computer click my-desk 640 400                     click at x=640, y=400
  fibre computer click my-desk 640 400 --double
  fibre computer type my-desk "hello from an agent"
  fibre computer key my-desk ctrl+l
  fibre computer scroll my-desk down 5 --at 640,400
  fibre computer act my-desk turn.json --screenshot after.png   a model's whole turn in one call

Coordinates are pixels from the top left of the screen (1280x800 on the standard desktop).`,
    );

  /** One action; prints "ok" (or the JSON answer), fails with the desktop's reason. */
  async function one(id: string, action: Record<string, unknown>, show?: (r: ActionResult) => string) {
    const fibre = client(g());
    const sid = await sandboxId(fibre, id);
    const r = await fibre.json<ComputerResult>("POST", `/v1/sandboxes/${sid}/computer`, { body: { actions: [action] }, timeout: 60 });
    const res = r.results[0];
    if (g().json) return printJson(res);
    if (!res.ok) throw new CliError(res.error ?? "the action failed", EXIT.failed);
    process.stdout.write(`${show ? show(res) : "ok"}\n`);
  }

  computer
    .command("screenshot")
    .description("Save the screen as a PNG, or one region of it at full size")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("-o, --output <file>", "where to save it", "screen.png")
    .option("--region <x0,y0,x1,y1>", "only this part of the screen, at full size (for a closer look)")
    .action(async (id: string, o: { output: string; region?: string }) => {
      if (o.region !== undefined && !/^\d+,\d+,\d+,\d+$/.test(o.region)) throw new CliError("--region is x0,y0,x1,y1 in pixels, such as 0,0,640,400", EXIT.usage);
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      const res = await fibre.fetch("GET", `/v1/sandboxes/${sid}/computer/screenshot`, { query: { region: o.region } });
      const png = new Uint8Array(await res.arrayBuffer());
      writeFileSync(o.output, png);
      const screen = { width: Number(res.headers.get("x-screen-width")), height: Number(res.headers.get("x-screen-height")) };
      if (g().json) return printJson({ path: o.output, bytes: png.byteLength, screen });
      process.stdout.write(`${o.output}\n`);
      process.stderr.write(dim(`${png.byteLength} bytes; the screen is ${screen.width}x${screen.height}`) + "\n");
    });

  computer
    .command("click")
    .description("Click at a point (or where the pointer is)")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("[x]", "pixels from the left")
    .argument("[y]", "pixels from the top")
    .option("--right", "the right button")
    .option("--middle", "the middle button")
    .option("--double", "a double click")
    .option("--triple", "a triple click (selects a line)")
    .option("--hold <keys>", "keys held during the click, such as shift or ctrl+alt")
    .action(async (id: string, x: string | undefined, y: string | undefined, o) => {
      if ((x === undefined) !== (y === undefined)) throw new CliError("give both x and y, or neither (to click where the pointer is)", EXIT.usage);
      const action = o.triple ? "triple_click" : o.double ? "double_click" : o.right ? "right_click" : o.middle ? "middle_click" : "left_click";
      await one(id, { action, ...(x !== undefined ? { coordinate: [int(x, "x"), int(y!, "y")] } : {}), ...(o.hold ? { text: o.hold } : {}) });
    });

  computer
    .command("move")
    .description("Move the pointer")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<x>", "pixels from the left")
    .argument("<y>", "pixels from the top")
    .action(async (id: string, x: string, y: string) => one(id, { action: "mouse_move", coordinate: [int(x, "x"), int(y, "y")] }));

  computer
    .command("drag")
    .description("Press the left button at one point, move to another, let go")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<from>", "x,y where it starts")
    .argument("<to>", "x,y where it ends")
    .action(async (id: string, from: string, to: string) => one(id, { action: "left_click_drag", start_coordinate: point(from, "<from>"), coordinate: point(to, "<to>") }));

  computer
    .command("scroll")
    .description("Scroll by wheel clicks")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<direction>", "up, down, left or right")
    .argument("[amount]", "wheel clicks", "3")
    .option("--at <x,y>", "where to scroll (where the pointer is if left out)")
    .action(async (id: string, direction: string, amount: string, o: { at?: string }) => {
      if (!["up", "down", "left", "right"].includes(direction)) throw new CliError(`"${direction}" is not a direction: up, down, left or right`, EXIT.usage);
      await one(id, { action: "scroll", scroll_direction: direction, scroll_amount: int(amount, "amount"), ...(o.at ? { coordinate: point(o.at, "--at") } : {}) });
    });

  computer
    .command("type")
    .description("Type text where the focus is, as a person would")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<text...>", "the text (several words are joined with spaces)")
    .action(async (id: string, words: string[]) => one(id, { action: "type", text: words.join(" ") }));

  computer
    .command("key")
    .description("Press a key or a combination, such as Enter, ctrl+s or ctrl+shift+t")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<keys>", "the key, or keys joined with +")
    .option("--repeat <n>", "press it n times")
    .action(async (id: string, keys: string, o: { repeat?: string }) => one(id, { action: "key", text: keys, ...(o.repeat ? { repeat: int(o.repeat, "--repeat") } : {}) }));

  computer
    .command("cursor")
    .description("Where the pointer is")
    .argument("<sandbox>", SANDBOX_ARG)
    .action(async (id: string) => one(id, { action: "cursor_position" }, (r) => `${r.cursor!.x},${r.cursor!.y}`));

  computer
    .command("act")
    .description("Run a list of actions in one call, in order; the first that fails stops the rest")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<file>", 'a JSON file of actions, or - for stdin: [{"action": "left_click", "coordinate": [640, 400]}, …] or {"actions": […]}')
    .option("--screenshot <file>", "save a screenshot taken after the actions")
    .action(async (id: string, file: string, o: { screenshot?: string }) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
      } catch (e: any) {
        throw new CliError(`${file === "-" ? "stdin" : file} is not JSON: ${e.message}`, EXIT.usage);
      }
      const actions = Array.isArray(parsed) ? parsed : (parsed as any)?.actions;
      if (!Array.isArray(actions)) throw new CliError("give a JSON list of actions, or an object with an actions list", EXIT.usage);
      const fibre = client(g());
      const sid = await sandboxId(fibre, id);
      const r = await fibre.json<ComputerResult>("POST", `/v1/sandboxes/${sid}/computer`, { body: { actions, ...(o.screenshot ? { screenshot: true } : {}) }, timeout: 60 });
      if (o.screenshot && r.screenshot) writeFileSync(o.screenshot, Buffer.from(r.screenshot.data, "base64"));
      if (g().json) return printJson({ ...r, ...(r.screenshot ? { screenshot: { path: o.screenshot, width: r.screenshot.width, height: r.screenshot.height } } : {}), results: r.results.map((x) => (x.image ? { ...x, image: { width: x.image.width, height: x.image.height } } : x)) });
      r.results.forEach((x, i) => {
        const a = actions[i]?.action ?? "?";
        process.stdout.write(`${i + 1}. ${a}: ${x.ok ? (x.cursor ? `${x.cursor.x},${x.cursor.y}` : x.image ? `image ${x.image.width}x${x.image.height}` : "ok") : x.error === "not_executed" ? "not run (an earlier action failed)" : `failed: ${x.error}`}\n`);
      });
      if (o.screenshot && r.screenshot) process.stderr.write(dim(`screenshot after: ${o.screenshot}`) + "\n");
      if (r.results.some((x) => !x.ok)) throw new CliError("an action failed", EXIT.failed);
    });
}
