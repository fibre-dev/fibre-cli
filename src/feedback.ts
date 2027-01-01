import { release, platform } from "node:os";
import type { Fibre } from "@fibre-dev/sdk";
import { VERSION } from "./version.js";

/**
 * Feedback to the Fibre team, from `fibre feedback` and the MCP tool: the message,
 * and where it comes from (this CLI's version, the operating system, the agent it runs in). Never files, keys or the
 * values of variables: an agent's presence is read from the names its makers document, and only the agent's name is sent.
 */
const AGENTS: [string, string][] = [
  ["CLAUDECODE", "claude-code"],
  ["CODEX_SANDBOX", "codex"],
  ["CODEX_THREAD_ID", "codex"],
  ["OPENCODE", "opencode"],
  ["GEMINI_CLI", "gemini-cli"],
  ["AMP_THREAD_ID", "amp"],
  ["CURSOR_AGENT", "cursor"],
];

export function feedbackContext(via: "cli" | "mcp" | "mcp-hosted"): Record<string, string> {
  // hosted: this process is Fibre's own server, not the user's machine
  if (via === "mcp-hosted") return { client: via, version: VERSION };
  const agent = AGENTS.find(([name]) => process.env[name])?.[1];
  return { client: via, version: VERSION, os: `${platform()} ${release()}`, ...(agent ? { agent } : {}) };
}

export async function sendFeedback(fibre: Fibre, message: string, via: "cli" | "mcp" | "mcp-hosted", sandbox?: string): Promise<{ id: string; received_at: string }> {
  return fibre.json<{ id: string; received_at: string }>("POST", "/v1/feedback", { body: { message, ...(sandbox ? { sandbox } : {}), context: feedbackContext(via) } });
}
