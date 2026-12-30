import type { Command } from "commander";
import { EXIT, client, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, green, printJson, red, yellow } from "../output.js";
import { startAndStream } from "../stream.js";

/**
 * `fibre secret check <sandbox>`: is it me or Fibre? Looks inside the sandbox and says, for each secret, whether the
 * sandbox holds its stand-in, whether a request with it reaches its host with the real key, and which of the
 * sandbox's runtimes trust its certificate; and what to change where something is off. It runs small commands in the
 * sandbox and reads the sandbox's request log; it never sees a secret's value.
 */

interface SecretView {
  name: string;
  mode?: "protected" | "direct";
  hosts?: string[];
  blocked?: boolean;
}

interface LogEntry {
  at: string;
  secret: string;
  method: string;
  host: string;
  path: string;
  status: number;
  refused: "rule" | "cap" | "misplaced" | null;
  reason: string | null;
}

export interface Finding {
  secret: string;
  check: string;
  ok: boolean | null; // null: not a failure, something to know
  detail: string;
  fix?: string;
}

/** A name safe to put in a shell script as it is: secret names, variable names, host names. */
const plain = (s: string) => /^[A-Za-z0-9_.-]+$/.test(s);

/** The script run in the sandbox: one line per fact, tab-separated, nothing secret in its output. */
export function probeScript(secrets: { name: string; env?: string; file?: string; hosts: string[] }[], trustHost: string | null): string {
  const lines: string[] = ["exec 2>&1"];
  for (const s of secrets) {
    const n = s.name;
    if (s.file) {
      lines.push(`if [ -r '${s.file}' ]; then if grep -q fibre '${s.file}'; then echo "var\\t${n}\\tstandin"; else echo "var\\t${n}\\tother"; fi; else echo "var\\t${n}\\tmissing"; fi`);
      continue;
    }
    const v = s.env ?? n;
    lines.push(`v=$(printenv ${v}); if [ -z "$v" ]; then echo "var\\t${n}\\tmissing"; else case "$v" in *fibre*) echo "var\\t${n}\\tstandin";; *) echo "var\\t${n}\\tother";; esac; fi`);
    for (const h of s.hosts) {
      // a HEAD of / with the stand-in: the service's answer, Fibre's own, or why the connection failed
      lines.push(
        `if [ -n "$v" ]; then out=$(curl -sS -m 15 -o /dev/null -D - -I -H "Authorization: Bearer $v" "https://${h}/" 2>&1); rc=$?; ` +
          `echo "host\\t${n}\\t${h}\\t$rc\\t$(printf '%s' "$out" | head -1 | tr -d '\\r' | cut -d' ' -f2)\\t$(printf '%s' "$out" | tr -d '\\r' | grep -i '^x-fibre-refused:' | cut -d' ' -f2)\\t$(printf '%s' "$out" | tail -1 | cut -c1-160)"; fi`,
      );
    }
  }
  if (trustHost) {
    const h = trustHost;
    const run = (name: string, has: string, cmd: string) => lines.push(`if command -v ${has} >/dev/null 2>&1; then r=$(${cmd} 2>&1 | tail -1 | cut -c1-160); echo "trust\\t${name}\\t$r"; else echo "trust\\t${name}\\tabsent"; fi`);
    run("curl", "curl", `curl -sS -m 15 -o /dev/null -I "https://${h}/" && echo ok`);
    run("node", "node", `node -e 'fetch("https://${h}/",{method:"HEAD"}).then(()=>console.log("ok")).catch(e=>console.log("err "+((e.cause&&e.cause.code)||e.message)))'`);
    run(
      "python",
      "python3",
      `python3 -c 'import urllib.request, urllib.error
try:
    urllib.request.urlopen(urllib.request.Request("https://${h}/", method="HEAD"), timeout=15); print("ok")
except urllib.error.HTTPError:
    print("ok")
except Exception as e:
    print("err", e)'`,
    );
    run("git", "git", `git ls-remote "https://${h}/fibre-check/none.git" >/dev/null 2>/tmp/.fibre-check-git; if grep -qi 'certificate' /tmp/.fibre-check-git; then echo "err certificate"; else echo ok; fi`);
  }
  return lines.join("\n");
}

/** The findings from the probe's output and the request log's entries since it started. */
export function findings(
  secrets: (SecretView & { env?: string; file?: string; atCreate: boolean })[],
  output: string,
  log: LogEntry[],
  sandbox: string,
): { findings: Finding[]; trust: { name: string; result: string }[] } {
  const out: Finding[] = [];
  const facts = output.split("\n").map((l) => l.split("\t"));
  const trust = facts.filter((f) => f[0] === "trust").map((f) => ({ name: f[1], result: f.slice(2).join(" ").trim() }));
  for (const s of secrets) {
    if (s.mode !== "protected") {
      out.push({ secret: s.name, check: "kept", ok: null, detail: "direct: its value is in the sandbox, as you set it" });
      continue;
    }
    if (s.blocked) {
      out.push({ secret: s.name, check: "blocked", ok: false, detail: "blocked for this sandbox: its requests do not get the key", fix: `fibre secret unblock ${sandbox} ${s.name}` });
      continue;
    }
    const where = s.file ? `the file ${s.file}` : `$${s.env ?? s.name}`;
    const held = facts.find((f) => f[0] === "var" && f[1] === s.name)?.[2];
    if (held === "standin") out.push({ secret: s.name, check: "stand-in", ok: true, detail: `${where} holds a stand-in` });
    else if (held === "other") {
      out.push({ secret: s.name, check: "stand-in", ok: false, detail: `${where} holds something else, not Fibre's stand-in`, fix: "something in the sandbox set it (a .env file, a shell profile, the image): remove that, or the request goes out with the wrong key" });
    } else if (!s.atCreate) {
      out.push({ secret: s.name, check: "stand-in", ok: null, detail: "given to single commands (--secret on exec): not in the sandbox's own environment" });
      continue;
    } else {
      out.push({ secret: s.name, check: "stand-in", ok: false, detail: `${where} is not set in the sandbox`, fix: "a command unset it, or the sandbox was created before the secret was named: give it again with fibre exec --secret, or create the sandbox again" });
      continue;
    }
    if (s.file) continue; // a file is read by a program of its own: nothing to send from here
    for (const h of s.hosts ?? []) {
      if (h.startsWith("*.")) {
        out.push({ secret: s.name, check: h, ok: null, detail: "any subdomain: no one name to ask" });
        continue;
      }
      const f = facts.find((x) => x[0] === "host" && x[1] === s.name && x[2] === h);
      if (!f) continue;
      const [, , , rc, status, refusedBy, last] = f;
      const seen = log.find((e) => e.secret === s.name && e.host === h && e.method === "HEAD");
      if (rc !== "0") {
        const cert = /certificate|SSL|TLS/i.test(last ?? "");
        out.push({
          secret: s.name,
          check: h,
          ok: false,
          detail: `the request did not get through: ${last || "curl exit " + rc}`,
          fix: cert ? "the sandbox does not trust Fibre's certificate for it: see the trust line below" : "check the sandbox's network rules let it reach this host (fibre get), and that the host name is right",
        });
      } else if (refusedBy === "rule" || seen?.refused === "rule") {
        out.push({ secret: s.name, check: h, ok: null, detail: `reached Fibre; its rules do not allow this probe (HEAD /)${seen?.reason ? `: ${seen.reason}` : ""}` });
      } else if (refusedBy === "cap" || seen?.refused === "cap") {
        out.push({ secret: s.name, check: h, ok: null, detail: "reached Fibre; the secret is past its cap for this sandbox right now" });
      } else if (seen && !seen.refused) {
        out.push({ secret: s.name, check: h, ok: true, detail: `answered ${seen.status} with the real key added by Fibre` });
      } else if (held === "standin") {
        out.push({ secret: s.name, check: h, ok: false, detail: `answered ${status}, and Fibre did not add the key`, fix: `is ${h} one of the hosts of ${s.name}? fibre secret list shows where it goes` });
      } else {
        out.push({ secret: s.name, check: h, ok: false, detail: `answered ${status} with whatever ${where} holds, not your key` });
      }
    }
  }
  return { findings: out, trust };
}

export function registerCheck(secret: Command, g: () => GlobalOptions): void {
  secret
    .command("check")
    .description("Is it me or Fibre? Check inside a sandbox that each secret is in place, reaches its host with the real key, and is trusted by the sandbox's tools")
    .argument("<sandbox>", SANDBOX_ARG)
    .addHelpText(
      "after",
      `
For each protected secret: that the sandbox holds its stand-in, and that a request with it (HEAD / to each host) goes
out with the real key. Then which of the sandbox's tools (curl, node, python, git) trust Fibre's certificate. Each
problem comes with what to change. The probes show in fibre secret log like any other request. Exits 1 if a check fails.
`,
    )
    .action(async (nameOrId: string) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const [{ secrets }, sbx] = await Promise.all([
        fibre.json<{ secrets: SecretView[] }>("GET", `/v1/sandboxes/${id}/secrets`),
        fibre.json<{ secrets?: string[]; secret_bindings?: { secret: string; env?: string; file?: string }[] }>("GET", `/v1/sandboxes/${id}`),
      ]);
      if (!secrets.length) {
        if (g().json) return printJson({ sandbox: id, findings: [], trust: [] });
        return void process.stdout.write(`${nameOrId} has no secrets. Give it one when you create it (fibre create --secret NAME) or for one command (fibre exec ${nameOrId} --secret NAME -- …).\n`);
      }
      const atCreate = new Set(sbx.secrets ?? []);
      const bound = new Map((sbx.secret_bindings ?? []).map((b) => [b.secret, b]));
      const all = secrets.map((s) => ({ ...s, env: bound.get(s.name)?.env, file: bound.get(s.name)?.file, atCreate: atCreate.has(s.name) || s.mode === undefined }));
      // only names and hosts that are plain go into the script (they are: the API checked them)
      const probed = all
        .filter((s) => s.mode === "protected" && !s.blocked && plain(s.name) && (!s.env || plain(s.env)) && (!s.file || !/['\n]/.test(s.file)))
        .map((s) => ({ name: s.name, env: s.env, file: s.file, hosts: (s.hosts ?? []).filter((h) => !h.startsWith("*.") && plain(h)) }));
      const trustHost = probed.flatMap((s) => s.hosts)[0] ?? null;
      const since = new Date(Date.now() - 2000).toISOString();
      const out: Buffer[] = [];
      await startAndStream(fibre, id, { command: ["sh", "-c", probeScript(probed, trustHost)], timeout_sec: 120 }, { out: (b) => out.push(b), err: (b) => out.push(b) });
      const log = (await fibre.json<{ requests: LogEntry[] }>("GET", `/v1/sandboxes/${id}/secrets/log?since=${encodeURIComponent(since)}&limit=1000`)).requests;
      const result = findings(all, Buffer.concat(out).toString("utf8"), log, nameOrId);
      const failed = result.findings.filter((f) => f.ok === false).length + result.trust.filter((t) => t.result !== "ok" && t.result !== "absent").length;
      if (g().json) {
        printJson({ sandbox: id, ...result, failed });
      } else {
        const mark = (ok: boolean | null) => (ok === true ? green("✓") : ok === false ? red("✗") : yellow("–"));
        const width = Math.max(...result.findings.map((f) => f.secret.length));
        let last = "";
        for (const f of result.findings) {
          process.stdout.write(`${(f.secret === last ? "" : f.secret).padEnd(width)}  ${mark(f.ok)} ${f.check === "stand-in" || f.check === "kept" || f.check === "blocked" ? "" : f.check + ": "}${f.detail}\n`);
          if (f.fix) process.stdout.write(`${"".padEnd(width)}    ${dim("→ " + f.fix)}\n`);
          last = f.secret;
        }
        if (result.trust.length) {
          const cell = (t: { name: string; result: string }) => (t.result === "ok" ? `${t.name} ${green("✓")}` : t.result === "absent" ? dim(`${t.name} – not installed`) : `${t.name} ${red("✗")}`);
          process.stdout.write(`\nFibre's certificate in this sandbox (asked: ${trustHost}):  ${result.trust.map(cell).join("   ")}\n`);
          for (const t of result.trust.filter((x) => x.result !== "ok" && x.result !== "absent")) {
            process.stdout.write(`  ${t.name}: ${t.result}\n  ${dim("→ it does not use the sandbox's certificates: point it at /etc/ssl/certs/ca-certificates.crt (Node: NODE_EXTRA_CA_CERTS=/etc/fibre/ca.pem), and check nothing in the sandbox unsets the variables Fibre gives")}\n`);
          }
        }
        process.stdout.write(failed ? `\n${failed} to look at.\n` : `\nAll good: the sandbox's programs use these keys, and none of them holds one.\n`);
      }
      if (failed) process.exitCode = EXIT.failed;
    });
}
