import { Command } from "commander";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type GlobalOptions } from "../context.js";
import { printJson } from "../output.js";
import { SKILL_FILES } from "../skill-files.js";

/**
 * Where agents look for skills: `.agents/skills` is read by Codex, Cursor, OpenCode and VS Code; Claude Code reads
 * only `.claude/skills`. Writing both reaches all of them.
 */
const targets = (base: string) => [join(base, ".agents", "skills", "fibre"), join(base, ".claude", "skills", "fibre")];

export function register(program: Command, g: () => GlobalOptions): void {
  const skill = program.command("skill").description("The Fibre skill for coding agents: when and how to use Fibre");

  skill
    .command("install")
    .description("Install the Fibre skill for your coding agents (Claude Code, Codex, Cursor, OpenCode, VS Code)")
    .option("--project", "for the project in this folder only, instead of every project")
    .action((o) => {
      const dirs = targets(o.project ? process.cwd() : homedir());
      for (const dir of dirs)
        for (const [path, content] of Object.entries(SKILL_FILES)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), content);
        }
      if (g().json) return printJson({ installed: dirs, files: Object.keys(SKILL_FILES) });
      process.stdout.write(`Installed the fibre skill in:\n${dirs.map((d) => `  ${d}\n`).join("")}Agents pick it up in their next session.\n`);
    });
}
