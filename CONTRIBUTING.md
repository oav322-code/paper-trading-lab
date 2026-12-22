# Contributing to Paper Trading Lab

## First run

Fork the project, clone your fork and use Node.js 24 with npm. Start with a clean checkout and leave broker credentials unset.

```sh
npm ci
npm run build
npm test
npm run evidence
```

The build checks types. The test suite uses synthetic data and mock brokers. The evidence command should report an empty ledger.

## Trace a risk decision

Run `node --import tsx --test tests/portfolioRisk.test.ts` and find the duplicate-position case. Compare its proposed order with the matching check in [portfolioRisk.ts](src/risk/portfolioRisk.ts). Try adding a boundary case that changes just one input. Assert the decision and reason, then run the complete suite.

## Send a patch

1. Open an issue with the expected behavior, observed behavior and a minimal synthetic example. Use [private reporting](SECURITY.md) if the issue involves credentials or order safety.
2. Create a topic branch. Keep a regression test beside related tests in `tests/`. Use fixed timestamps and deterministic inputs.
3. Preserve dry-run defaults, paper endpoint restrictions and loopback binding. Keep provider credentials out of browser responses and logs.
4. Run the checks above. For dashboard changes, check both desktop and narrow layouts with `npm run dashboard`.
5. Open a pull request describing the change, how to reproduce it and which commands passed. Mention changes to data formats or configuration. Use only synthetic examples in screenshots.

Contributions are licensed under the [MIT license](LICENSE). Preserve third-party attribution.
