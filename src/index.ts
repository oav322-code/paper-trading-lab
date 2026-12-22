import { loadDotEnv } from "./config/env.js";
import { loadConfig } from "./config/config.js";
import { brokerCheck } from "./apps/brokerCheck.js";
import { tradeOnce, tradeWatch } from "./apps/paperTrade.js";
import { evidenceReport } from "./apps/evidence.js";
import { scan } from "./apps/scan.js";
import { replayRaw, replayMemory } from "./apps/replay.js";
import { resetMemory } from "./ledger/memory.js";
import { runTournament } from "./apps/backtest.js";
import { watch, signalOnce } from "./apps/watch.js";
import { marketScan, marketWatch } from "./apps/marketScan.js";
import { runLab } from "./apps/lab.js";
import { memoryReport, replayCompare } from "./apps/memoryApp.js";
import { runOrbBacktest, orbSignal } from "./apps/orbBacktest.js";
import { runOrbProBacktest } from "./apps/orbProBacktest.js";
import { runOrbSweep } from "./apps/orbSweep.js";
import { runOrbEquity } from "./apps/orbEquity.js";
import { log } from "./core/log.js";

const command = process.argv[2];

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = loadConfig();
  switch (command) {
    case "broker:check":
      await brokerCheck();
      break;
    case "trade:once":
      await tradeOnce(cfg);
      break;
    case "trade:watch":
      await tradeWatch(cfg);
      break;
    case "evidence":
      evidenceReport();
      break;
    case "scan":
      await scan(cfg);
      break;
    case "replay:raw":
      await replayRaw(cfg, true);
      break;
    case "replay:memory":
      await replayMemory(cfg);
      break;
    case "memory:reset":
      resetMemory(process.argv[3]);
      break;
    case "backtest":
      await runTournament({
        symbols: (process.env.SYMBOLS ?? "BTCUSDT,ETHUSDT").split(","),
        intervals: (process.env.INTERVALS ?? "15m,1h").split(","),
        years: Number(process.env.YEARS ?? 5),
        costPerSidePct: Number(process.env.COST_PER_SIDE_PCT ?? 0.12),
      });
      break;
    case "watch":
      await watch(cfg);
      break;
    case "signal":
      await signalOnce(cfg);
      break;
    case "market:scan":
      await marketScan(cfg);
      break;
    case "market:watch":
      await marketWatch(cfg);
      break;
    case "lab:research":
      await runLab();
      break;
    case "memory:report":
      memoryReport();
      break;
    case "replay:compare":
      await replayCompare(cfg);
      break;
    case "orb:backtest":
      await runOrbBacktest();
      break;
    case "orb:signal":
      await orbSignal();
      break;
    case "orbpro:backtest":
      await runOrbProBacktest();
      break;
    case "orbpro:sweep":
      await runOrbSweep();
      break;
    case "orbpro:equity":
      await runOrbEquity();
      break;
    default:
      console.log(
        "Usage: tsx src/index.ts <scan | replay:raw | replay:memory | replay:compare | memory:reset | memory:report | backtest | watch | signal | market:scan | market:watch | lab:research | broker:check | trade:once | trade:watch | evidence | orb:backtest | orb:signal>"
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  log(`BLOCKED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
