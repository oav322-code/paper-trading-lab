import fs from "node:fs";
import path from "node:path";

/**
 * Minimal .env loader (no dependency): KEY=VALUE lines, # comments, optional
 * surrounding quotes. Real environment variables always win — the file only
 * fills gaps. Values are never logged.
 */
export function loadDotEnv(file = ".env"): void {
  const envPath = path.resolve(file);
  if (!fs.existsSync(envPath)) return;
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
      // Unquoted values may carry an inline comment: KEY=0.01  # explanation
      const hash = value.search(/\s#/);
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
