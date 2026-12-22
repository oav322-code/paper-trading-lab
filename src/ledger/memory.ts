import fs from "node:fs";
import path from "node:path";
import type { LedgerRow } from "../core/types.js";
import { log } from "../core/log.js";

const DATA_DIR = path.resolve("data");
export const LEDGER_PATH = path.join(DATA_DIR, "ledger.csv");
export const LEARNINGS_PATH = path.join(DATA_DIR, "learnings.md");
export const LEDGER_HEADER = "timestamp,symbol,action,price,quantity,reason,mode,outcome,pnl";
const LEARNINGS_HEADER =
  "# Learnings\n\nPlain-English lessons distilled from REAL paper-trade and replay outcomes only.\nNo seeded or invented losses. Empty until real results exist.\n";

function ensureFiles(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(LEDGER_PATH)) fs.writeFileSync(LEDGER_PATH, LEDGER_HEADER + "\n");
  if (!fs.existsSync(LEARNINGS_PATH)) fs.writeFileSync(LEARNINGS_PATH, LEARNINGS_HEADER);
}

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function appendLedgerRow(row: LedgerRow): void {
  ensureFiles();
  const line = [
    row.timestamp,
    row.symbol,
    row.action,
    row.price,
    row.quantity,
    csvEscape(row.reason),
    row.mode,
    row.outcome,
    row.pnl.toFixed(4),
  ].join(",");
  fs.appendFileSync(LEDGER_PATH, line + "\n");
}

export function readLedger(): LedgerRow[] {
  ensureFiles();
  const lines = fs.readFileSync(LEDGER_PATH, "utf8").trim().split("\n").slice(1);
  const rows: LedgerRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 9) continue;
    rows.push({
      timestamp: fields[0],
      symbol: fields[1],
      action: fields[2] as LedgerRow["action"],
      price: Number(fields[3]),
      quantity: Number(fields[4]),
      reason: fields[5],
      mode: fields[6],
      outcome: fields[7] as LedgerRow["outcome"],
      pnl: Number(fields[8]),
    });
  }
  return rows;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

export function readLearnings(): string {
  ensureFiles();
  return fs.readFileSync(LEARNINGS_PATH, "utf8");
}

export function appendLearning(lesson: string): void {
  ensureFiles();
  const existing = fs.readFileSync(LEARNINGS_PATH, "utf8");
  if (existing.includes(lesson)) return; // don't repeat the same lesson
  fs.appendFileSync(LEARNINGS_PATH, `\n- ${new Date().toISOString()} — ${lesson}\n`);
}

export const CANONICAL_LEDGER_PATH = path.join(DATA_DIR, "trade-ledger.jsonl");

/**
 * Reset the DERIVED memory only (replay ledger.csv + learnings.md). It REQUIRES
 * explicit confirmation, ARCHIVES the current files first (historical evidence
 * stays intact), and NEVER deletes or touches the canonical trade ledger.
 */
export function resetMemory(confirm?: string): { ok: boolean; message: string } {
  if (confirm !== "CONFIRM") {
    const msg = 'Refused: memory:reset needs explicit confirmation. Run `npm run memory:reset CONFIRM`. It clears ONLY the derived replay ledger + learnings (archived first) and never touches the canonical trade-ledger.jsonl.';
    log(msg);
    return { ok: false, message: msg };
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Archive current derived memory before clearing — historical evidence is preserved.
  const archiveDir = path.join(DATA_DIR, "research", `memory-archive-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(archiveDir, { recursive: true });
  for (const p of [LEDGER_PATH, LEARNINGS_PATH]) {
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(archiveDir, path.basename(p)));
  }
  fs.writeFileSync(LEDGER_PATH, LEDGER_HEADER + "\n");
  fs.writeFileSync(LEARNINGS_PATH, LEARNINGS_HEADER);
  const canonicalIntact = fs.existsSync(CANONICAL_LEDGER_PATH);
  const msg = `Memory reset: derived replay ledger + learnings cleared (archived to ${archiveDir}). Canonical trade-ledger.jsonl left ${canonicalIntact ? "intact" : "(not present)"}.`;
  log(msg);
  return { ok: true, message: msg };
}
