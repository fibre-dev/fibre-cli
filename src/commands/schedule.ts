import { Command } from "commander";
import { CliError, EXIT, client, collect, type GlobalOptions } from "../context.js";
import { SANDBOX_ARG, sandboxId } from "../names.js";
import { dim, printJson, printTable, relative } from "../output.js";
import { commandLine } from "./run.js";

/**
 * `fibre schedule`: run a command in a sandbox at the times of a cron expression. The sandbox wakes for each run and
 * sleeps again after it; the last run's exit code and the end of its output are kept on the schedule.
 */
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const when = (iso: string) => `${new Date(iso).toLocaleString()} (${relative(iso)})`;

export function register(program: Command, g: () => GlobalOptions): void {
  const schedule = program.command("schedule").description("Run a command in a sandbox on a schedule: it wakes for each run");

  schedule
    .command("add")
    .description("Schedule a command: fibre schedule add my-app --cron '0 7 * * *' -- ./morning.sh")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<command...>", "the command, after --")
    .requiredOption("--cron <expression>", "when: minute hour day month weekday, such as '0 7 * * 1-5', or @hourly, @daily")
    .option("--tz <zone>", `the time zone of the expression (this computer's, ${localZone()}, if left out)`)
    .option("--cwd <dir>", "the directory to run in")
    .option("--secret <NAME>", "a stored secret the command gets as an environment variable (repeat for more)", collect)
    .addHelpText(
      "after",
      `
Examples:
  fibre schedule add my-app --cron '0 7 * * 1-5' -- npm run report          weekdays at 7:00 your time
  fibre schedule add my-app --cron @hourly --tz UTC -- ./sync.sh
  fibre schedule add my-app --cron '0 2 * * *' --secret ANTHROPIC_API_KEY -- claude -p "triage new issues" --dangerously-skip-permissions`,
    )
    .action(async (nameOrId: string, args: string[], o) => {
      const fibre = client(g());
      const id = await sandboxId(fibre, nameOrId);
      const r = await fibre.json<any>("POST", `/v1/sandboxes/${id}/schedules`, {
        body: { cron: o.cron, timezone: o.tz ?? localZone(), command: commandLine(args), cwd: o.cwd, secrets: o.secret },
      });
      if (g().json) return printJson(r.schedule);
      process.stdout.write(`${r.schedule.id}\n`);
      process.stderr.write(dim(`Next run ${when(r.schedule.next_run_at)}; ${nameOrId} wakes for it. See runs with: fibre schedule list ${nameOrId}`) + "\n");
    });

  schedule
    .command("list")
    .alias("ls")
    .description("A sandbox's schedules, their next run and how the last one went")
    .argument("<sandbox>", SANDBOX_ARG)
    .option("--output", "also print the end of each last run's output")
    .action(async (nameOrId: string, o) => {
      const fibre = client(g());
      const { schedules } = await fibre.json<{ schedules: any[] }>("GET", `/v1/sandboxes/${await sandboxId(fibre, nameOrId)}/schedules`);
      if (g().json) return printJson(schedules);
      if (!schedules.length) return void process.stdout.write(`No schedules. Add one: fibre schedule add ${nameOrId} --cron '0 7 * * *' -- <command>\n`);
      printTable(
        ["ID", "WHEN", "ZONE", "COMMAND", "NEXT", "LAST RUN"],
        schedules.map((s) => [
          s.id,
          s.cron,
          s.timezone,
          (s.command.length === 3 && s.command[0] === "sh" && s.command[1] === "-c" ? s.command[2] : s.command.join(" ")).slice(0, 40),
          relative(s.next_run_at),
          s.last_run ? `${s.last_run.status}${s.last_run.exit_code !== null ? ` (${s.last_run.exit_code})` : ""} ${relative(s.last_run.at)}` : "-",
        ]),
      );
      if (o.output) {
        for (const s of schedules.filter((x) => x.last_run)) {
          process.stdout.write(`\n${s.id}, ${s.last_run.status}${s.last_run.error ? `: ${s.last_run.error}` : ""}\n${s.last_run.output}`);
        }
      }
    });

  schedule
    .command("run")
    .description("Run a schedule now (it keeps its times)")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<id>", "the schedule's ID (from fibre schedule list)")
    .action(async (nameOrId: string, sid: string) => {
      const fibre = client(g());
      const r = await fibre.json<any>("POST", `/v1/sandboxes/${await sandboxId(fibre, nameOrId)}/schedules/${encodeURIComponent(sid)}/run`);
      g().json ? printJson(r.schedule) : process.stdout.write(`running ${sid} within a few seconds; see it with: fibre schedule list ${nameOrId} --output\n`);
    });

  schedule
    .command("remove")
    .alias("rm")
    .description("Remove a schedule")
    .argument("<sandbox>", SANDBOX_ARG)
    .argument("<id>", "the schedule's ID (from fibre schedule list)")
    .action(async (nameOrId: string, sid: string) => {
      if (!sid) throw new CliError("Give the schedule's ID: fibre schedule list shows it", EXIT.usage);
      const fibre = client(g());
      await fibre.json("DELETE", `/v1/sandboxes/${await sandboxId(fibre, nameOrId)}/schedules/${encodeURIComponent(sid)}`);
      g().json ? printJson({ deleted: true, id: sid }) : process.stdout.write(`removed ${sid}\n`);
    });
}
