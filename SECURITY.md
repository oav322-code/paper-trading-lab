# Security policy

Report issues affecting the latest release or the main branch through [GitHub private vulnerability reporting](https://github.com/oav322-code/paper-trading-lab/security/advisories/new). If the private form is unavailable, open a public issue requesting a private contact channel without disclosing the problem.

Include the affected version, operating system, Node version, expected behavior, observed behavior and a minimal reproduction using synthetic records. Identify whether the issue affects local data, credentials or order submission. Remove tokens, account identifiers and personal paths.

## Local operation

- Keep the dashboard on 127.0.0.1. It has no user authentication. Do not expose it through a public proxy or tunnel.
- Leave dry-run mode enabled during development. Use only paper credentials and never commit the local environment file, logs, cached data or ledger.
- If a credential is exposed, stop running loops and revoke the credential with its provider. Replace it before reconnecting. Removing a file alone cannot revoke a leaked credential.
- Test changes to order controls with mock adapters. Avoid real account data when reporting a problem.
