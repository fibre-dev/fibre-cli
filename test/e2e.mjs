// End-to-end tests: drive the CLI against a real Fibre API, as a user would, and check what it prints and its
// exit codes. Every sandbox, snapshot and key it makes is deleted at the end.
//
//   FIBRE_API_KEY=… FIBRE_API_URL=… FIBRE_BIN=./release/fibre-linux-x64 node test/e2e.mjs
//   (FIBRE_BIN unset: node dist/index.js)
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const BIN = process.env.FIBRE_BIN ? [process.env.FIBRE_BIN] : [process.execPath, resolve("dist/index.js")];
const KEY = process.env.FIBRE_API_KEY;
if (!KEY) throw new Error("set FIBRE_API_KEY");
const work = mkdtempSync(join(tmpdir(), "fibre-cli-e2e-"));
const env = { ...process.env, FIBRE_CONFIG_DIR: join(work, "config"), NO_COLOR: "1" };
const RUN = `e2e-${Date.now().toString(36)}`;

/** Run `fibre …`; returns { code, out (Buffer), stdout, stderr, json }. */
function fibre(args, o = {}) {
  const r = spawnSync(BIN[0], [...BIN.slice(1), ...args], {
    env: { ...env, ...(o.env ?? {}) },
    input: o.input,
    cwd: o.cwd ?? process.cwd(),
    timeout: (o.timeout ?? 300) * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = r.stdout?.toString("utf8") ?? "";
  let json;
  try { json = JSON.parse(stdout); } catch { /* not JSON */ }
  return { code: r.status, out: r.stdout, stdout, stderr: r.stderr?.toString("utf8") ?? "", json };
}

const results = [];
const cleanup = { sandboxes: new Set(), snapshots: new Set(), keys: new Set() };
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`✗ ${name} (${Date.now() - t0} ms)\n    ${String(e.message).split("\n").join("\n    ")}`);
  }
}

let SBX;

await test("--version and --help", () => {
  assert.match(fibre(["--version"]).stdout, /^\d+\.\d+\.\d+/);
  const h = fibre(["--help"]);
  assert.equal(h.code, 0);
  for (const c of ["login", "create", "run", "exec", "shell", "cp", "snapshot", "key"]) assert.match(h.stdout, new RegExp(`\\b${c}\\b`));
});

await test("a usage error exits 2", () => {
  assert.equal(fibre(["frobnicate"]).code, 2);
  assert.equal(fibre(["exec"]).code, 2);
});

await test("not signed in: a clear message, exit 4", () => {
  const r = fibre(["list"], { env: { FIBRE_API_KEY: "", FIBRE_TOKEN: "" } });
  assert.equal(r.code, 4);
  assert.match(r.stderr, /fibre login/);
});

await test("login --stdin saves the key readable only by the user; whoami; logout", () => {
  const noEnv = { FIBRE_API_KEY: "", FIBRE_TOKEN: "" };
  const l = fibre(["login", "--stdin", "--json"], { input: KEY + "\n", env: noEnv });
  assert.equal(l.code, 0, l.stderr + l.stdout);
  assert.equal(l.json.signed_in, true);
  const mode = statSync(l.json.saved_to).mode & 0o777;
  assert.equal(mode, 0o600);
  const w = fibre(["whoami", "--json"], { env: noEnv });
  assert.equal(w.code, 0, w.stderr);
  assert.equal(w.json.source, "fibre login");
  assert.equal(w.json.key_prefix, KEY.slice(0, 12));
  assert.equal(fibre(["logout"], { env: noEnv }).code, 0);
  assert.equal(fibre(["whoami"], { env: noEnv }).code, 4);
});

await test("a wrong key is refused at login, exit 4", () => {
  const r = fibre(["login", "--stdin"], { input: "fb_live_" + "x".repeat(38), env: { FIBRE_API_KEY: "" } });
  assert.equal(r.code, 4, r.stderr);
});

await test("create --json, with labels, lifetime and idle timeout", () => {
  const r = fibre(["create", "--label", `run=${RUN}`, "--label", "suite=cli", "--lifetime", "20m", "--idle-timeout", "10m", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  SBX = r.json.id;
  cleanup.sandboxes.add(SBX);
  assert.match(SBX, /^sbx-[0-9a-f]{10}$/);
  assert.equal(r.json.status, "running");
  assert.deepEqual(r.json.labels, { run: RUN, suite: "cli" });
  assert.equal(r.json.idle_timeout_sec, 600);
});

await test("list by label, and get", () => {
  const l = fibre(["list", "--label", `run=${RUN}`, "--json"]);
  assert.equal(l.code, 0, l.stderr);
  assert.deepEqual(l.json.map((s) => s.id), [SBX]);
  const human = fibre(["list", "--label", `run=${RUN}`]);
  assert.match(human.stdout, new RegExp(SBX));
  const g = fibre(["get", SBX, "--json"]);
  assert.equal(g.json.id, SBX);
});

await test("exec: output here, the exit code passed through", () => {
  const ok = fibre(["exec", SBX, "--", "sh", "-c", "echo out; echo err >&2"]);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, "out\n");
  assert.equal(ok.stderr, "err\n");
  assert.equal(fibre(["exec", SBX, "--", "sh", "-c", "exit 3"]).code, 3);
  const shellString = fibre(["exec", SBX, "echo one two | wc -w"]);
  assert.equal(shellString.stdout.trim(), "2");
});

await test("exec --cwd --env, and --json", () => {
  const r = fibre(["exec", SBX, "--cwd", "/tmp", "--env", "GREETING=hi", "--json", "--", "sh", "-c", 'echo "$PWD $GREETING"']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.stdout, "/tmp hi\n");
  assert.equal(r.json.exit_code, 0);
});

await test("exec -i passes input through, byte for byte", () => {
  const input = Buffer.from("line one\nline two\n");
  const r = fibre(["exec", SBX, "-i", "--", "cat"], { input });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out, input);
});

await test("binary output arrives as bytes, not text", () => {
  const r = fibre(["exec", SBX, "--", "sh", "-c", "printf '\\377\\376\\000ok'"]);
  assert.deepEqual([...r.out], [0xff, 0xfe, 0x00, 0x6f, 0x6b]);
});

await test("cp: a file in and out", () => {
  const f = join(work, "hello.txt");
  writeFileSync(f, "hello from the CLI\n");
  assert.equal(fibre(["cp", f, `${SBX}:/work/hello.txt`]).code, 0);
  const back = join(work, "back.txt");
  assert.equal(fibre(["cp", `${SBX}:/work/hello.txt`, back]).code, 0);
  assert.equal(readFileSync(back, "utf8"), "hello from the CLI\n");
});

await test("cp: a folder in and out", () => {
  const src = join(work, "proj");
  mkdirSync(join(src, "lib"), { recursive: true });
  writeFileSync(join(src, "main.py"), "print('main')\n");
  writeFileSync(join(src, "lib", "util.py"), "X = 1\n");
  assert.equal(fibre(["cp", src, `${SBX}:/work/proj`]).code, 0);
  assert.equal(fibre(["exec", SBX, "--", "cat", "/work/proj/lib/util.py"]).stdout, "X = 1\n");
  const out = join(work, "proj-back");
  const r = fibre(["cp", `${SBX}:/work/proj`, out]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(out, "main.py"), "utf8"), "print('main')\n");
  assert.ok(existsSync(join(out, "lib", "util.py")));
});

await test("background: exec --detach, commands, logs -f, kill", () => {
  const d = fibre(["exec", SBX, "--detach", "--json", "--", "sh", "-c", "for i in 1 2 3; do echo tick $i; sleep 1; done"]);
  assert.equal(d.code, 0, d.stderr);
  const cid = d.json.command_id;
  assert.equal(d.json.status, "running");
  const l = fibre(["logs", SBX, cid, "-f"]);
  assert.equal(l.stdout, "tick 1\ntick 2\ntick 3\n");
  const list = fibre(["commands", SBX, "--json"]);
  assert.ok(list.json.some((c) => c.command_id === cid && c.status === "exited"));
  const long = fibre(["exec", SBX, "--detach", "--json", "--", "sleep", "300"]).json.command_id;
  const k = fibre(["kill", SBX, long, "--json"]);
  assert.equal(k.json.status, "killed");
});

await test("a kept server: exec --detach --keep", () => {
  const d = fibre(["exec", SBX, "--detach", "--keep", "--json", "--", "python3", "-m", "http.server", "8000"]);
  assert.equal(d.code, 0, d.stderr);
  assert.equal(d.json.status, "detached");
  assert.ok(d.json.pid);
  const r = fibre(["exec", SBX, "for i in $(seq 1 20); do curl -sf -o /dev/null localhost:8000 && echo up && break; sleep 1; done"]);
  assert.equal(r.stdout.trim(), "up");
  fibre(["kill", SBX, d.json.command_id]);
});

await test("shell: commands in, output and exit code back (no terminal)", () => {
  const r = fibre(["shell", SBX], { input: "echo shell-says-hi\nexit 7\n", timeout: 120 });
  assert.match(r.stdout, /shell-says-hi/);
  assert.equal(r.code, 7, r.stderr);
});

await test("url, and browser links", () => {
  const u = fibre(["url", SBX, "--json"]);
  assert.match(u.json.url, /^https:\/\//);
  const b = fibre(["browser", SBX, "--json"]);
  assert.equal(b.code, 0, b.stderr);
  assert.match(b.json.cdp_url, /^wss?:\/\//);
  assert.match(b.json.live_view_url, /^https?:\/\//);
});

await test("update: lifetime and labels", () => {
  const r = fibre(["update", SBX, "--lifetime", "30m", "--label", `run=${RUN}`, "--label", "state=updated", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.labels.state, "updated");
});

const NAMED = `cli-${RUN}`;

await test("names: create --name, then every command takes the name", () => {
  const c = fibre(["create", "--name", NAMED, "--size", "xsmall", "--lifetime", "10m", "--label", "team=a", "--json"]);
  assert.equal(c.code, 0, c.stdout + c.stderr);
  cleanup.sandboxes.add(c.json.id);
  assert.deepEqual(c.json.labels, { name: NAMED, team: "a" });
  assert.equal(fibre(["get", NAMED, "--json"]).json.id, c.json.id);
  assert.equal(fibre(["exec", NAMED, "--", "echo", "hi"]).stdout, "hi\n");
  const row = fibre(["list"]).stdout.split("\n").find((l) => l.startsWith(NAMED));
  assert.ok(row?.includes(c.json.id) && row.includes("team=a") && !row.includes("name="), row);
  const dir = mkdtempSync(join(work, "named-"));
  writeFileSync(join(dir, "a.txt"), "one");
  assert.equal(fibre(["cp", dir, `${NAMED}:/work/in`]).code, 0);
  const back = join(dir, "back.txt");
  assert.equal(fibre(["cp", `${NAMED}:/work/in/a.txt`, back]).code, 0);
  assert.equal(readFileSync(back, "utf8"), "one");
});

await test("names: taken, unknown and wrong names say what to do", () => {
  const taken = fibre(["create", "--name", NAMED]);
  assert.equal(taken.code, 2);
  assert.match(taken.stderr, new RegExp(`fibre shell ${NAMED}`));
  const none = fibre(["exec", "no-such-name-here", "--", "true"]);
  assert.equal(none.code, 3);
  assert.match(none.stderr, /No sandbox named "no-such-name-here"/);
  for (const bad of ["My App", "sbx-app", "a", "-x"]) assert.equal(fibre(["create", `--name=${bad}`]).code, 2, bad);
});

await test("names: update keeps the name when labels change, and can rename", () => {
  assert.deepEqual(fibre(["update", NAMED, "--label", "team=b", "--json"]).json.labels, { name: NAMED, team: "b" });
  assert.deepEqual(fibre(["update", NAMED, "--name", `${NAMED}-2`, "--json"]).json.labels, { name: `${NAMED}-2`, team: "b" });
  assert.equal(fibre(["get", NAMED]).code, 3);
  assert.equal(fibre(["delete", `${NAMED}-2`]).code, 0);
  assert.equal(fibre(["get", `${NAMED}-2`]).code, 3);
});

await test("snapshot create, create --snapshot, list, delete", () => {
  const name = `cli-${RUN}`;
  fibre(["exec", SBX, "--", "sh", "-c", "echo from-snapshot > /work/marker"]);
  const t = fibre(["snapshot", "create", name, "--from", SBX, "--json"]);
  assert.equal(t.code, 0, t.stderr);
  cleanup.snapshots.add(name);
  // answered once taken, stored in the background: copies start from it at once
  assert.equal(t.json.status, "uploading");
  const copy = fibre(["create", "--snapshot", name, "--label", `run=${RUN}`, "--json"]);
  assert.equal(copy.code, 0, copy.stderr);
  cleanup.sandboxes.add(copy.json.id);
  assert.equal(fibre(["exec", copy.json.id, "--", "cat", "/work/marker"]).stdout, "from-snapshot\n");
  assert.ok(fibre(["snapshot", "list", "--json"]).json.some((x) => x.name === name));
  // then stored, with its size and price; the table shows its status
  let listed;
  for (let i = 0; i < 120; i++) {
    listed = fibre(["snapshot", "list", "--json"]).json.find((x) => x.name === name);
    if (listed.status !== "uploading") break;
    spawnSync("sleep", ["1"]);
  }
  assert.equal(listed.status, "ready");
  assert.ok(listed.size_bytes > 0 && typeof listed.monthly_cost_usd === "number");
  assert.match(fibre(["snapshot", "list"]).stdout, new RegExp(`${name}\\s+\\S+\\s+ready`));
  assert.equal(fibre(["delete", copy.json.id]).code, 0);
  cleanup.sandboxes.delete(copy.json.id);
  assert.equal(fibre(["snapshot", "delete", name]).code, 0);
  cleanup.snapshots.delete(name);
});

await test("key create (bound to one sandbox), list, revoke", () => {
  const k = fibre(["key", "create", `cli-${RUN}`, "--scope", "sandboxes.*", "--sandbox", SBX, "--expires", "1h", "--json"]);
  assert.equal(k.code, 0, k.stderr);
  cleanup.keys.add(k.json.id);
  assert.equal(k.json.resource, SBX);
  const own = fibre(["exec", SBX, "--", "echo", "bound"], { env: { FIBRE_API_KEY: k.json.key } });
  assert.equal(own.stdout, "bound\n");
  const other = fibre(["list"], { env: { FIBRE_API_KEY: k.json.key } });
  assert.equal(other.code, 3);
  assert.ok(fibre(["key", "list", "--json"]).json.some((x) => x.id === k.json.id));
  assert.equal(fibre(["key", "revoke", k.json.id]).code, 0);
  cleanup.keys.delete(k.json.id);
});

await test("usage --json", () => {
  const r = fibre(["usage", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(typeof r.json.spend.this_month, "number");
});

await test("an API error: exit 3, with its code", () => {
  const r = fibre(["get", "sbx-0000000000", "--json"]);
  assert.equal(r.code, 3);
  assert.equal(r.json.error.code, "sandbox_not_found");
});

await test("run --rm: a fresh sandbox, the command's exit code, deleted after", () => {
  const r = fibre(["run", "--rm", "--label", `run=${RUN}`, "--json", "--", "python3", "-c", "import sys; print(6 * 7); sys.exit(5)"]);
  assert.equal(r.code, 5, r.stderr);
  assert.equal(r.json.stdout, "42\n");
  assert.equal(r.json.deleted, true);
  assert.equal(fibre(["get", r.json.sandbox]).code, 3);
});

await test("direct secrets: set from a pipe, listed by name, given to one command or to a sandbox, deleted", () => {
  const name = `CLI_E2E_${Date.now()}`;
  const value = `v-${Math.random().toString(36).slice(2)}`;
  // a name Fibre does not know needs to be told how it is kept: an error that says how, then --direct
  const untold = fibre(["secret", "set", name, "--json"], { input: value + "\n" });
  assert.equal(untold.code, 2, untold.stdout);
  assert.equal(untold.json.error.code, "secret_hosts_required");
  assert.match(untold.json.error.message, /--host api\.example\.com[\s\S]*--direct/);
  const set = fibre(["secret", "set", name, "--direct", "--json"], { input: value + "\n" });
  assert.equal(set.code, 0, set.stderr);
  assert.equal(set.json.name, name);
  assert.equal(set.json.mode, "direct");
  assert.ok(!set.stdout.includes(value), "the value is not printed");
  const list = fibre(["secret", "list", "--json"]);
  assert.ok(list.json.some((x) => x.name === name));
  assert.ok(!list.stdout.includes(value));
  assert.equal(fibre(["exec", SBX, "--", "sh", "-c", `printenv ${name} || echo absent`]).stdout, "absent\n");
  const one = fibre(["exec", SBX, "--secret", name, "--", "printenv", name]);
  assert.equal(one.stdout, `${value}\n`, one.stderr);
  const named = fibre(["create", "--secret", name, "--label", `run=${RUN}`, "--lifetime", "10m", "--json"]);
  assert.equal(named.code, 0, named.stderr);
  cleanup.sandboxes.add(named.json.id);
  assert.deepEqual(named.json.secrets, [name]);
  assert.equal(fibre(["exec", named.json.id, "--", "printenv", name]).stdout, `${value}\n`);
  assert.equal(fibre(["delete", named.json.id]).code, 0);
  cleanup.sandboxes.delete(named.json.id);
  const unknown = fibre(["exec", SBX, "--secret", `${name}_NONE`, "--json", "--", "env"]);
  assert.equal(unknown.code, 3);
  assert.equal(unknown.json.error.code, "secret_not_found");
  assert.equal(fibre(["secret", "set", name], { input: "" }).code, 2);
  assert.equal(fibre(["secret", "delete", name]).code, 0);
  assert.equal(fibre(["secret", "delete", name, "--json"]).json.error.code, "secret_not_found");
});

await test("secrets under another variable's name and as a file; a .env file imported", () => {
  const stamp = Date.now();
  const db = `CLI_E2E_DB_${stamp}`, key = `CLI_E2E_KEY_${stamp}`, api = `CLI_E2E_API_${stamp}`;
  const dbValue = `postgres://u:p${stamp}@db/x`, keyValue = `-----BEGIN KEY-----\nk${stamp}\n-----END KEY-----`, apiValue = `pv${stamp}abcdefghijkl`;
  // a .env file: a quoted value, an export, a comment; the names Fibre does not know need to be told how they are kept
  const envFile = join(work, ".env.e2e");
  writeFileSync(envFile, `# test\n${db}="${dbValue}"\nexport ${api}=${apiValue}  # a key\n\n`);
  const untold = fibre(["secret", "import", envFile, "--json"]);
  assert.equal(untold.code, 2, untold.stdout);
  assert.deepEqual(untold.json.needs_host_or_direct.sort(), [api, db].sort());
  const imported = fibre(["secret", "import", envFile, "--direct"]);
  assert.equal(imported.code, 0, imported.stderr);
  assert.ok(!imported.stdout.includes(dbValue) && !imported.stdout.includes(apiValue), "values are never printed");
  assert.equal(fibre(["secret", "set", key, "--direct"], { input: keyValue }).code, 0);
  assert.equal(fibre(["create", "--secret", `=${db}`]).code, 2);
  assert.equal(fibre(["create", "--secret-file", `relative=${key}`]).code, 2);
  const made = fibre(["create", "--secret", `DATABASE_URL=${db}`, "--secret-file", `/home/user/.ssh/e2e_key=${key}`, "--label", `run=${RUN}`, "--lifetime", "10m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  assert.deepEqual(made.json.secrets.sort(), [db, key].sort());
  assert.equal(fibre(["exec", id, "--", "sh", "-c", `echo "$DATABASE_URL"; printenv ${db} || echo "not under its own name"`]).stdout, `${dbValue}\nnot under its own name\n`);
  // the file holds the value as it was set, readable by the sandbox's user alone
  assert.equal(fibre(["exec", id, "--", "sh", "-c", "cat /home/user/.ssh/e2e_key; stat -c %a /home/user/.ssh/e2e_key"]).stdout, `${keyValue}600\n`);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
  for (const n of [db, key, api]) assert.equal(fibre(["secret", "delete", n]).code, 0);
});

await test("protected secrets: the sandbox holds a stand-in, the service gets the value; block and unblock; where it may go", () => {
  const name = `CLI_E2E_P_${Date.now()}`;
  const value = `pv${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  assert.equal(fibre(["secret", "set", name, "--host", "*.vercel.app"], { input: value }).code, 3, "a wildcard over names anybody can register is refused");
  assert.equal(fibre(["secret", "set", name, "--direct", "--host", "httpbin.org"], { input: value }).code, 2);
  const set = fibre(["secret", "set", name, "--host", "httpbin.org"], { input: value });
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /protected\. Only httpbin\.org receives it/);
  assert.ok(!set.stdout.includes(value));
  const row = fibre(["secret", "list", "--json"]).json.find((x) => x.name === name);
  assert.deepEqual([row.mode, row.hosts], ["protected", ["httpbin.org"]]);
  assert.match(fibre(["secret", "list"]).stdout, new RegExp(`${name}\\s+protected\\s+httpbin\\.org`));
  const made = fibre(["create", "--secret", name, "--label", `run=${RUN}`, "--lifetime", "10m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  const held = fibre(["exec", id, "--", "printenv", name]).stdout.trim();
  assert.match(held, /^fibre-standin-/, "a stand-in in the variable");
  assert.ok(!held.includes(value));
  const use = () => fibre(["exec", id, "--", "sh", "-c", `curl -s -m 20 -o /dev/null -w "%{http_code}" -u "user:$${name}" https://httpbin.org/basic-auth/user/${value}`]).stdout.trim();
  assert.equal(use(), "200", "the service got the real value");
  // check: from inside the sandbox, the stand-in is in place, the host answers with the real key added, the tools trust it
  const check = fibre(["secret", "check", id, "--json"]);
  assert.equal(check.code, 0, check.stdout + check.stderr);
  const found = (c) => check.json.findings.find((f) => f.secret === name && f.check === c);
  assert.equal(found("stand-in").ok, true);
  assert.equal(found("httpbin.org").ok, true, JSON.stringify(found("httpbin.org")));
  assert.match(found("httpbin.org").detail, /with the real key added by Fibre/);
  assert.equal(check.json.trust.find((x) => x.name === "curl").result, "ok");
  assert.ok(check.json.trust.every((x) => x.result === "ok" || x.result === "absent"), JSON.stringify(check.json.trust));
  assert.equal(check.json.failed, 0);
  assert.ok(!check.stdout.includes(value));
  assert.match(fibre(["secret", "check", id]).stdout, /All good/);
  // a variable something in the sandbox overwrote is found, with what to do
  const blocked = fibre(["secret", "block", id, name]);
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.match(blocked.stdout, /is blocked for/);
  assert.notEqual(use(), "200");
  const off = fibre(["secret", "check", id]);
  assert.equal(off.code, 1);
  assert.match(off.stdout, new RegExp(`blocked for this sandbox[\\s\\S]*fibre secret unblock ${id} ${name}`));
  assert.equal(fibre(["secret", "unblock", id, name]).code, 0);
  assert.equal(use(), "200");
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
  assert.equal(fibre(["secret", "delete", name]).code, 0);
});

await test("what a secret may be used for: read-only, allow and deny rules; Fibre answers a request outside them; update without the value; the log; a cap", async () => {
  const name = `CLI_E2E_R_${Date.now()}`;
  const value = `rv${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  assert.equal(fibre(["secret", "set", name, "--direct", "--read-only"], { input: value }).code, 2);
  const bad = fibre(["secret", "set", name, "--host", "httpbin.org", "--allow", "nonsense", "--json"], { input: value });
  assert.equal(bad.code, 3);
  assert.match(bad.json.error.message, /Not a rule/);
  const set = fibre(["secret", "set", name, "--host", "httpbin.org", "--read-only"], { input: value });
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /Read-only: Fibre adds it to requests that read/);
  assert.match(fibre(["secret", "list"]).stdout, new RegExp(`${name}\\s+protected\\s+httpbin\\.org\\s+read-only`));
  const made = fibre(["create", "--secret", name, "--label", `run=${RUN}`, "--lifetime", "10m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  const curl = (args) => fibre(["exec", id, "--", "sh", "-c", `curl -s -m 20 -w " %{http_code}" -H "Authorization: Bearer $${name}" ${args}`]).stdout.trim();
  // a read goes out with the key; a write is answered by Fibre, with what to run
  assert.match(curl("https://httpbin.org/bearer"), /"authenticated": true[\s\S]* 200$/);
  const refused = curl("-X POST -d a=1 https://httpbin.org/anything/items");
  assert.match(refused, / 403$/);
  assert.match(refused, /"type":"fibre_secret_rule"/);
  assert.ok(refused.includes(`fibre secret update ${name} --allow`), refused);
  assert.ok(!refused.includes(value));
  // a GraphQL query is a read; a mutation is not
  const gql = (doc) => curl(`-X POST -H "Content-Type: application/json" -d '{"query":"${doc}"}' https://httpbin.org/anything/graphql`);
  assert.match(gql("query { viewer { login } }"), / 200$/);
  assert.match(gql("mutation { deleteAll }"), / 403$/);
  // the rule the refusal named, added without the value: the same request goes out on the next try
  const upd = fibre(["secret", "update", name, "--allow", "POST /anything/items", "--deny", "DELETE /**"]);
  assert.equal(upd.code, 0, upd.stderr);
  assert.match(upd.stdout, /POST \/anything\/items[\s\S]*Never to:\s+DELETE \/\*\*/);
  assert.match(curl("-X POST -d a=1 https://httpbin.org/anything/items"), / 200$/);
  assert.match(curl("-X POST -d a=1 https://httpbin.org/anything/other"), / 403$/);
  const show = fibre(["secret", "show", id]);
  assert.match(show.stdout, /USED FOR/);
  assert.match(show.stdout, new RegExp(`${name}\\s+protected\\s+httpbin\\.org\\s+read-only \\+1, not DELETE /\\*\\*`));
  const row = fibre(["secret", "list", "--json"]).json.find((x) => x.name === name);
  assert.deepEqual([row.read_only, row.allow, row.deny, row.version], [true, ["POST /anything/items"], ["DELETE /**"], 1]);
  // the request log: what this sandbox did with the key, and what was refused, oldest first
  const log = fibre(["secret", "log", id, name, "--json"]);
  assert.equal(log.code, 0, log.stderr);
  const lines = log.json.map((e) => [e.method, e.path, e.status, e.refused, e.kind]);
  assert.deepEqual(lines.slice(0, 4), [
    ["GET", "/bearer", 200, null, null],
    ["POST", "/anything/items", 403, "rule", null],
    ["POST", "/anything/graphql", 200, null, "query"],
    ["POST", "/anything/graphql", 403, "rule", "mutation"],
  ]);
  assert.ok(log.json.every((e) => e.secret === name && e.host === "httpbin.org" && !JSON.stringify(e).includes(value)));
  const refusedOnly = fibre(["secret", "log", id, "--refused", "--json"]).json;
  assert.ok(refusedOnly.length >= 3 && refusedOnly.every((e) => e.refused === "rule" && e.reason));
  const table = fibre(["secret", "log", id, "-n", "2"]);
  assert.match(table.stdout, /TIME\s+SECRET\s+REQUEST\s+ANSWER/);
  assert.match(table.stdout, /POST httpbin\.org\/anything\/other\s+refused: /);
  assert.match(table.stdout, /Older requests are not shown/);
  assert.equal(fibre(["secret", "log", id, "--since", "soon"]).code, 2);
  assert.deepEqual(fibre(["secret", "log", id, "NO_SUCH_SECRET_HERE", "--json"]).json, []);
  // one rule off, then all of them
  assert.equal(fibre(["secret", "update", name, "--remove", "POST /nothing"]).code, 2);
  assert.deepEqual(fibre(["secret", "update", name, "--remove", "post /anything/items", "--json"]).json.allow, []);
  assert.equal(fibre(["secret", "update", name]).code, 2);
  // a cap: three a minute for each sandbox; the fourth is Fibre's 429 with when it works again; then the cap comes off
  if (new Date().getSeconds() > 45) await new Promise((r) => setTimeout(r, (61 - new Date().getSeconds()) * 1000));
  const capped = fibre(["secret", "update", name, "--any-request", "--per-minute", "3", "--per-day", "100"]);
  assert.match(capped.stdout, /At most 3 a minute and 100 a day from each sandbox/);
  const one = () => fibre(["exec", id, "--", "sh", "-c", `curl -s -m 20 -D - -w " %{http_code}" -H "Authorization: Bearer $${name}" https://httpbin.org/bearer`]).stdout;
  const burst = [one(), one(), one(), one()];
  assert.deepEqual(burst.map((b) => b.trim().slice(-3)), ["200", "200", "200", "429"], burst[3]);
  assert.match(burst[3], /"type":"fibre_secret_cap"/);
  assert.ok(burst[3].includes(`fibre secret update ${name} --per-minute 6`) && /retry-after: \d+/i.test(burst[3]) && /x-fibre-refused: cap/i.test(burst[3]), burst[3]);
  assert.match(fibre(["secret", "show", id]).stdout, /any request, 3\/min, 100\/day/);
  assert.equal(fibre(["secret", "log", id, "--refused", "--json"]).json.at(-1).refused, "cap");
  assert.equal(fibre(["secret", "update", name, "--no-cap", "--per-day", "5"]).code, 2);
  const uncapped = fibre(["secret", "update", name, "--no-cap", "--json"]).json;
  assert.deepEqual([uncapped.per_minute, uncapped.per_day], [null, null]);
  const open = fibre(["secret", "update", name, "--any-request"]);
  assert.match(open.stdout, /any request to httpbin\.org/);
  assert.match(curl("-X DELETE https://httpbin.org/anything/other"), / 200$/);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
  assert.equal(fibre(["secret", "delete", name]).code, 0);
});

await test("checkpoints and rewind: a save point, damage, back in place; the rewind undone; what prompt takes before a turn", () => {
  const made = fibre(["create", "--label", `run=${RUN}`, "--lifetime", "15m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  const sh = (cmd) => fibre(["exec", id, "--", "sh", "-c", cmd]).stdout.trim();
  const url = fibre(["url", id]).stdout.trim();
  assert.match(fibre(["checkpoints", id]).stdout, /has no checkpoints yet/);
  assert.equal(fibre(["rewind", id, "-y", "--json"]).json.error.code, "no_checkpoints");
  sh("mkdir -p /work/project && echo ok > /work/project/app.txt && echo one > /tmp/state");
  const taken = fibre(["checkpoint", id, "good", "--note", "all well"]);
  assert.equal(taken.code, 0, taken.stderr);
  assert.match(taken.stdout, new RegExp(`checkpoint good of ${id} taken`));
  assert.equal(fibre(["checkpoint", id, "good", "--json"]).json.error.code, "checkpoint_exists");
  assert.equal(fibre(["checkpoint", id, "Not A Name"]).code, 3);
  sh("rm -rf /work/project; echo broken > /tmp/state");
  assert.equal(sh("cat /tmp/state; ls /work/project 2>/dev/null"), "broken");
  // back in place: the files as they were, the same sandbox and address, and the present kept to come back to
  const back = fibre(["rewind", id, "good", "-y", "--json"]);
  assert.equal(back.code, 0, back.stdout + back.stderr);
  assert.equal(back.json.rewound_to.name, "good");
  assert.match(back.json.undo, /^cp-\d+$/);
  assert.equal(sh("cat /tmp/state; ls /work/project"), "one\napp.txt");
  assert.equal(fibre(["url", id]).stdout.trim(), url);
  const undone = fibre(["rewind", id, back.json.undo, "-y"]);
  assert.match(undone.stdout, new RegExp(`${id} is back at ${back.json.undo}`));
  assert.equal(sh("cat /tmp/state; ls /work/project 2>/dev/null"), "broken");
  assert.equal(fibre(["rewind", id, "never-taken", "-y", "--json"]).json.error.code, "checkpoint_not_found");
  // prompt takes one before the turn (the agent itself is not signed in here: only the checkpoint is looked at)
  const turn = fibre(["prompt", id, "say hi"]);
  assert.match(turn.stderr, new RegExp(`checkpoint turn-1 · undo this turn with: fibre rewind ${id}`));
  assert.ok(!fibre(["prompt", id, "--no-checkpoint", "say hi"]).stderr.includes("checkpoint turn-"));
  const list = fibre(["checkpoints", id, "--json"]).json;
  assert.deepEqual(list.filter((c) => c.why !== "rewind").map((c) => [c.name, c.why, c.note]), [["turn-1", "prompt", "say hi"], ["good", "user", "all well"]]);
  assert.match(fibre(["checkpoints", id]).stdout, /turn-1\s+.*before a prompt: "say hi"/);
  assert.equal(fibre(["checkpoints", id, "--delete", "good"]).code, 0);
  assert.ok(!fibre(["checkpoints", id, "--json"]).json.some((c) => c.name === "good"));
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
});

await test("parallel tries: one task in three copies at once, each with its own change; keep one and the sandbox becomes it; undone by a rewind", () => {
  const name = `tries-${RUN}`;
  const made = fibre(["create", "--name", name, "--label", `run=${RUN}`, "--lifetime", "20m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  const sh = (box, cmd) => fibre(["exec", box, "--", "sh", "-c", cmd]).stdout.trim();
  sh(id, "mkdir -p /work/project && cd /work/project && git init -q . && git config user.email t@example.com && git config user.name t && echo original > app.txt && git add . && git commit -q -m first");
  const url = fibre(["url", id]).stdout.trim();
  // a script in place of the agent: it says what it does and changes the project in its own way
  const standIn = { FIBRE_PROMPT_STAND_IN: 'echo "working on: $1"; echo "made by $(cat /proc/sys/kernel/random/uuid | cut -c1-8)" >> app.txt; echo finished' };
  assert.equal(fibre(["prompt", id, "--tries", "9", "x"], { env: standIn }).code, 2);
  const run = fibre(["prompt", id, "--tries", "3", "make it better"], { env: standIn, timeout: 600 });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  for (const n of [1, 2, 3]) assert.match(run.stdout, new RegExp(`\\[${n}\\] working on: make it better[\\s\\S]*\\[${n}\\] finished`));
  assert.match(run.stdout, /TRY\s+RESULT\s+TIME\s+COST\s+CHANGED\s+LOOK/);
  assert.equal((run.stdout.match(/^[123]\s+done\s+\d+s\s+-\s+1 file, \+1 −0\s+https:\/\//gm) ?? []).length, 3, run.stdout);
  assert.match(run.stderr, new RegExp(`3 copies of ${id}, each where it is now`));
  const tries = fibre(["tries", id, "--json"]).json;
  for (const t of tries) cleanup.sandboxes.add(t.id);
  assert.deepEqual(tries.map((t) => [t.n, t.name]), [[1, `${name}-try-1`], [2, `${name}-try-2`], [3, `${name}-try-3`]]);
  const changes = tries.map((t) => sh(t.id, "tail -1 /work/project/app.txt"));
  assert.ok(changes.every((c) => /^made by /.test(c)) && new Set(changes).size === 3, JSON.stringify(changes));
  assert.equal(sh(id, "cat /work/project/app.txt"), "original");
  assert.match(fibre(["prompt", id, "--tries", "2", "again"], { env: standIn }).stderr, /still has 3 tries from before/);
  assert.equal(fibre(["keep", id, "7"]).code, 2);
  // keep the second: the sandbox holds its change, at its own address; the tries are gone; a rewind undoes it
  const kept = fibre(["keep", id, "2", "--json"]);
  assert.equal(kept.code, 0, kept.stdout + kept.stderr);
  assert.deepEqual([kept.json.kept, kept.json.deleted_tries], [2, 3]);
  for (const t of tries) cleanup.sandboxes.delete(t.id);
  assert.equal(sh(id, "tail -1 /work/project/app.txt"), changes[1]);
  assert.equal(fibre(["url", id]).stdout.trim(), url);
  assert.deepEqual(fibre(["tries", id, "--json"]).json, []);
  assert.equal(fibre(["rewind", id, kept.json.undo, "-y"]).code, 0);
  assert.equal(sh(id, "cat /work/project/app.txt"), "original");
  for (const s of fibre(["snapshot", "list", "--json"]).json.filter((x) => x.name.startsWith(`${name}-tries-`))) fibre(["snapshot", "delete", s.name]);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
});

await test("private addresses: created private, only a share link opens it (address, header, a browser's cookie); list, revoke; a copy stays private; public again", async () => {
  const name = `priv-${RUN}`;
  const made = fibre(["create", "--name", name, "--private", "--label", `run=${RUN}`, "--lifetime", "20m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  assert.equal(made.json.private, true);
  assert.equal(fibre(["exec", id, "--detach", "--keep", "--", "python3", "-m", "http.server", "8000"]).code, 0);
  const visit = (url, headers = {}) => fetch(url, { headers, redirect: "manual" });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const u = fibre(["url", id]);
  const url = u.stdout.trim();
  assert.match(u.stderr, new RegExp(`${id} is private: this address opens with a link. Make one with: fibre share ${id}`));
  assert.match(fibre(["get", id]).stdout, /private: opens with a link \(fibre share\)/);
  await wait(2000);
  assert.equal((await visit(url)).status, 401);

  // a link: printed alone on stdout, ready to send
  const s = fibre(["share", id, "--note", "for a test", "--expires", "1h"]);
  assert.equal(s.code, 0, s.stderr);
  const link = s.stdout.trim();
  assert.match(link, /^https:\/\/[^/]+\/\?fibre_link=fl_[A-Za-z0-9_-]{32}$/);
  assert.ok(link.startsWith(`${url}/?`), link);
  assert.match(s.stderr, new RegExp(`Stop it with: fibre share ${id} --revoke [0-9a-f-]{36}`));
  const token = new URL(link).searchParams.get("fibre_link");
  assert.equal((await visit(link)).status, 200);
  assert.equal((await visit(url, { "x-fibre-link": token })).status, 200);
  const page = await visit(link, { accept: "text/html" });
  assert.deepEqual([page.status, page.headers.get("location")], [302, "/"]);
  assert.match(page.headers.get("set-cookie"), /^__fibre_link=fl_.*HttpOnly; Secure/);

  // one port only: on a private sandbox the port gets its address as part of the share
  const p = fibre(["share", id, "3000", "--json"]);
  assert.equal(p.code, 0, p.stderr);
  assert.equal(p.json.port, 3000);
  assert.notEqual(new URL(p.json.url).host, new URL(url).host);
  assert.equal((await visit(url, { "x-fibre-link": p.json.token })).status, 401);

  const l = fibre(["share", id, "--list"]);
  assert.match(l.stdout, /ID\s+OPENS\s+WORKS UNTIL\s+LAST USED\s+NOTE/);
  assert.match(l.stdout, /every address\s+.*for a test/);
  assert.match(l.stdout, /port 3000/);
  assert.ok(!l.stdout.includes(token));
  const listed = fibre(["share", id, "--list", "--json"]).json;
  assert.deepEqual([listed.private, listed.links.length], [true, 2]);
  assert.equal(fibre(["share", id, "--list", "--note", "x"]).code, 2);

  // a copy of a private sandbox is private
  const forked = fibre(["fork", id, "--json"], { timeout: 300 });
  assert.equal(forked.code, 0, forked.stderr);
  cleanup.sandboxes.add(forked.json.copies[0].id);
  cleanup.snapshots.add(forked.json.snapshot);
  assert.equal(fibre(["get", forked.json.copies[0].id, "--json"]).json.private, true);
  assert.equal(fibre(["delete", forked.json.copies[0].id]).code, 0);
  cleanup.sandboxes.delete(forked.json.copies[0].id);

  // revoked, the link opens nothing
  const mine = listed.links.find((x) => x.note === "for a test");
  const gone = fibre(["share", id, "--revoke", mine.id]);
  assert.match(gone.stdout, /is revoked: it opens nothing from now on/);
  assert.notEqual(fibre(["share", id, "--revoke", mine.id]).code, 0);
  await wait(6000);
  assert.equal((await visit(url, { "x-fibre-link": token })).status, 401);

  // public again: anybody; a link then says it adds nothing; a port's address is not opened to everybody by a share
  assert.equal(fibre(["update", id, "--private", "--public"]).code, 2);
  const pub = fibre(["update", id, "--public"]);
  assert.match(pub.stderr, new RegExp(`${id} is public now`));
  await wait(3000);
  assert.equal((await visit(url)).status, 200);
  assert.match(fibre(["share", id]).stderr, /is public: anybody with its address reaches it, link or not/);
  const refused = fibre(["share", id, "4000"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /has no address yet/);
  const back = fibre(["update", id, "--private", "--json"]);
  assert.equal(back.json.private, true);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
});

await test("top and activity: what a sandbox is doing and costing, what happened to it, and what a turn cost", () => {
  const name = `top-${RUN}`;
  const made = fibre(["create", "--name", name, "--label", `run=${RUN}`, "--lifetime", "20m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  assert.equal(fibre(["exec", id, "--detach", "--", "sh", "-c", "timeout 20 sh -c 'while :; do :; done'"]).code, 0);
  fibre(["exec", id, "--", "sleep", "2"]);
  const t = fibre(["top", id, "--once", "--json"]);
  assert.equal(t.code, 0, t.stderr);
  assert.equal(t.json.length, 1);
  const s = t.json[0];
  assert.deepEqual([s.id, s.name, s.status], [id, name, "running"]);
  assert.ok(s.cpu_percent > 50, `a busy loop shows: ${s.cpu_percent}`);
  assert.ok(s.memory_mb > 0 && s.memory_limit_mb >= s.memory_mb, JSON.stringify(s));
  assert.ok(s.cost.total >= s.cost.this_wake && s.cost.this_wake >= 0, JSON.stringify(s.cost));
  const table = fibre(["top", "--once", "--label", `run=${RUN}`]);
  assert.match(table.stdout, /NAME\s+STATUS\s+CPU\s+MEMORY\s+DISK\s+AWAKE\s+TODAY\s+TOTAL/);
  assert.match(table.stdout, new RegExp(`${name}\\s+running\\s+\\d+%\\s+\\d+ MB / \\d+(\\.\\d)? GB`));
  assert.equal(fibre(["top", "--once", "--interval", "0"]).code, 2);

  // a turn's cost, after it (a script in place of the agent)
  fibre(["exec", id, "--", "sh", "-c", "mkdir -p /work/project"]);
  const turn = fibre(["prompt", id, "--no-checkpoint", "say hi"], { env: { FIBRE_PROMPT_STAND_IN: 'echo "working on: $1"; sleep 2; echo finished' } });
  assert.equal(turn.code, 0, turn.stdout + turn.stderr);
  assert.match(turn.stderr, new RegExp(`this turn: \\d+s, (under )?\\$\\d+\\.\\d+ · ${id} so far: (under )?\\$\\d+\\.\\d+`));

  const act = fibre(["activity", id]);
  assert.equal(act.code, 0, act.stderr);
  assert.match(act.stdout, /WHEN\s+WHAT/);
  assert.match(act.stdout, /created/);
  const items = fibre(["activity", id, "--json"]).json;
  assert.ok(items.some((i) => i.kind === "create"), JSON.stringify(items));
  assert.equal(fibre(["activity", id, "--limit", "0"]).code, 2);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
});

await test("more agents: each one's events as steps, a missing key, and stop, steer and follow a running turn", () => {
  const made = fibre(["create", "--label", `run=${RUN}`, "--lifetime", "20m", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  // OpenCode's events as recorded in a sandbox, replayed by a stand-in
  const oc = [
    { type: "step_start", part: { type: "step-start" } },
    { type: "tool_use", part: { type: "tool", tool: "shell", state: { status: "completed", input: { command: "ls" }, output: "app.py\n" } } },
    { type: "step_finish", part: { type: "step-finish", reason: "tool-calls", tokens: { input: 389, output: 16, reasoning: 107 } } },
    { type: "tool_use", part: { type: "tool", tool: "edit", state: { status: "completed", input: { path: "app.py" } } } },
    { type: "text", part: { type: "text", text: "Added print(2) to app.py." } },
    { type: "step_finish", part: { type: "step-finish", reason: "stop", tokens: { input: 512, output: 47, reasoning: 177 } } },
  ];
  const replay = (events) => ({ FIBRE_PROMPT_STAND_IN: `printf '%s\\n' ${events.map((e) => `'${JSON.stringify(e)}'`).join(" ")}` });
  const o = fibre(["prompt", id, "--no-checkpoint", "--agent", "opencode", "add print(2)"], { env: replay(oc) });
  assert.equal(o.code, 0, o.stdout + o.stderr);
  assert.match(o.stdout, /▸ shell {2}ls\n▸ edit {2}app\.py\nAdded print\(2\) to app\.py\./);
  assert.match(o.stderr, new RegExp(`done, 1248 tokens\\. Next: fibre prompt ${id} --agent opencode "…" continues it\\.`));
  // Gemini CLI's events (from its documentation): the text in pieces, a tool, the result
  const gm = [
    { type: "init", session_id: "s", model: "gemini-x" },
    { type: "message", role: "user", content: "write the tests" },
    { type: "tool_use", tool_name: "run_shell_command", tool_id: "t1", parameters: { command: "npm test" } },
    { type: "tool_result", tool_id: "t1", status: "success", output: "ok" },
    { type: "message", role: "assistant", content: "The tests ", delta: true },
    { type: "message", role: "assistant", content: "pass.", delta: true },
    { type: "result", status: "success", stats: { total_tokens: 10 } },
  ];
  const gr = fibre(["prompt", id, "--no-checkpoint", "--agent", "gemini", "write the tests"], { env: replay(gm) });
  assert.equal(gr.code, 0, gr.stdout + gr.stderr);
  assert.match(gr.stdout, /Gemini CLI \(gemini-x\)\n▸ run_shell_command {2}npm test\nThe tests pass\./);
  assert.match(gr.stderr, /each Gemini CLI turn starts fresh/);
  // no key: not started, and what to do
  const nk = fibre(["prompt", id, "--no-checkpoint", "--agent", "amp", "x"], { env: replay([{ type: "fibre_needs_key", agent: "amp" }]) });
  assert.match(nk.stderr, /Amp needs a key\. Store it once \(fibre secret set AMP_API_KEY/);
  assert.equal(fibre(["prompt", id, "--agent", "amp", "--model", "m", "x"]).code, 2);
  assert.equal(fibre(["prompt", id, "--stop", "--follow"]).code, 2);
  assert.equal(fibre(["prompt", id, "--stop", "x"]).code, 2);

  // a long turn in the background: follow it, steer it, stop it
  const slow = { FIBRE_PROMPT_STAND_IN: 'echo "working on: $1"; i=0; while [ $i -lt 120 ]; do i=$((i+1)); echo "step $i"; sleep 1; done; echo finished' };
  assert.match(fibre(["prompt", id, "--stop"]).stderr, /No turn is running/);
  const det = fibre(["prompt", id, "--no-checkpoint", "--detach", "the slow task"], { env: slow });
  assert.equal(det.code, 0, det.stderr);
  const follow = spawnSync(BIN[0], [...BIN.slice(1), "prompt", id, "--follow"], { env, timeout: 6000 });
  assert.match(follow.stdout.toString(), /working on: the slow task\nstep 1\n/);
  const steer = fibre(["prompt", id, "--no-checkpoint", "--steer", "a new direction"], { env: { FIBRE_PROMPT_STAND_IN: 'echo "now: $1"' } });
  assert.equal(steer.code, 0, steer.stdout + steer.stderr);
  assert.match(steer.stderr, new RegExp(`stopped the running turn in ${id} \\(started \\d+s ago\\)`));
  assert.match(steer.stdout, /now: a new direction/);
  const again = fibre(["prompt", id, "--no-checkpoint", "--detach", "another slow task"], { env: slow });
  assert.equal(again.code, 0);
  assert.match(fibre(["prompt", id, "--stop"]).stderr, /stopped the running turn/);
  const left = fibre(["commands", id, "--json"]).json.filter((c) => c.status === "running" && c.command[3] === "fibre-prompt");
  assert.deepEqual(left, []);
  assert.equal(fibre(["delete", id]).code, 0);
  cleanup.sandboxes.delete(id);
});

await test("fibre.toml: init, then create reads it: settings, the repo's files (ignored ones left out, .git in), setup once, the start command kept running at its address", async () => {
  const dir = join(work, "tomlproj");
  mkdirSync(join(dir, "node_modules", "big"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "big", "x.js"), "ignored");
  writeFileSync(join(dir, "dist", "out.js"), "ignored");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n");
  writeFileSync(join(dir, "server.py"), "import http.server, os\nclass H(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.end_headers(); self.wfile.write(open('marker.txt').read().encode())\nhttp.server.HTTPServer(('0.0.0.0', 8080), H).serve_forever()\n");
  writeFileSync(join(dir, "notes.txt"), "untracked but not ignored");
  spawnSync("git", ["init", "-q", "."], { cwd: dir });
  spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "server.py", ".gitignore"], { cwd: dir });
  spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "first"], { cwd: dir });
  const name = `proj-${RUN}`;
  // init writes a skeleton; then the real file
  assert.match(fibre(["init"], { cwd: dir }).stdout, /wrote fibre\.toml\. Next: fibre create/);
  assert.equal(fibre(["init"], { cwd: dir }).code, 2);
  writeFileSync(join(dir, "fibre.toml"), [
    `name = "${name}"`, `size = "xsmall"`, `port = 8080`, `idle_timeout = "40s"`, `lifetime = "20m"`, `labels = { run = "${RUN}" }`,
    `[env]`, `GREETING = "hello"`,
    `[setup]`, `run = "echo setup-$GREETING >> marker.txt"`,
    `[start]`, `run = "python3 server.py"`, ``,
  ].join("\n"));
  const made = fibre(["create", "--json"], { cwd: dir, timeout: 600 });
  assert.equal(made.code, 0, made.stdout + made.stderr);
  const r = made.json;
  cleanup.sandboxes.add(r.id);
  assert.equal(r.name, name);
  assert.equal(r.files.to, "/work/tomlproj");
  assert.equal(r.setup.exit_code, 0);
  assert.ok(r.start.command_id);
  const sh = (cmd) => fibre(["exec", r.id, "--", "sh", "-c", cmd]).stdout.trim();
  assert.equal(sh("cd /work/tomlproj && ls -A | sort | tr '\\n' ' '"), ".git .gitignore fibre.toml marker.txt notes.txt server.py");
  assert.equal(sh("cd /work/tomlproj && git log --oneline | wc -l"), "1");
  assert.equal(sh("cat /work/tomlproj/marker.txt"), "setup-hello");
  const got = fibre(["get", r.id, "--json"]).json;
  assert.deepEqual([got.size, got.labels.name, got.labels.run], ["xsmall", name, RUN]);
  let body = "";
  for (let i = 0; i < 20 && !body.includes("setup-hello"); i++) {
    body = await fetch(r.url).then((x) => x.text()).catch(() => "");
    if (!body.includes("setup-hello")) await new Promise((res) => setTimeout(res, 1000));
  }
  assert.match(body, /setup-hello/);
  // the same file again: a free name, the setup run once in that one too
  const second = fibre(["create", "--json", "--lifetime", "5m"], { cwd: dir, timeout: 600 });
  assert.equal(second.code, 0, second.stderr);
  cleanup.sandboxes.add(second.json.id);
  assert.equal(second.json.name, `${name}-2`);
  assert.equal(fibre(["get", second.json.id, "--json"]).json.expires_at !== null, true);
  assert.equal(fibre(["delete", second.json.id]).code, 0);
  cleanup.sandboxes.delete(second.json.id);
  // --no-config: a plain sandbox
  const plain = fibre(["create", "--no-config", "--lifetime", "5m", "--json"], { cwd: dir });
  assert.equal(plain.json.labels?.name, undefined);
  fibre(["delete", plain.json.id]);
  // asleep and woken by a visit: the server is still there
  let st = "running";
  for (let i = 0; i < 30 && st === "running"; i++) {
    await new Promise((res) => setTimeout(res, 4000));
    st = fibre(["get", r.id, "--json"]).json.status;
  }
  assert.notEqual(st, "running");
  assert.match(await fetch(r.url).then((x) => x.text()), /setup-hello/);
  assert.equal(sh("cat /work/tomlproj/marker.txt"), "setup-hello");
  assert.equal(fibre(["delete", r.id]).code, 0);
  cleanup.sandboxes.delete(r.id);
});

await test("wait-port: until a late server listens, and a timeout; fork --env: the copy's commands get the new value", () => {
  const made = fibre(["create", "--label", `run=${RUN}`, "--lifetime", "20m", "--env", "STAGE=dev", "--env", "KEEP=k", "--json"]);
  assert.equal(made.code, 0, made.stderr);
  const id = made.json.id;
  cleanup.sandboxes.add(id);
  assert.equal(fibre(["exec", id, "--detach", "--keep", "--", "sh", "-c", "sleep 4; exec python3 -m http.server 8123"]).code, 0);
  const t0 = Date.now();
  const w = fibre(["wait-port", id, "8123", "--timeout", "40s", "--json"]);
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual([w.json.port, w.json.listening], [8123, true]);
  assert.ok(Date.now() - t0 > 2500, "it waited for the server");
  assert.equal(fibre(["exec", id, "--", "sh", "-c", "curl -s -o /dev/null -w '%{http_code}' localhost:8123"]).stdout.trim(), "200");
  const none = fibre(["wait-port", id, "8999", "--timeout", "3s"]);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /Nothing listens on port 8999/);
  assert.equal(fibre(["wait-port", id, "70000"]).code, 2);

  const name = `forkenv-${RUN}`;
  const f = fibre(["fork", id, name, "--env", "STAGE=staging", "--json"], { timeout: 300 });
  assert.equal(f.code, 0, f.stderr);
  const copy = f.json.copies[0].id;
  cleanup.sandboxes.add(copy);
  cleanup.snapshots.add(f.json.snapshot);
  assert.equal(fibre(["exec", copy, "--", "sh", "-c", 'echo "$STAGE $KEEP"']).stdout.trim(), "staging k");
  assert.equal(fibre(["exec", id, "--", "sh", "-c", 'echo "$STAGE $KEEP"']).stdout.trim(), "dev k");
  for (const s of [copy, id]) {
    assert.equal(fibre(["delete", s]).code, 0);
    cleanup.sandboxes.delete(s);
  }
  fibre(["snapshot", "delete", f.json.snapshot]);
  cleanup.snapshots.delete(f.json.snapshot);
});

await test("feedback: a message, piped, about a sandbox; empty refused", () => {
  const a = fibre(["feedback", `the cli test says hello (${RUN})`]);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /Thank you: the Fibre team received it\. \([0-9a-f-]{36}\)/);
  const piped = fibre(["feedback", "--json"], { input: `piped from the cli test (${RUN})` });
  assert.match(piped.json.id, /^[0-9a-f-]{36}$/);
  const about = fibre(["feedback", "--sandbox", SBX, "--json", "about this sandbox"]);
  assert.equal(about.code, 0, about.stderr);
  assert.equal(fibre(["feedback"], { input: "" }).code, 2);
  assert.equal(fibre(["feedback", "x".repeat(4001)]).code, 2);
});

await test("domain: add prints the record, stays pending with the reason, list shows it, remove takes it off", () => {
  const name = `cli-${RUN}.example.com`;
  const a = fibre(["domain", "add", SBX, name]);
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, new RegExp(`CNAME  ${name.replace(/\./g, "\\.")}  →  sbx-[0-9a-f]{10}--`));
  assert.match(a.stdout, /pending/);
  const l = fibre(["domain", "list", SBX, "--json"]);
  const d = l.json.domains.find((x) => x.domain === name);
  assert.equal(d.status, "pending");
  assert.match(d.error, /points somewhere else|No DNS record/);
  assert.equal(fibre(["domain", "add", SBX, name]).code, 3);
  assert.equal(fibre(["domain", "add", SBX, "10.0.0.1"]).code, 3);
  assert.equal(fibre(["domain", "add", SBX, name, "--port", "x"]).code, 2);
  assert.equal(fibre(["domain", "remove", SBX, name]).code, 0);
  assert.equal(fibre(["domain", "list", SBX, "--json"]).json.domains.some((x) => x.domain === name), false);
});

await test("computer: a desktop's screen, a click, typing, keys, the pointer, a whole turn in one call", () => {
  const d = fibre(["create", "--needs", "desktop", "--lifetime", "10m", "--label", `run=${RUN}`, "--json"], { timeout: 300 });
  assert.equal(d.code, 0, d.stderr);
  const DESK = d.json.id;
  cleanup.sandboxes.add(DESK);
  const shot = join(work, "screen.png");
  const s = fibre(["computer", "screenshot", DESK, "-o", shot, "--json"]);
  assert.equal(s.code, 0, s.stderr);
  assert.deepEqual(s.json.screen, { width: 1280, height: 800 });
  assert.equal(readFileSync(shot).subarray(1, 4).toString(), "PNG");
  const z = fibre(["computer", "screenshot", DESK, "-o", join(work, "zoom.png"), "--region", "0,0,200,100"]);
  assert.equal(z.code, 0, z.stderr);
  assert.equal(readFileSync(join(work, "zoom.png")).readUInt32BE(16), 200);
  assert.equal(fibre(["computer", "click", DESK, "640", "400"]).stdout, "ok\n");
  assert.equal(fibre(["computer", "move", DESK, "100", "120"]).code, 0);
  assert.equal(fibre(["computer", "cursor", DESK]).stdout, "100,120\n");
  assert.equal(fibre(["computer", "key", DESK, "Escape"]).code, 0);
  assert.equal(fibre(["computer", "scroll", DESK, "down", "2", "--at", "640,400"]).code, 0);
  assert.equal(fibre(["computer", "type", DESK, "hello", "from", "the", "cli"]).code, 0);
  // a whole turn: the first that fails stops the rest, and the exit code says so
  const turn = join(work, "turn.json");
  writeFileSync(turn, JSON.stringify([{ action: "mouse_move", coordinate: [10, 10] }, { action: "key", text: "NoSuchKey" }, { action: "left_click" }]));
  const a = fibre(["computer", "act", DESK, turn, "--screenshot", join(work, "after.png")]);
  assert.equal(a.code, 1, a.stdout + a.stderr);
  assert.match(a.stdout, /1\. mouse_move: ok\n2\. key: failed: .*NoSuchKey.*\n3\. left_click: not run/);
  assert.ok(existsSync(join(work, "after.png")));
  const piped = fibre(["computer", "act", DESK, "-", "--json"], { input: JSON.stringify({ actions: [{ action: "cursor_position" }] }) });
  assert.deepEqual(piped.json.results[0].cursor, { x: 10, y: 10 });
  // usage mistakes stop before the API; an API refusal names the field
  assert.equal(fibre(["computer", "click", DESK, "640"]).code, 2);
  assert.equal(fibre(["computer", "scroll", DESK, "sideways"]).code, 2);
  const off = fibre(["computer", "click", DESK, "5000", "10"]);
  assert.equal(off.code, 1);
  assert.match(off.stderr, /outside the 1280x800 screen/);
  // a sandbox without a desktop says how to get one
  const plain = fibre(["computer", "screenshot", SBX, "-o", join(work, "none.png")]);
  assert.equal(plain.code, 3, plain.stderr);
  assert.match(plain.stderr, /needs: \["desktop"\]/);
  assert.equal(fibre(["delete", DESK]).code, 0);
  cleanup.sandboxes.delete(DESK);
});

await test("delete", () => {
  assert.equal(fibre(["delete", SBX]).code, 0);
  cleanup.sandboxes.delete(SBX);
});

// clean up whatever a failed test left
for (const id of cleanup.sandboxes) fibre(["delete", id]);
for (const name of cleanup.snapshots) fibre(["snapshot", "delete", name]);
for (const id of cleanup.keys) fibre(["key", "revoke", id]);
rmSync(work, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
