import { Command } from "commander";
import { client, type GlobalOptions } from "../context.js";
import { printFields, printJson } from "../output.js";

const usd = (n: unknown) => (typeof n === "number" ? `$${n.toFixed(2)}` : "");

export function register(program: Command, g: () => GlobalOptions): void {
  program
    .command("usage")
    .description("Show what you have spent, and how close you are to your plan's limits")
    .action(async () => {
      const fibre = client(g());
      const [spend, account] = await Promise.all([
        fibre.json<any>("GET", "/v1/billing/usage/summary"),
        fibre.json<any>("GET", "/v1/billing/account"),
      ]);
      if (g().json) return printJson({ spend, account });
      printFields([
        ["today", usd(spend.today)],
        ["this month", usd(spend.this_month)],
        ["projected", `${usd(spend.projected_month)} this month`],
        ["plan", account.plan],
        ["available", usd(account.available_usd)],
        ["sandboxes", account.usage_today ? `${account.usage_today.sandboxes} of ${account.limits?.sandboxes ?? "?"} kept, ${account.usage_today.awake} awake now` : undefined],
        ["starts today", account.usage_today ? `${account.usage_today.wakes_today} of ${account.limits?.wakes_per_day}` : undefined],
        ["storage", account.storage ? `${account.storage.gb} GB of ${account.storage.included_gb} GB included` : undefined],
      ]);
    });
}
