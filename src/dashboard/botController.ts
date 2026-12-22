import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "../core/log.js";

/**
 * Manages the trade:watch loop and one-off bot commands for the dashboard.
 *
 * Safety rules enforced here:
 *  - Single instance: start() refuses if ANY trade:watch process exists on the
 *    machine (managed by us or started manually in a terminal).
 *  - "Run one dry-run cycle" ALWAYS forces DRY_RUN=true in the child env —
 *    real env beats .env in the bot's loader, so this button can never submit.
 *  - Children inherit a clean env and load .env themselves, exactly as if run
 *    from the terminal; the dashboard adds nothing except the forced dry-run.
 */

const PROJECT_ROOT = path.resolve();
const PID_FILE = path.resolve("data", "trade-watch.pid");
const LOG_FILE = path.resolve("data", "trade-watch.log");
const TSX_BIN = path.resolve("node_modules", ".bin", "tsx");

let managedChild: ChildProcess | null = null;
let managedStartedAt: number | null = null;
let oneShotBusy = false;

export interface LoopStatus {
  running: boolean;
  pid: number | null;
  managedByDashboard: boolean;
  uptimeMs: number | null;
}

/**
 * Every live watch-loop pid on this machine (dashboard-managed or not),
 * covering BOTH the single-symbol trade:watch and the multi-symbol
 * market:watch loops — only one loop of any kind may run at a time.
 */
export function findWatchPids(): number[] {
  try {
    const out = execFileSync("pgrep", ["-f", "src/index.ts (trade:watch|market:watch)"], { encoding: "utf8" });
    return out
      .split("\n")
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

function externalUptimeMs(pid: number): number | null {
  try {
    const etime = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }).trim();
    // etime formats: MM:SS | HH:MM:SS | DD-HH:MM:SS
    const [dayPart, clock] = etime.includes("-") ? etime.split("-") : ["0", etime];
    const parts = clock.split(":").map(Number);
    while (parts.length < 3) parts.unshift(0);
    const [h, m, s] = parts;
    return ((Number(dayPart) * 24 + h) * 3600 + m * 60 + s) * 1000;
  } catch {
    return null;
  }
}

export function loopStatus(): LoopStatus {
  if (managedChild && managedChild.exitCode === null && managedChild.pid) {
    return {
      running: true,
      pid: managedChild.pid,
      managedByDashboard: true,
      uptimeMs: managedStartedAt ? Date.now() - managedStartedAt : null,
    };
  }
  const pids = findWatchPids();
  if (pids.length > 0) {
    return { running: true, pid: pids[0], managedByDashboard: false, uptimeMs: externalUptimeMs(pids[0]) };
  }
  return { running: false, pid: null, managedByDashboard: false, uptimeMs: null };
}

export type LoopKind = "trade:watch" | "market:watch";

/** Start a watch loop (single-symbol trade:watch or multi-symbol market:watch). */
export function startWatchLoop(kind: LoopKind = "trade:watch"): { ok: boolean; message: string } {
  const existing = loopStatus();
  if (existing.running) {
    return {
      ok: false,
      message: `Refused: a watch loop is already running (pid ${existing.pid}${existing.managedByDashboard ? ", started by this dashboard" : ", started outside the dashboard"}). Only one loop may run at a time.`,
    };
  }
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  const logFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(TSX_BIN, ["src/index.ts", kind], {
    cwd: PROJECT_ROOT,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  managedChild = child;
  managedStartedAt = Date.now();
  fs.writeFileSync(PID_FILE, String(child.pid));
  child.on("exit", (code) => {
    log(`${kind} child (pid ${child.pid}) exited with code ${code}`);
    if (managedChild === child) {
      managedChild = null;
      managedStartedAt = null;
    }
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, "utf8").trim() === String(child.pid)) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {
      /* pid file cleanup is best-effort */
    }
  });
  return { ok: true, message: `${kind} loop started (pid ${child.pid}), logging to data/trade-watch.log.` };
}

export function stopWatchLoop(): { ok: boolean; message: string } {
  const status = loopStatus();
  if (!status.running || status.pid === null) {
    return { ok: false, message: "No watch loop is running." };
  }
  try {
    process.kill(status.pid, "SIGTERM");
  } catch (err) {
    return { ok: false, message: `Failed to signal pid ${status.pid}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, message: `SIGTERM sent to watch loop (pid ${status.pid}). It stops after the current tick.` };
}

/** Env for a one-off dry-run cycle: DRY_RUN=true is FORCED (real env wins over .env). */
export function buildForcedDryRunEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, DRY_RUN: "true" };
}

function runCommandCapture(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX_BIN, args, { cwd: PROJECT_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const cap = (chunk: Buffer) => {
      if (output.length < 100_000) output += chunk.toString();
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** One full pipeline cycle with DRY_RUN forced true. Never submits an order. */
export async function runOneDryCycle(): Promise<{ ok: boolean; message: string; output: string }> {
  if (oneShotBusy) return { ok: false, message: "Another one-off command is still running.", output: "" };
  oneShotBusy = true;
  try {
    const { code, output } = await runCommandCapture(
      ["src/index.ts", "trade:once"],
      buildForcedDryRunEnv(),
      120_000
    );
    fs.appendFileSync(LOG_FILE, output);
    return {
      ok: code === 0,
      message: code === 0 ? "Dry-run cycle completed — no order was sent." : `Dry-run cycle exited with code ${code}.`,
      output,
    };
  } finally {
    oneShotBusy = false;
  }
}

/** One read-only scan of the whole watchlist, DRY_RUN forced. Never orders. */
export async function runScanOnce(): Promise<{ ok: boolean; message: string; output: string }> {
  if (oneShotBusy) return { ok: false, message: "Another one-off command is still running.", output: "" };
  oneShotBusy = true;
  try {
    const { code, output } = await runCommandCapture(
      ["src/index.ts", "market:scan"],
      buildForcedDryRunEnv(),
      120_000
    );
    fs.appendFileSync(LOG_FILE, output);
    return {
      ok: code === 0,
      message: code === 0 ? "Watchlist scan completed — no order was attempted." : `Scan exited with code ${code}.`,
      output,
    };
  } finally {
    oneShotBusy = false;
  }
}

/** Text evidence report via the existing app (read-only). */
export async function runEvidenceReport(): Promise<{ ok: boolean; output: string }> {
  if (oneShotBusy) return { ok: false, output: "Another one-off command is still running." };
  oneShotBusy = true;
  try {
    const { code, output } = await runCommandCapture(["src/index.ts", "evidence"], { ...process.env }, 60_000);
    return { ok: code === 0, output };
  } finally {
    oneShotBusy = false;
  }
}
