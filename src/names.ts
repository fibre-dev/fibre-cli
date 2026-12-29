import { Sandbox, type Fibre } from "@fibre-dev/sdk";
import { CliError, EXIT } from "./context.js";

/** A sandbox's name is its `name` label: `fibre create --name my-app`, then `fibre shell my-app`. */
export const NAME_LABEL = "name";
export const NAME = "[a-z0-9][a-z0-9-]{0,38}[a-z0-9]";
const ID = /^sbx-[0-9a-f]+$/;

/** How every command describes its sandbox argument. */
export const SANDBOX_ARG = "the sandbox's name or ID";

export function checkName(name: string): string {
  if (!new RegExp(`^${NAME}$`).test(name) || name.startsWith("sbx-"))
    throw new CliError(`"${name}" cannot be a sandbox's name: use 2 to 40 lowercase letters, digits and -, not starting with sbx-.`, EXIT.usage, "invalid_name");
  return name;
}

async function named(fibre: Fibre, name: string): Promise<string[]> {
  const ids: string[] = [];
  for await (const s of Sandbox.list({ labels: { [NAME_LABEL]: name } }, fibre)) {
    ids.push(s.id);
    if (ids.length === 5) break;
  }
  return ids;
}

/** A name or an ID, as the user typed it → the ID. An ID costs no extra request. */
export async function sandboxId(fibre: Fibre, nameOrId: string): Promise<string> {
  if (ID.test(nameOrId)) return nameOrId;
  const none = () => new CliError(`No sandbox named "${nameOrId}". \`fibre list\` shows yours.`, EXIT.api, "sandbox_not_found");
  if (!new RegExp(`^${NAME}$`).test(nameOrId)) throw none();
  const ids = await named(fibre, nameOrId);
  if (!ids.length) throw none();
  if (ids.length > 1) throw new CliError(`More than one sandbox is named "${nameOrId}": use an ID (${ids.join(", ")}).`, EXIT.usage, "ambiguous_name");
  return ids[0];
}

/** Refuse a name another sandbox has, so that a name always means one sandbox. */
export async function freeName(fibre: Fibre, name: string, mine?: string): Promise<string> {
  const taken = (await named(fibre, checkName(name))).find((id) => id !== mine);
  if (taken) throw new CliError(`You already have a sandbox named "${name}" (${taken}). Open it with \`fibre shell ${name}\`, or choose another name.`, EXIT.usage, "name_taken");
  return name;
}
