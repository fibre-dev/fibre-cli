// The hosted MCP server (`https://api.fibre.dev/mcp`), driven as an assistant would: Streamable HTTP with a Fibre API
// key in the Authorization header. The same tools as `fibre mcp` without upload and download, and the same workflow
// as test/mcp.mjs: a project written in, a failing test fixed, a server at its public URL, long commands, limits.
//   FIBRE_API_KEY=... [FIBRE_MCP_URL=https://api.fibre.dev/mcp] node test/mcp-hosted.mjs
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const KEY = process.env.FIBRE_API_KEY;
if (!KEY) throw new Error("set FIBRE_API_KEY");
const URL_ = process.env.FIBRE_MCP_URL || `${(process.env.FIBRE_API_URL || "https://api.fibre.dev").replace(/\/+$/, "")}/mcp`;
const RUN = `mcp-hosted-${Date.now().toString(36)}`;
const TOOLS = [
  "create_sandbox", "list_sandboxes", "get_sandbox", "delete_sandbox", "run_command", "get_command", "kill_command",
  "write_file", "read_file", "list_files", "get_url", "create_snapshot", "desktop_screenshot", "desktop_act", "send_feedback",
];
const cleanup = { sandboxes: new Set(), snapshots: new Set() };

async function connect(o = {}) {
  const client = new Client({ name: "fibre-e2e-hosted", version: "1.0.0" }, o.era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  const headers = o.key === null ? {} : { Authorization: `Bearer ${o.key ?? KEY}` };
  await client.connect(new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers } }));
  return client;
}
async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text ?? "").join("\n"), data: r.structuredContent, isError: !!r.isError };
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

let agent;
let SBX;

await test("no key, or a wrong one: refused before anything runs", async () => {
  await assert.rejects(connect({ key: null }));
  await assert.rejects(connect({ key: "fb_live_" + "x".repeat(40) }));
  const r = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer /);
});

await test("connects in the 2026-07-28 era: instructions without this machine, 15 tools in order", async () => {
  const c = await connect({ era: "modern" });
  assert.deepEqual((await c.listTools()).tools.map((t) => t.name), TOOLS);
  assert.doesNotMatch(c.getInstructions() ?? "", /this machine/);
  await c.close();
});

await test("connects in the 2025 era too", async () => {
  agent = await connect();
  assert.equal((await agent.listTools()).tools.length, 15);
});

await test("task 1: create a sandbox and write the project in", async () => {
  const c = await call(agent, "create_sandbox", { labels: { run: RUN }, lifetime_sec: 1200, port: 8000 });
  assert.equal(c.isError, false, c.text);
  SBX = c.data.id;
  cleanup.sandboxes.add(SBX);
  assert.match(c.data.url, /^https:\/\//);
  assert.equal((await call(agent, "write_file", { sandbox_id: SBX, path: "/work/app/calc.py", content: "def add(a, b):\n    return a - b\n" })).isError, false);
  const test_ = "import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\nif __name__ == '__main__':\n    unittest.main()\n";
  assert.equal((await call(agent, "write_file", { sandbox_id: SBX, path: "/work/app/test_calc.py", content: test_ })).isError, false);
  const l = await call(agent, "list_files", { sandbox_id: SBX, path: "/work/app" });
  assert.deepEqual(l.data.entries.map((e) => e.name).sort(), ["calc.py", "test_calc.py"]);
});

await test("task 2: the test fails, with the reason in the output", async () => {
  const r = await call(agent, "run_command", { sandbox_id: SBX, command: "cd /work/app && python3 -B -m unittest -q" });
  assert.notEqual(r.data.exit_code, 0, r.text);
  assert.match(r.data.stderr, /AssertionError: -1 != 5/);
});

await test("task 3: read the file, fix it, and the test passes", async () => {
  const f = await call(agent, "read_file", { sandbox_id: SBX, path: "/work/app/calc.py" });
  assert.match(f.text, /return a - b/);
  await call(agent, "write_file", { sandbox_id: SBX, path: "/work/app/calc.py", content: f.data.content.replace("a - b", "a + b") });
  const r = await call(agent, "run_command", { sandbox_id: SBX, command: "python3 -B -m unittest -q", cwd: "/work/app" });
  assert.equal(r.data.exit_code, 0, r.text);
});

await test("task 4: serve it in the background and reach it at the public URL", async () => {
  const s = await call(agent, "run_command", { sandbox_id: SBX, command: "cd /work/app && exec python3 -m http.server 8000", background: true, keep: true });
  assert.equal(s.isError, false, s.text);
  const url = (await call(agent, "get_url", { sandbox_id: SBX })).data.url;
  let body = "";
  for (let i = 0; i < 30 && !body.includes("calc.py"); i++) {
    try { body = await (await fetch(url, { signal: AbortSignal.timeout(10_000) })).text(); } catch { /* not up yet */ }
    if (!body.includes("calc.py")) await new Promise((r) => setTimeout(r, 1000));
  }
  assert.match(body, /calc\.py/, `the listing at ${url}`);
});

await test("task 5: take a snapshot of it", async () => {
  const name = `${RUN}-calc`;
  const t = await call(agent, "create_snapshot", { sandbox_id: SBX, name });
  assert.equal(t.isError, false, t.text);
  cleanup.snapshots.add(name);
  assert.equal(t.data.status, "uploading");
});

await test("a long command hands back its ID after wait_sec; get_command picks it up from the offsets", async () => {
  const r = await call(agent, "run_command", { sandbox_id: SBX, command: "echo first; sleep 4; echo second", wait_sec: 1 });
  assert.equal(r.data.status, "running", r.text);
  const g = await call(agent, "get_command", { sandbox_id: SBX, command_id: r.data.command_id, stdout_offset: r.data.stdout_offset, stderr_offset: r.data.stderr_offset, wait_sec: 20 });
  assert.equal(g.data.exit_code, 0, g.text);
  assert.equal(g.data.stdout, "second\n");
});

await test("kill_command stops a running command", async () => {
  const r = await call(agent, "run_command", { sandbox_id: SBX, command: "sleep 300", background: true });
  assert.equal((await call(agent, "kill_command", { sandbox_id: SBX, command_id: r.data.command_id })).isError, false);
  const g = await call(agent, "get_command", { sandbox_id: SBX, command_id: r.data.command_id, wait_sec: 15 });
  assert.notEqual(g.data.status, "running");
});

await test("stdin, env, exit codes", async () => {
  const r = await call(agent, "run_command", { sandbox_id: SBX, command: 'wc -c; echo "$WHO"; exit 3', stdin: "hello", env: { WHO: "agent" } });
  assert.equal(r.data.exit_code, 3);
  assert.equal(r.data.stdout.trim().split("\n").join(" "), "5 agent");
});

await test("a binary file is reported, not dumped", async () => {
  await call(agent, "run_command", { sandbox_id: SBX, command: "head -c 4096 /dev/urandom > /tmp/blob; printf '\\0' >> /tmp/blob" });
  const r = await call(agent, "read_file", { sandbox_id: SBX, path: "/tmp/blob" });
  assert.equal(r.data.binary, true);
  assert.doesNotMatch(r.text, /download/);
});

await test("API errors come back as tool errors the model can act on", async () => {
  const g = await call(agent, "get_sandbox", { sandbox_id: "sbx-0000000000" });
  assert.equal(g.isError, true);
  assert.match(g.text, /sandbox_not_found/);
  const bad = await call(agent, "create_sandbox", { size: "huge" });
  assert.equal(bad.isError, true);
});

await test("task 6: delete the sandbox", async () => {
  const d = await call(agent, "delete_sandbox", { sandbox_id: SBX });
  assert.equal(d.isError, false, d.text);
  cleanup.sandboxes.delete(SBX);
  assert.equal((await call(agent, "get_sandbox", { sandbox_id: SBX })).isError, true);
});

// what is left, gone
const api = (process.env.FIBRE_API_URL || "https://api.fibre.dev").replace(/\/+$/, "");
for (const id of cleanup.sandboxes) await fetch(`${api}/v1/sandboxes/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${KEY}` } }).catch(() => {});
for (const n of cleanup.snapshots) {
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${api}/v1/snapshots/${n}`, { method: "DELETE", headers: { authorization: `Bearer ${KEY}` } }).catch(() => null);
    if (!r || r.status !== 409) break;
    await new Promise((res) => setTimeout(res, 5000));
  }
}
await agent?.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
