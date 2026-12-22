import { execFile } from "node:child_process";
import { log } from "./log.js";

/**
 * Desktop notification (macOS Notification Center via osascript), plus a terminal
 * bell and log line so it works over SSH too. Informational only — this bot never
 * places trades; the human decides.
 */
export function notify(title: string, message: string): void {
  log(`ALERT: ${title} — ${message}`);
  process.stdout.write(""); // terminal bell
  if (process.platform === "darwin") {
    const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`;
    execFile("osascript", ["-e", script], (err) => {
      if (err) log(`(Desktop notification failed: ${err.message} — terminal alert above still stands)`);
    });
  }
}
