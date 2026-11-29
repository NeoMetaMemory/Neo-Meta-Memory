# Encrypted libSQL storage

## Trust boundary

The system capture capability protects against forged caller input and public API misuse within one composed host. A process holding the company key and filesystem access can already write arbitrary records. Hostile in-process code isolation is M4 work under [ADR 0002](../../docs/adr/0002-in-process-provider-trust.md).

## Claim queries

By default, queryClaims returns claims belonging to each source's current revision (as of recordedAt when supplied). Set history: true to include every non-redacted claim revision matching the filters. Historical citations use this option to retain access to exact evidence.
