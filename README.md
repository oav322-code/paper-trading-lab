# Paper Trading Lab

[![CI](https://github.com/oav322-code/paper-trading-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/oav322-code/paper-trading-lab/actions/workflows/ci.yml) · [MIT license](LICENSE) · [Releases](https://github.com/oav322-code/paper-trading-lab/releases)

Explore how a market signal becomes a simulated order. This TypeScript project combines historical replay, risk checks, a local dashboard and ledger analysis. Start with an empty ledger and run the tests without a brokerage account.

## Quick start

Use Node.js 24 and npm. Run these commands from the repository root.

```sh
npm ci
npm run build
npm test
npm run evidence
```

The build checks types without emitting JavaScript. A new checkout should report an empty ledger. The tests use fixtures and mock brokers.

To open the dashboard, run `npm run dashboard` and visit [127.0.0.1:8787](http://127.0.0.1:8787). Use this exact host. Stop any running watch loop in the dashboard before closing the server with Ctrl+C.

## Inside the dashboard

The interface uses the label **Paper Trading Bot**. Both screenshots show a dry run without credentials. The broker error indicates that the account is disconnected.

![Strategy Lab showing strategy parameters and execution restrictions](docs/images/strategy-lab.png)

Strategy Lab lists the signal rules and their parameters. Research strategies cannot be enabled for execution from this page.

![Local assistant with example questions and no connected market feed](docs/images/assistant.png)

The assistant explains local signals using built-in rules. It does not call an AI provider.

## Choose an experiment

| Command | Purpose | Inputs |
| --- | --- | --- |
| `npm run scan` | Evaluate a moving-average signal and log a simulation | Public Binance data |
| `npm run backtest` | Compare strategies on historical candles | Network access and local cache |
| `npm run evidence` | Summarize recorded fills and closed trades | Local trade ledger |
| `npm run memory:report` | Inspect learned rules and exclusions | Local replay and paper records |
| `npm run broker:check` | Check connectivity to Alpaca paper trading | Paper credentials |

External data may be unavailable in some regions. Broker panels can show errors until credentials are configured. Historical datasets and generated results are excluded from this distribution.

## Configuration and safety

Copy [.env.example](.env.example) to `.env` only if you need custom settings. Shell variables take precedence. Use paper credentials only. Keep **DRY_RUN=true** while exploring. Setting it to false can submit orders to the paper account through trading commands and dashboard controls. Dry runs can still fetch data and write files.

The dashboard has no user authentication. Keep it on loopback and avoid forwarding its port. Treat `data/`, logs and generated reports as private. Back up local history before running reset commands. Configure optional exclusions in `data/memory-exclusions.json` using the synthetic example in [the memory tests](tests/memory.test.ts).

Backtests depend on assumptions about data quality, costs and fills. Simulated performance cannot establish future returns. This project is for research and education.

## Code map

- [Market data](src/marketdata) normalizes and validates candles.
- [Strategies](src/strategies) produce signals. [Risk](src/risk) and [execution](src/execution) check proposed orders before broker submission.
- [Ledger](src/ledger) records outcomes for [research](src/research).
- [Dashboard](src/dashboard) serves the local UI. [CLI](src/index.ts) dispatches commands.

## Contributing

Follow the [contributor guide](CONTRIBUTING.md) to trace a duplicate-position rejection and run the test suite. See [security reporting](SECURITY.md) for sensitive issues.

## License

[MIT](LICENSE). Charts use [Lightweight Charts™](https://www.tradingview.com/) © 2026 TradingView, Inc., under Apache 2.0.
