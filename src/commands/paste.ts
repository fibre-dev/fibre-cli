import { Command } from "commander";
import { clipboardImage, copyText } from "../clipboard.js";
import { CliError, EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson } from "../output.js";

/**
 * `fibre paste`: the image on this computer's clipboard (a screenshot) into a sandbox, its path put on the clipboard to
 * paste into any agent or editor there. For Claude Code, Ctrl+V works on its own in `fibre shell` and `fibre ssh`.
 */
export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("paste")
    .description("Send the image on your clipboard (a screenshot) into a sandbox and put its path on your clipboard")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--dir <dir>", "where in the sandbox (/tmp if left out)", "/tmp")
    .addHelpText(
      "after",
      `
Take a screenshot to your clipboard, run this in another terminal tab, then paste the path into your agent:
  fibre paste my-app          /tmp/fibre-paste-20261230-091502.png, and the path on your clipboard

In Claude Code, Ctrl+V pastes the screenshot directly when you are in fibre shell or fibre ssh.`,
    )
    .action(async (nameOrId: string, o) => {
      const image = clipboardImage();
      if (!image) {
        throw new CliError(
          process.platform === "linux"
            ? "No image on your clipboard (reading it needs wl-paste or xclip). Copy a screenshot first."
            : "No image on your clipboard. Copy a screenshot first (on a Mac: Cmd+Ctrl+Shift+4).",
          EXIT.usage,
        );
      }
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      const path = `${String(o.dir).replace(/\/+$/, "")}/fibre-paste-${stamp}.png`;
      await fibre.fetch("PUT", `/v1/sandboxes/${id}/files/content`, { query: { path }, raw: new Uint8Array(image), headers: { "content-type": "application/octet-stream" } });
      const copied = copyText(path);
      if (g().json) return printJson({ path, bytes: image.length, copied });
      process.stdout.write(`${path}\n`);
      process.stderr.write(dim(copied ? "The path is on your clipboard: paste it into your agent." : "Paste this path into your agent.") + "\n");
    });
}
