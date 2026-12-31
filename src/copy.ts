import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { randomBytes } from "node:crypto";
import { Sandbox, type Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT } from "./context.js";

/**
 * Run the local `tar` (macOS, Linux and Windows 10+ all have one). On macOS, COPYFILE_DISABLE keeps it from adding
 * a hidden `._name` file of Finder metadata next to every file in the archive.
 */
function tar(args: string[], input?: Buffer): Buffer {
  const r = spawnSync("tar", args, { input, maxBuffer: 4 * 1024 ** 3, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (r.error) throw new CliError(`Copying a folder needs the \`tar\` command: ${r.error.message}`, EXIT.failed);
  if (r.status !== 0) throw new CliError(`tar failed: ${r.stderr.toString().trim()}`, EXIT.failed);
  return r.stdout;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const scratch = () => `/tmp/fibre-cp-${randomBytes(6).toString("hex")}.tgz`;

/** Unpack a gzipped tar archive made here into a folder of the sandbox (made if needed). */
export async function unpackIn(fibre: Fibre, id: string, archive: Buffer, to: string): Promise<void> {
  const sbx = await Sandbox.get(id, fibre);
  const tmp = scratch();
  await sbx.files.write(tmp, archive);
  const r = await sbx.run(`mkdir -p ${quote(to)} && tar -xzf ${tmp} -C ${quote(to)} && rm -f ${tmp}`);
  if (r.exitCode !== 0) throw new CliError(`Unpacking in the sandbox failed: ${r.stderr.trim()}`, EXIT.failed);
}

/** Copy a local file or folder into a sandbox; a folder goes as one archive unpacked inside. Returns the bytes sent. */
export async function copyIn(fibre: Fibre, id: string, from: string, to: string): Promise<{ bytes: number; path: string }> {
  if (!existsSync(from)) throw new CliError(`${from} does not exist`, EXIT.usage);
  const sbx = await Sandbox.get(id, fibre);
  if (statSync(from).isDirectory()) {
    const archive = tar(["-C", from, "-czf", "-", "."]);
    const tmp = scratch();
    await sbx.files.write(tmp, archive);
    const r = await sbx.run(`mkdir -p ${quote(to)} && tar -xzf ${tmp} -C ${quote(to)} && rm -f ${tmp}`);
    if (r.exitCode !== 0) throw new CliError(`Unpacking in the sandbox failed: ${r.stderr.trim()}`, EXIT.failed);
    return { bytes: archive.length, path: to };
  }
  const target = to.endsWith("/") ? posix.join(to, basename(from)) : to;
  const content = readFileSync(from);
  await sbx.files.write(target, content);
  return { bytes: content.length, path: target };
}

/** Copy a file or folder out of a sandbox; a folder is packed inside and unpacked here. Returns the bytes received. */
export async function copyOut(fibre: Fibre, id: string, from: string, to: string): Promise<{ bytes: number; path: string }> {
  const sbx = await Sandbox.get(id, fibre);
  const info = await sbx.files.stat(from);
  if (info.type === "dir") {
    const tmp = scratch();
    const r = await sbx.run(`tar -czf ${tmp} -C ${quote(from)} .`);
    if (r.exitCode !== 0) throw new CliError(`Packing in the sandbox failed: ${r.stderr.trim()}`, EXIT.failed);
    const archive = Buffer.from(await sbx.files.readBytes(tmp));
    await sbx.files.remove(tmp);
    mkdirSync(to, { recursive: true });
    tar(["-xzf", "-", "-C", to], archive);
    return { bytes: archive.length, path: to };
  }
  const content = Buffer.from(await sbx.files.readBytes(from));
  const target = existsSync(to) && statSync(to).isDirectory() ? join(to, posix.basename(from)) : to;
  writeFileSync(target, content);
  return { bytes: content.length, path: target };
}
