# The HTTP API

Base URL `https://api.fibre.dev`. Every request sends `Authorization: Bearer $FIBRE_API_KEY`. Bodies are JSON;
durations are in seconds. An error answers with a status code and
`{"error": "what went wrong", "code": "sandbox_not_found", "request_id": "…", "docs_url": "…"}`: branch on `code`.

| Method and path | What it does |
|---|---|
| `POST /v1/sandboxes` | create: `size`, `image`, `runtime`, `needs`, `snapshot`, `labels`, `env_vars`, `secrets`, `lifetime_sec`, `idle_timeout_sec`, `exposed_port`, `network`. Send an `Idempotency-Key` header to make retries safe |
| `GET /v1/sandboxes?label.user=42` | list, filtered by labels |
| `GET /v1/sandboxes/{id}`, `PATCH`, `DELETE` | get, update (`lifetime_sec`, `idle_timeout_sec`, `labels`), delete |
| `POST /v1/sandboxes/{id}/commands` | start a command: `command` (an array, such as `["sh", "-c", "npm test"]`), `cwd`, `env`, `stdin`, `keep`, `timeout_sec` |
| `GET /v1/sandboxes/{id}/commands/{cid}` | its status and `exit_code` |
| `GET /v1/sandboxes/{id}/commands/{cid}/logs?follow=1` | its output as newline-delimited JSON, ending with `{"event": "end", …}` |
| `POST …/commands/{cid}/stdin`, `…/stdin/close`, `…/kill` | write input, close it, stop the command |
| `PUT /v1/sandboxes/{id}/files/content?path=…` | write a file (the body is its bytes) |
| `GET /v1/sandboxes/{id}/files/content?path=…` | read a file |
| `GET /v1/sandboxes/{id}/files?path=…` | list a folder |
| `POST /v1/snapshots` | take a snapshot of a running sandbox (files, memory, running programs): `name`, `from` (the sandbox's ID); `GET /v1/snapshots` lists them with `size_bytes` and `monthly_cost_usd` |
| `POST /v1/secrets`, `GET /v1/secrets`, `DELETE /v1/secrets/{name}` | stored secrets: `{name, value}` to set; values never come back. Name them with `secrets: ["NAME"]` on a command (that command only) or on `POST /v1/sandboxes` (every command) |

```bash
SBX=$(curl -sS -X POST https://api.fibre.dev/v1/sandboxes \
  -H "Authorization: Bearer $FIBRE_API_KEY" -H "Content-Type: application/json" \
  -d '{"lifetime_sec": 1800}' | jq -r .id)

curl -sS -X POST "https://api.fibre.dev/v1/sandboxes/$SBX/commands" \
  -H "Authorization: Bearer $FIBRE_API_KEY" -H "Content-Type: application/json" \
  -d '{"command": ["sh", "-c", "echo hello"]}'
```

The full reference, with every field and error: https://fibre.dev/docs/api-reference/introduction
