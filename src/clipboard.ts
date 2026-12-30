import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * This computer's clipboard: its image as PNG bytes (for `fibre paste`, and the clipboard bridge of `fibre shell` /
 * `fibre ssh`), and text written to it. macOS through AppleScript, Linux through wl-paste or xclip, Windows through
 * PowerShell. Null when there is no image, or no way to read one here.
 */
export function clipboardImage(): Buffer | null {
  const dir = mkdtempSync(join(tmpdir(), "fibre-clip-"));
  const file = join(dir, "clip.png");
  try {
    if (process.platform === "darwin") {
      const r = spawnSync("osascript", [
        "-e", "try",
        "-e", "set d to (the clipboard as «class PNGf»)",
        "-e", `set f to open for access POSIX file "${file}" with write permission`,
        "-e", "set eof f to 0",
        "-e", "write d to f",
        "-e", "close access f",
        "-e", 'return "ok"',
        "-e", "on error",
        "-e", 'return "none"',
        "-e", "end try",
      ], { encoding: "utf8", timeout: 10_000 });
      return r.stdout?.trim() === "ok" ? readFileSync(file) : null;
    }
    if (process.platform === "win32") {
      const script = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); 'ok' } else { 'none' }`;
      const r = spawnSync("powershell", ["-NoProfile", "-STA", "-Command", script], { encoding: "utf8", timeout: 15_000 });
      return r.stdout?.trim() === "ok" ? readFileSync(file) : null;
    }
    const tries: [string, string[]][] = process.env.WAYLAND_DISPLAY
      ? [["wl-paste", ["--no-newline", "--type", "image/png"]], ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]]
      : [["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]], ["wl-paste", ["--no-newline", "--type", "image/png"]]];
    for (const [cmd, args] of tries) {
      const r = spawnSync(cmd, args, { timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
      if (!r.error && r.status === 0 && r.stdout?.length && isPng(r.stdout)) return r.stdout;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isPng = (b: Buffer) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

/** Put text on this computer's clipboard; false when there is no way to here. */
export function copyText(text: string): boolean {
  const tries: [string, string[]][] =
    process.platform === "darwin" ? [["pbcopy", []]]
    : process.platform === "win32" ? [["powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"]]]
    : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { input: text, timeout: 10_000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}
