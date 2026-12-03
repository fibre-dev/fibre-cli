# The TypeScript SDK

`npm install @fibre-dev/sdk`. It reads the key from `FIBRE_API_KEY`. Durations are in seconds.

```typescript
import { Sandbox, Secret, Snapshot, NotFoundError } from "@fibre-dev/sdk";

const sbx = await Sandbox.create({
  size: "small",              // xsmall | small | medium | large | xlarge
  lifetime: 1800,             // deleted after 30 minutes
  idleTimeout: 120,           // sleeps after 2 quiet minutes
  labels: { user: "42" },
  exposedPort: 3000,          // what sbx.url serves
});

// run and wait: { exitCode, stdout, stderr }
const r = await sbx.run("python3 -c 'print(2 ** 10)'", { cwd: "/work", env: { DEBUG: "1" } });

// stream a long command
const build = await sbx.spawn("npm run build");
for await (const chunk of build.output()) process.stdout.write(chunk.data);   // chunk.stream: stdout | stderr
const done = await build.wait();

// a server that keeps running through sleep and wake
await sbx.spawn(["node", "server.js"], { keep: true });
console.log(sbx.url);

// files
await sbx.files.write("/work/data.json", JSON.stringify({ hello: "world" }));
const text = await sbx.files.read("/work/data.json");
const { entries } = await sbx.files.list("/work");

// stored secrets: set once (by the user), then by name, to one command or to a sandbox; values never come back
await Secret.set("OPENAI_API_KEY", process.env.OPENAI_API_KEY!);
await sbx.run("python3 agent.py", { secrets: ["OPENAI_API_KEY"] });

// find it again, change it, delete it
for await (const s of Sandbox.list({ labels: { user: "42" } })) console.log(s.id, s.status);
const same = await Sandbox.get(sbx.id);
await same.update({ lifetime: 3600 });
await same.delete();

// snapshots: save the whole state with memory, start new sandboxes from it
const snap = await sbx.snapshot({ name: "my-stack" });
const copy = await Sandbox.create({ snapshot: "my-stack" });
```

Errors are typed: `NotFoundError`, `AuthenticationError`, `RateLimitError` and others, all `FibreError` with
`code`, `status` and `requestId`.

Docs: https://docs.fibre.dev/sdks/typescript
