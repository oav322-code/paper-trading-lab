import fs from "node:fs";
import path from "node:path";

/**
 * Live view of the bot's effective configuration for the dashboard server.
 *
 * The bot's own processes call loadDotEnv() once at startup; the dashboard is
 * long-lived and must reflect .env edits made while it runs. Semantics match
 * config/env.ts exactly — a REAL environment variable always wins, the file
 * only fills gaps — but keys we filled from the file are re-read on every
 * refresh so a changed file shows up without restarting the server.
 *
 * Secret values (ALPACA_*) pass through process.env for the broker adapter
 * only; nothing in this module returns or logs them.
 */

const fileLoadedKeys = new Set<string>();

export function parseEnvFile(file = ".env"): Record<string, string> {
  const envPath = path.resolve(file);
  const out: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s#/);
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/** Re-sync process.env with the .env file (real env still wins, always). */
export function refreshEnvFromFile(file = ".env"): void {
  for (const key of fileLoadedKeys) delete process.env[key];
  fileLoadedKeys.clear();
  const fileEnv = parseEnvFile(file);
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      fileLoadedKeys.add(key);
    }
  }
}

/** DRY_RUN gate exactly as the executor computes it (default: true). */
export function isDryRun(): boolean {
  return (process.env.DRY_RUN ?? "true").toLowerCase() !== "false";
}
