import { Argument, Command, Option } from "commander";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CliError, EXIT, type GlobalOptions } from "../context.js";
import { serve } from "../mcp.js";
import { dim, printJson } from "../output.js";

const AGENTS = ["claude", "codex", "cursor", "opencode"] as const;
type Agent = (typeof AGENTS)[number];

/**
 * The command an agent runs to start this server. For one project, plain `fibre` (the file is shared with the
 * team); for the user, the full path of this program, because an agent started from a desktop app may not have
 * the install folder on its PATH.
 */
function serverCommand(project: boolean): string[] {
  if (project) return ["fibre", "mcp"];
  // run by Node (or Bun) from the npm package: the runtime and the script; the standalone program: itself
  if (/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) return [process.execPath, resolve(process.argv[1]), "mcp"];
  return [process.execPath, "mcp"];
}

/** Run an agent's own command; its output goes to the terminal as it is. */
function agentCli(name: string, args: string[]): void {
  process.stderr.write(dim(`$ ${name} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}\n`));
  const r = spawnSync(name, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (r.error) throw new CliError(`\`${name}\` was not found. Install it first, or add the server by hand with the block from \`fibre mcp config\`.`, EXIT.failed);
  if (r.status !== 0) throw new CliError(`\`${name}\` did not add the server (exit code ${r.status}).`, EXIT.failed);
}

/** Cursor has no command for this: add the server to its mcp.json, keeping every other server in the file. */
function addToCursor(project: boolean, command: string[]): string {
  const file = project ? join(process.cwd(), ".cursor", "mcp.json") : join(homedir(), ".cursor", "mcp.json");
  let config: any = {};
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new CliError(`${file} is not valid JSON; fix it first, then run this again.`, EXIT.failed);
    }
  }
  config.mcpServers = { ...(config.mcpServers ?? {}), fibre: { command: command[0], args: command.slice(1) } };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  return file;
}

export function register(program: Command, g: () => GlobalOptions): void {
  const mcp = program
    .command("mcp")
    .description("Give a coding agent Fibre's tools: run `fibre mcp add <agent>` once, and the agent starts `fibre mcp` itself")
    .addHelpText(
      "after",
      `
Set up an agent:
  fibre mcp add claude      Claude Code
  fibre mcp add codex       Codex
  fibre mcp add cursor      Cursor
  fibre mcp add opencode    OpenCode
  fibre mcp config          the JSON block for any other agent

The server uses the key from \`fibre login\` (or FIBRE_API_KEY), so no key goes in the agent's settings.`,
    );

  mcp
    .command("start", { isDefault: true })
    .description("Run the MCP server on stdin and stdout (what the agent runs; `fibre mcp` does the same)")
    .option("--root <dir>", "the only local folder upload and download may touch (the folder it starts in unless set)")
    .action((o) => {
      const root = resolve(o.root ?? process.cwd());
      if (!existsSync(root)) throw new CliError(`${root} does not exist`, EXIT.usage);
      serve(g, root);
    });

  mcp
    .command("add")
    .description("Add the Fibre MCP server to a coding agent's settings")
    .addArgument(new Argument("<agent>", "the agent: " + AGENTS.join(", ")).choices(AGENTS))
    .addOption(new Option("--project", "for the project in this folder only, instead of every project"))
    .action((agent: Agent, o) => {
      const project = !!o.project;
      const command = serverCommand(project);
      let where: string;
      if (agent === "claude") {
        agentCli("claude", ["mcp", "add", "--scope", project ? "project" : "user", "fibre", "--", ...command]);
        where = project ? ".mcp.json in this folder" : "Claude Code's user settings";
      } else if (agent === "codex") {
        if (project) throw new CliError("Codex adds servers for the user only: run `fibre mcp add codex` without --project.", EXIT.usage);
        agentCli("codex", ["mcp", "add", "fibre", "--", ...command]);
        where = "~/.codex/config.toml";
      } else if (agent === "opencode") {
        agentCli("opencode", ["mcp", "add", "fibre", ...(project ? [] : ["--global"]), "--", ...command]);
        where = project ? "this project's OpenCode config" : "OpenCode's global config";
      } else {
        where = addToCursor(project, command);
      }
      if (g().json) return printJson({ agent, added: "fibre", command, where });
      process.stdout.write(`Added the fibre MCP server to ${where}.\nStart a new ${agent} session to use it. It signs in with your \`fibre login\` key.\n`);
    });

  mcp
    .command("config")
    .description("Print the server's settings as JSON, to paste into any agent that reads an mcpServers block")
    .option("--project", "use plain `fibre` as the command, for a settings file you share")
    .action((o) => {
      const command = serverCommand(!!o.project);
      printJson({ mcpServers: { fibre: { command: command[0], args: command.slice(1) } } });
    });
}
