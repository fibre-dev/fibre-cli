// End-to-end tests of `fibre mcp`: an MCP client starts the server over stdio, as a coding agent does, and works
// through a real task against a real Fibre API. Also `fibre mcp add`, `fibre mcp config` and `fibre skill install`.
// Every sandbox and snapshot it makes is deleted at the end.
//
//   FIBRE_API_KEY=… FIBRE_API_URL=… FIBRE_BIN=./release/fibre-linux-x64 node test/mcp.mjs
//   (FIBRE_BIN unset: node dist/index.js)
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const BIN = process.env.FIBRE_BIN ? [process.env.FIBRE_BIN] : [process.execPath, join(process.cwd(), "dist/index.js")];
const KEY = process.env.FIBRE_API_KEY;
if (!KEY) throw new Error("set FIBRE_API_KEY");
const work = mkdtempSync(join(tmpdir(), "fibre-mcp-e2e-"));
const project = join(work, "project");
const env = { ...process.env, FIBRE_CONFIG_DIR: join(work, "config"), NO_COLOR: "1" };
const RUN = `mcp-${Date.now().toString(36)}`;
const cleanup = { sandboxes: new Set(), snapshots: new Set() };

const TOOLS = [
  "create_sandbox", "list_sandboxes", "get_sandbox", "delete_sandbox", "run_command", "get_command", "kill_command",
  "write_file", "read_file", "list_files", "get_url", "create_snapshot", "desktop_screenshot", "desktop_act", "upload", "download", "send_feedback",
];

/** Start `fibre mcp` as an agent would, in `cwd`, and connect to it. */
async function connect(o = {}) {
  const client = new Client({ name: "fibre-e2e", version: "1.0.0" }, o.era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  const transport = new StdioClientTransport({
    command: BIN[0],
    args: [...BIN.slice(1), "mcp"],
    env: { ...env, ...(o.env ?? {}) },
    cwd: o.cwd ?? project,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (b) => (stderr += b));
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

/** Call a tool; returns { text, data, isError }. */
async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text ?? "").join("\n"), data: r.structuredContent, isError: !!r.isError };
}

function fibre(args, o = {}) {
  const r = spawnSync(BIN[0], [...BIN.slice(1), ...args], { env: { ...env, ...(o.env ?? {}) }, cwd: o.cwd ?? project, input: o.input, timeout: 120_000 });
  return { code: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`✗ ${name} (${Date.now() - t0} ms)\n    ${String(e.stack ?? e.message).split("\n").slice(0, 6).join("\n    ")}`);
  }
}

// the project the agent works on: a calculator whose test fails
mkdirSync(join(project, "app"), { recursive: true });
writeFileSync(join(project, "app", "calc.py"), "def add(a, b):\n    return a - b\n");
writeFileSync(
  join(project, "app", "test_calc.py"),
  "import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\nif __name__ == '__main__':\n    unittest.main()\n",
);
writeFileSync(join(work, "secret.txt"), "outside the project\n");

let agent;
let SBX;

await test("connects in the 2026-07-28 era: instructions, 14 tools in a fixed order, hints", async () => {
  agent = await connect({ era: "modern" });
  assert.equal(agent.client.getProtocolEra(), "modern");
  assert.match(agent.client.getInstructions() ?? "", /create_sandbox/);
  const { tools } = await agent.client.listTools();
  assert.deepEqual(tools.map((t) => t.name), TOOLS);
  const hint = (n) => tools.find((t) => t.name === n).annotations ?? {};
  assert.equal(hint("delete_sandbox").destructiveHint, true);
  assert.equal(hint("read_file").readOnlyHint, true);
  assert.equal(hint("run_command").readOnlyHint, undefined);
  for (const t of tools) assert.ok(t.description.length > 30, `${t.name} has a description`);
  assert.match(agent.stderr(), /MCP server ready/);
});

await test("connects in the 2025 era too (what most agents speak today)", async () => {
  const old = await connect();
  assert.equal(old.client.getProtocolEra(), "legacy");
  const r = await call(old.client, "list_sandboxes", { labels: { run: RUN } });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.data.sandboxes, []);
  await old.client.close();
});

await test("not signed in: every tool answers with how to sign in, not a crash", async () => {
  const anon = await connect({ env: { FIBRE_API_KEY: "", FIBRE_TOKEN: "", FIBRE_CONFIG_DIR: join(work, "nobody") } });
  const r = await call(anon.client, "list_sandboxes");
  assert.equal(r.isError, true);
  assert.match(r.text, /fibre login/);
  await anon.client.close();
});

// the task: put the project in a sandbox, run its test, fix the bug, run again, serve it, bring it back, clean up
await test("task 1: create a sandbox and upload the project", async () => {
  const c = await call(agent.client, "create_sandbox", { labels: { run: RUN }, lifetime_sec: 1200, port: 8000 });
  assert.equal(c.isError, false, c.text);
  SBX = c.data.id;
  cleanup.sandboxes.add(SBX);
  assert.match(SBX, /^sbx-/);
  assert.match(c.data.url, /^https:\/\//);
  const u = await call(agent.client, "upload", { sandbox_id: SBX, local_path: "app", sandbox_path: "/work/app" });
  assert.equal(u.isError, false, u.text);
  const l = await call(agent.client, "list_files", { sandbox_id: SBX, path: "/work/app" });
  assert.deepEqual(l.data.entries.map((e) => e.name).sort(), ["calc.py", "test_calc.py"]);
});

await test("task 2: the test fails, with the reason in the output", async () => {
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: "cd /work/app && python3 -m unittest -q" });
  assert.equal(r.isError, false, r.text);
  assert.notEqual(r.data.exit_code, 0);
  assert.match(r.data.stderr, /AssertionError: -1 != 5/);
  assert.match(r.text, /exit code 1/);
});

await test("task 3: read the file, fix it, and the test passes", async () => {
  const f = await call(agent.client, "read_file", { sandbox_id: SBX, path: "/work/app/calc.py" });
  assert.match(f.text, /return a - b/);
  const w = await call(agent.client, "write_file", { sandbox_id: SBX, path: "/work/app/calc.py", content: f.data.content.replace("a - b", "a + b") });
  assert.equal(w.isError, false, w.text);
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: "python3 -m unittest -q", cwd: "/work/app" });
  assert.equal(r.data.exit_code, 0, r.text);
  assert.match(r.data.stderr, /OK/);
});

await test("task 4: serve it in the background and reach it at the public URL", async () => {
  const s = await call(agent.client, "run_command", { sandbox_id: SBX, command: "cd /work/app && exec python3 -m http.server 8000", background: true, keep: true });
  assert.equal(s.isError, false, s.text);
  assert.match(s.data.command_id, /^[0-9a-f-]{36}$/);
  const g = await call(agent.client, "get_command", { sandbox_id: SBX, command_id: s.data.command_id });
  assert.notEqual(g.data.status, "exited", g.text);
  const url = (await call(agent.client, "get_url", { sandbox_id: SBX })).data.url;
  let body = "";
  for (let i = 0; i < 30 && !body.includes("calc.py"); i++) {
    try { body = await (await fetch(url, { signal: AbortSignal.timeout(10_000) })).text(); } catch { /* not up yet */ }
    if (!body.includes("calc.py")) await new Promise((r) => setTimeout(r, 1000));
  }
  assert.match(body, /calc\.py/, `the listing at ${url}`);
});

await test("task 5: download the fixed project to this machine", async () => {
  const d = await call(agent.client, "download", { sandbox_id: SBX, sandbox_path: "/work/app", local_path: "fixed" });
  assert.equal(d.isError, false, d.text);
  assert.match(readFileSync(join(project, "fixed", "calc.py"), "utf8"), /return a \+ b/);
});

await test("task 6: take a snapshot of it", async () => {
  const name = `${RUN}-calc`;
  const t = await call(agent.client, "create_snapshot", { sandbox_id: SBX, name });
  assert.equal(t.isError, false, t.text);
  cleanup.snapshots.add(name);
  assert.equal(t.data.name, name);
  // stored in the background: its status now, its size and cost once ready
  assert.equal(t.data.status, "uploading");
});

await test("a long command hands back its ID after wait_sec; get_command picks it up from the offsets", async () => {
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: "echo first; sleep 4; echo second", wait_sec: 1 });
  assert.equal(r.data.status, "running", r.text);
  assert.match(r.text, /Still running/);
  assert.equal(r.data.stdout, "first\n");
  const g = await call(agent.client, "get_command", {
    sandbox_id: SBX, command_id: r.data.command_id, stdout_offset: r.data.stdout_offset, stderr_offset: r.data.stderr_offset, wait_sec: 20,
  });
  assert.equal(g.data.exit_code, 0, g.text);
  assert.equal(g.data.stdout, "second\n");
});

await test("kill_command stops a running command", async () => {
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: "sleep 300", background: true });
  const k = await call(agent.client, "kill_command", { sandbox_id: SBX, command_id: r.data.command_id });
  assert.equal(k.isError, false, k.text);
  const g = await call(agent.client, "get_command", { sandbox_id: SBX, command_id: r.data.command_id, wait_sec: 15 });
  assert.notEqual(g.data.status, "running");
});

await test("stdin, env, exit codes", async () => {
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: 'wc -c; echo "$WHO"; exit 3', stdin: "hello", env: { WHO: "agent" } });
  assert.equal(r.data.exit_code, 3);
  assert.equal(r.data.stdout.trim().split("\n").join(" "), "5 agent");
});

await test("long output is cut in the middle, with the start and the end kept", async () => {
  const r = await call(agent.client, "run_command", { sandbox_id: SBX, command: "echo START; python3 -c \"print('x' * 200000)\"; echo END" });
  assert.ok(r.data.characters_cut > 150_000);
  assert.ok(r.text.length < 30_000, `${r.text.length} characters`);
  assert.match(r.data.stdout, /^START/);
  assert.match(r.data.stdout, /END\n$/);
  assert.match(r.data.stdout, /characters cut/);
});

await test("a binary file is reported, not dumped", async () => {
  await call(agent.client, "run_command", { sandbox_id: SBX, command: "head -c 4096 /dev/urandom > /tmp/blob; printf '\\0' >> /tmp/blob" });
  const r = await call(agent.client, "read_file", { sandbox_id: SBX, path: "/tmp/blob" });
  assert.equal(r.data.binary, true);
  assert.match(r.text, /binary file/);
});

await test("local paths outside the folder it started in are refused", async () => {
  for (const p of ["..", "../secret.txt", "/etc/passwd", join(work, "secret.txt")]) {
    const u = await call(agent.client, "upload", { sandbox_id: SBX, local_path: p, sandbox_path: "/tmp/x" });
    assert.equal(u.isError, true, p);
    assert.match(u.text, /outside the folder/);
  }
  const d = await call(agent.client, "download", { sandbox_id: SBX, sandbox_path: "/work/app/calc.py", local_path: "../stolen.py" });
  assert.equal(d.isError, true);
  assert.equal(existsSync(join(work, "stolen.py")), false);
});

await test("API errors and bad arguments come back as tool errors the model can act on", async () => {
  const g = await call(agent.client, "get_sandbox", { sandbox_id: "sbx-0000000000" });
  assert.equal(g.isError, true);
  assert.match(g.text, /sandbox_not_found/);
  assert.match(g.text, /list_sandboxes/);
  const bad = await call(agent.client, "create_sandbox", { size: "huge" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /size/);
});

await test("secrets: by name on run_command and create_sandbox", async () => {
  const name = `MCP_E2E_${Date.now()}`;
  // a direct secret: the value itself reaches the command (a protected one would be a stand-in)
  const set = fibre(["secret", "set", name, "--direct"], { input: "mcp-value" });
  assert.equal(set.code, 0, set.stderr);
  try {
    const none = await call(agent.client, "run_command", { sandbox_id: SBX, command: `printenv ${name} || echo absent` });
    assert.equal(none.data.stdout, "absent\n");
    const one = await call(agent.client, "run_command", { sandbox_id: SBX, command: `printenv ${name}`, secrets: [name] });
    assert.equal(one.data.stdout, "mcp-value\n", one.text);
    const c = await call(agent.client, "create_sandbox", { secrets: [name], lifetime_sec: 600, labels: { run: RUN } });
    assert.equal(c.isError, false, c.text);
    cleanup.sandboxes.add(c.data.id);
    const r = await call(agent.client, "run_command", { sandbox_id: c.data.id, command: `printenv ${name}` });
    assert.equal(r.data.stdout, "mcp-value\n");
    await call(agent.client, "delete_sandbox", { sandbox_id: c.data.id });
    cleanup.sandboxes.delete(c.data.id);
    const nf = await call(agent.client, "run_command", { sandbox_id: SBX, command: "env", secrets: [`${name}_NONE`] });
    assert.equal(nf.isError, true);
    assert.match(nf.text, /secret_not_found/);
  } finally {
    fibre(["secret", "delete", name]);
  }
});

await test("desktop: look, act, look again; a failed action stops the rest and says so", async () => {
  const c = await call(agent.client, "create_sandbox", { needs: ["desktop"], lifetime_sec: 600, labels: { run: RUN } });
  assert.equal(c.isError, false, c.text);
  const DESK = c.data.id;
  cleanup.sandboxes.add(DESK);
  const look = await agent.client.callTool({ name: "desktop_screenshot", arguments: { sandbox_id: DESK } });
  assert.equal(look.isError ?? false, false);
  assert.equal(look.content[0].type, "image");
  assert.equal(look.content[0].mimeType, "image/png");
  assert.match(look.content[1].text, /1280x800/);
  const zoom = await agent.client.callTool({ name: "desktop_screenshot", arguments: { sandbox_id: DESK, region: [0, 0, 100, 50] } });
  assert.equal(Buffer.from(zoom.content[0].data, "base64").readUInt32BE(16), 100);
  const act = await agent.client.callTool({ name: "desktop_act", arguments: { sandbox_id: DESK, actions: [{ action: "left_click", coordinate: [640, 400] }, { action: "type", text: "hi" }, { action: "cursor_position" }] } });
  assert.equal(act.isError ?? false, false, JSON.stringify(act.content[0]));
  assert.match(act.content[0].text, /1\. left_click: done\n2\. type: done\n3\. cursor_position: the pointer is at 640,400/);
  assert.equal(act.content[1].type, "image");
  const bad = await agent.client.callTool({ name: "desktop_act", arguments: { sandbox_id: DESK, actions: [{ action: "key", text: "NoSuchKey" }, { action: "left_click" }], screenshot: false } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /1\. key: failed: .*NoSuchKey.*\n2\. left_click: not run/);
  assert.equal(bad.content.length, 1);
  await call(agent.client, "delete_sandbox", { sandbox_id: DESK });
  cleanup.sandboxes.delete(DESK);
});

await test("send_feedback: an agent tells the team, and gets the receipt", async () => {
  const r = await call(agent.client, "send_feedback", { message: `the mcp test says hello (${RUN})` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.data.id, /^[0-9a-f-]{36}$/);
  assert.match(r.text, /Thank you: the Fibre team received it/);
  const empty = await call(agent.client, "send_feedback", { message: "" });
  assert.equal(empty.isError, true);
});

await test("task 7: delete the sandbox", async () => {
  const d = await call(agent.client, "delete_sandbox", { sandbox_id: SBX });
  assert.equal(d.isError, false, d.text);
  cleanup.sandboxes.delete(SBX);
  const g = await call(agent.client, "get_sandbox", { sandbox_id: SBX });
  assert.equal(g.isError, true);
  await agent.client.close();
});

await test("fibre mcp config prints a block any agent can read", () => {
  const r = fibre(["mcp", "config"]);
  assert.equal(r.code, 0, r.stderr);
  const s = JSON.parse(r.stdout).mcpServers.fibre;
  assert.equal(s.args.at(-1), "mcp");
  if (process.env.FIBRE_BIN) assert.deepEqual(s.args, ["mcp"], "the standalone program starts itself");
  assert.deepEqual(JSON.parse(fibre(["mcp", "config", "--project"]).stdout).mcpServers.fibre, { command: "fibre", args: ["mcp"] });
});

await test("fibre mcp add cursor adds itself and keeps the other servers", () => {
  const home = join(work, "home");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "other" } } }));
  const r = fibre(["mcp", "add", "cursor"], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.code, 0, r.stderr);
  const config = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(Object.keys(config.mcpServers), ["other", "fibre"]);
  assert.equal(config.mcpServers.fibre.args.at(-1), "mcp");
  assert.equal(fibre(["mcp", "add", "nobody"]).code, 2);
});

await test("fibre mcp add claude without Claude Code says what to do instead", () => {
  const r = fibre(["mcp", "add", "claude"], { env: { PATH: "/nonexistent" } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /fibre mcp config/);
});

await test("fibre skill install writes the skill where every agent looks", () => {
  const home = join(work, "home2");
  const r = fibre(["skill", "install"], { env: { HOME: home, USERPROFILE: home } });
  assert.equal(r.code, 0, r.stderr);
  for (const dir of [".agents", ".claude"]) {
    const skill = readFileSync(join(home, dir, "skills", "fibre", "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: fibre\ndescription: /);
    assert.ok(existsSync(join(home, dir, "skills", "fibre", "references", "cli.md")));
  }
  const p = fibre(["skill", "install", "--project", "--json"]);
  assert.equal(p.code, 0, p.stderr);
  assert.ok(existsSync(join(project, ".agents", "skills", "fibre", "SKILL.md")));
});

for (const id of cleanup.sandboxes) fibre(["delete", id]);
for (const name of cleanup.snapshots) fibre(["snapshot", "delete", name]);
rmSync(work, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
