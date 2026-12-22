import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../core/log.js";
import { isDryRun, refreshEnvFromFile } from "./envView.js";
import { buildStatus, buildBroker, buildMarket, buildRisk, buildLedger, buildEvidence, buildScanner, buildPortfolio, buildStrategyLab, buildMemory } from "./api.js";
import { startWatchLoop, stopWatchLoop, runOneDryCycle, runScanOnce, runEvidenceReport } from "./botController.js";
import { streamLog } from "./logTail.js";

/**
 * Local dashboard server. Safety posture:
 *  - Binds to 127.0.0.1 ONLY — never reachable from the network.
 *  - Read-only everywhere except /api/control/*; controls are POST-only and
 *    starting a non-dry-run loop demands the typed confirmation "PAPER".
 *  - No endpoint can serialize credentials: payloads are built field-by-field
 *    (see api.ts) and static serving is jailed to public/ + one vendor file.
 *  - There is no live-trading control and none can be added from the browser.
 */

refreshEnvFromFile();

const HOST = "127.0.0.1";
const PORT = Number(process.env.DASHBOARD_PORT ?? 8787);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const CHART_LIB = path.resolve("node_modules", "lightweight-charts", "dist", "lightweight-charts.standalone.production.js");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { error: message });
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("request body too large");
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("request body is not valid JSON");
  }
}

function serveStatic(res: ServerResponse, urlPath: string): void {
  if (urlPath === "/vendor/lightweight-charts.js") {
    if (!fs.existsSync(CHART_LIB)) {
      res.writeHead(404).end("chart library not installed — run npm install");
      return;
    }
    res.writeHead(200, { "content-type": MIME[".js"] });
    res.end(fs.readFileSync(CHART_LIB));
    return;
  }
  const rel = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  // Jail static serving to public/ — no traversal out of it.
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, "index.html")) {
    res.writeHead(403).end("forbidden");
    return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  res.end(fs.readFileSync(file));
}

async function handleControl(req: IncomingMessage, res: ServerResponse, action: string): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "controls are POST-only" });
    return;
  }
  const body = await readBody(req);
  switch (action) {
    case "start":
    case "scan-start": {
      refreshEnvFromFile();
      if (!isDryRun() && body.confirmText !== "PAPER") {
        sendJson(res, 428, {
          error:
            'DRY_RUN is false: this loop MAY SUBMIT PAPER ORDERS. Type "PAPER" in the confirmation box to start it, or set DRY_RUN=true in .env first.',
          requiresConfirmation: true,
        });
        return;
      }
      sendJson(res, 200, startWatchLoop(action === "scan-start" ? "market:watch" : "trade:watch"));
      return;
    }
    case "stop":
      sendJson(res, 200, stopWatchLoop());
      return;
    case "once-dry":
      sendJson(res, 200, await runOneDryCycle());
      return;
    case "scan-once":
      sendJson(res, 200, await runScanOnce());
      return;
    case "evidence":
      sendJson(res, 200, await runEvidenceReport());
      return;
    default:
      sendJson(res, 404, { error: `unknown control "${action}"` });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const host = `${HOST}:${PORT}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
      return sendJson(res, 403, { error: "Local dashboard requests only" });
    }
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname === "/api/status") return sendJson(res, 200, buildStatus());
    if (url.pathname === "/api/broker") return sendJson(res, 200, await buildBroker());
    if (url.pathname === "/api/market") return sendJson(res, 200, await buildMarket(url.searchParams.get("symbol") ?? undefined));
    if (url.pathname === "/api/scanner") return sendJson(res, 200, await buildScanner());
    if (url.pathname === "/api/portfolio") return sendJson(res, 200, await buildPortfolio());
    if (url.pathname === "/api/risk") return sendJson(res, 200, await buildRisk());
    if (url.pathname === "/api/ledger")
      return sendJson(res, 200, buildLedger({
        action: url.searchParams.get("action") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        result: url.searchParams.get("result") ?? undefined,
        from: url.searchParams.get("from") ?? undefined,
        to: url.searchParams.get("to") ?? undefined,
      }));
    if (url.pathname === "/api/evidence") return sendJson(res, 200, buildEvidence());
    if (url.pathname === "/api/strategy-lab") return sendJson(res, 200, buildStrategyLab());
    if (url.pathname === "/api/memory") return sendJson(res, 200, buildMemory());
    if (url.pathname === "/api/logs/stream") return streamLog(res);
    if (url.pathname.startsWith("/api/control/")) return await handleControl(req, res, url.pathname.slice("/api/control/".length));
    if (url.pathname.startsWith("/api/")) return sendJson(res, 404, { error: "unknown endpoint" });
    serveStatic(res, url.pathname);
  } catch (err) {
    sendError(res, err);
  }
});

server.listen(PORT, HOST, () => {
  log(`Dashboard running at http://${HOST}:${PORT} (localhost only — not reachable from the network)`);
  log(`Mode right now: ${isDryRun() ? "DRY RUN (no orders can be submitted)" : "PAPER TRADING (paper orders possible when a loop runs)"}`);
});
