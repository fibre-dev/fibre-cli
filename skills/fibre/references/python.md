# The Python SDK

`pip install fibre-sdk`, then `import fibre` (Python 3.11 and later). It reads the key from `FIBRE_API_KEY`.
Durations are in seconds. `AsyncSandbox` has the same methods for `asyncio`.

```python
import os

from fibre import NotFoundError, Sandbox, Secret, Snapshot

sbx = Sandbox.create(
    size="small",  # xsmall | small | medium | large | xlarge
    lifetime=1800,  # deleted after 30 minutes
    idle_timeout=120,  # sleeps after 2 quiet minutes
    labels={"user": "42"},
    exposed_port=3000,  # what sbx.url serves
)

# run and wait: exit_code, stdout, stderr
r = sbx.run("python3 -c 'print(2 ** 10)'", cwd="/work", env={"DEBUG": "1"})

# stream a long command
build = sbx.spawn("npm run build")
for chunk in build.output():  # chunk.stream: stdout | stderr; chunk.raw: the bytes
    print(chunk.data, end="")
done = build.wait()

# a server that keeps running through sleep and wake
sbx.spawn(["node", "server.js"], keep=True)
print(sbx.url)

# files
sbx.files.write("/work/data.json", '{"hello": "world"}')
text = sbx.files.read("/work/data.json")
entries = sbx.files.list("/work")["entries"]

# stored secrets: set once (by the user), then by name, to one command or to a sandbox; values never come back
Secret.set("OPENAI_API_KEY", os.environ["OPENAI_API_KEY"])
sbx.run("python3 agent.py", secrets=["OPENAI_API_KEY"])

# find it again, change it, delete it
for s in Sandbox.list(labels={"user": "42"}):
    print(s.id, s.status)
same = Sandbox.get(sbx.id)
same.update(lifetime=3600)
same.delete()

# deleted at the end of the block
with Sandbox.create(lifetime=600) as scratch:
    scratch.run("make test")

# snapshots: save the whole state with memory, start new sandboxes from it
snap = sbx.snapshot(name="my-stack")
copy = Sandbox.create(snapshot="my-stack")
```

Errors are typed: `NotFoundError`, `AuthenticationError`, `RateLimitError` and others, all `FibreError` with `code`,
`status` and `request_id`. A `run()` past its `timeout` raises `FibreTimeoutError`.

Docs: https://fibre.dev/docs/sdks/python
