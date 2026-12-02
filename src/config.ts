import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What `fibre login` saves: the API key, and the API's address when it is not the default one. */
export interface Credentials {
  apiKey: string;
  apiUrl?: string;
}

/** Where the CLI keeps its files: `FIBRE_CONFIG_DIR`, else the system's usual place for user settings. */
export function configDir(): string {
  if (process.env.FIBRE_CONFIG_DIR) return process.env.FIBRE_CONFIG_DIR;
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "fibre");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "fibre");
}

const credentialsFile = () => join(configDir(), "credentials.json");

export function readCredentials(): Credentials | undefined {
  try {
    const c = JSON.parse(readFileSync(credentialsFile(), "utf8"));
    return typeof c?.apiKey === "string" ? c : undefined;
  } catch {
    return undefined;
  }
}

/** Saved readable by the current user only. */
export function writeCredentials(c: Credentials): string {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(credentialsFile(), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(credentialsFile(), 0o600);
  } catch {
    // not every file system has permissions (Windows): the user's profile folder protects it there
  }
  return credentialsFile();
}

export function removeCredentials(): boolean {
  if (!existsSync(credentialsFile())) return false;
  rmSync(credentialsFile());
  return true;
}
