/** Colour only on a terminal, and never with NO_COLOR or TERM=dumb. */
const colour = !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (code: string) => (s: string) => (colour ? `\x1b[${code}m${s}\x1b[0m` : s);

export const bold = paint("1");
export const dim = paint("2");
export const green = paint("32");
export const red = paint("31");
export const cyan = paint("36");
export const yellow = paint("33");

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** A plain table: no borders, columns padded to their widest cell. */
export function printTable(headers: string[], rows: string[][]): void {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : (c ?? "").padEnd(widths[i]))).join("  ");
  process.stdout.write(dim(line(headers)) + "\n");
  for (const r of rows) process.stdout.write(line(r) + "\n");
}

/** Label-value lines, the labels aligned. */
export function printFields(fields: [string, string | number | null | undefined][]): void {
  const width = Math.max(...fields.map(([k]) => k.length));
  for (const [k, v] of fields) {
    if (v === undefined || v === null || v === "") continue;
    process.stdout.write(`${dim(k.padEnd(width))}  ${v}\n`);
  }
}

/** "in 42m", "3h ago". */
export function relative(when: string | Date | null | undefined): string {
  if (!when) return "";
  const ms = new Date(when).getTime() - Date.now();
  const abs = Math.abs(ms);
  const unit =
    abs < 60_000 ? `${Math.round(abs / 1000)}s` :
    abs < 3_600_000 ? `${Math.round(abs / 60_000)}m` :
    abs < 86_400_000 ? `${Math.round(abs / 3_600_000)}h` :
    `${Math.round(abs / 86_400_000)}d`;
  return ms >= 0 ? `in ${unit}` : `${unit} ago`;
}

export function status(s: string): string {
  if (s === "running") return green(s);
  if (s === "standby") return cyan("asleep");
  if (s === "crashed" || s === "failed") return red(s);
  return s;
}
