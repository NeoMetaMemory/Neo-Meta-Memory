# Local issuer CLI

Build from the workspace root with `pnpm.cmd install` and `pnpm.cmd exec tsc -b`. Run the commands below as `pnpm.cmd nmm ...` in this checkout (the `@nmm/cli` package also declares the `nmm` executable).

Set NMM_DATA_DIR or pass --data-dir <directory> after the command. Default: the current user's home directory plus .nmm. Init requires a new or empty directory, protects it even when it was pre-created, then creates the owner key and authenticated state files exclusively. On Windows both data and owner directories grant full control to the current user only; on POSIX directories and files use modes 0700 and 0600. Init prints only the public key. Keep owner/ private, including issuer.json, state.key and the generation anchors. Normal commands refuse missing or corrupted state instead of recreating it.

| Command | Arguments and output |
| --- | --- |
| issuer init | Creates a local Ed25519 keypair; prints its public key. |
| issuer register | `--company <UUID[,UUID]>`; registers the local issuer and prints its ID. External issuers use `--public-key <hex>` and optional `--id <UUID>`. |
| issuer revoke | `--id <issuer UUID>`. |
| assignment issue | `--company <UUID> --team <UUID> --project <UUID> --role <role> --ops read,capture --budget 1000 --ttl 1h`; prints bearer token. Optional `--subject` defaults to local-owner. |
| assignment narrow | Token on stdin or `--token <token>`; optional `--project <UUID> --ops read --budget 100 --ttl 10m` or `--expires-at <ISO timestamp>`; prints narrower token. |
| assignment verify | Token on stdin or `--token <token>`; `--op read --company <UUID> --team <UUID> --project <UUID>`; prints effective assignment JSON. Omit team/project as appropriate for team/company scopes. |
| assignment revoke | `--id <assignment UUID or Biscuit revocation ID>`; prints Revoked. |

TTL accepts positive integers in seconds or suffix s, m, h or d. The default maximum is 30 days (NMM_MAX_TTL_SECONDS=2592000); the default maximum token budget is 1,000,000 (NMM_MAX_BUDGET=1000000). Both limits are configurable through environment variables. Use -h or --help for usage. The CLI issues the local owner's assignments only. The public auth API can issue assignments with explicitly granted readScopes.

Treat bearer tokens as secrets. Prefer stdin for narrow and verify to avoid command history and process argument exposure. Errors return exit 1 without the token, key or internal denial reason. The CLI is a local OS-owner administration tool, not an agent-facing command surface.

The smoke test uses disposable local state and checks the exact command exit status, effective grant, revocation and private-key ACL without logging bearer tokens or private keys.

## Run the M1 fixture

From the built workspace root, run this PowerShell command with a new disposable directory each time:

```powershell
pnpm.cmd nmm fixture run --data-dir (Join-Path $env:TEMP ('nmm-m1-' + [guid]::NewGuid()))
```

For JSON output use `node apps/cli/nmm.cjs fixture run --data-dir (Join-Path $env:TEMP ('nmm-m1-' + [guid]::NewGuid())) --json`. The fixture uses the local issuer, encrypted storage and MemoryService without a network connection. It refuses nonempty directories and exits nonzero if an assertion fails. Remove the disposable data directory when finished.

Sample trace (recall blocks and generated IDs abbreviated):

```text
capture and approval
  Source <id> revision 1: 12 (confirmed)
  Condition qualified_inquiries >= 10: met
  Decision: approved; review: none
correction to 11
  Source <id> revision 2: 11 (confirmed)
  Condition qualified_inquiries >= 10: met
  Decision: approved; review: none
correction to 9 and two replays
  Source <id> revision 3: 9 (confirmed)
  Condition qualified_inquiries >= 10: unmet
  Decision: approved; review: campaign-owner / open
  Company B: ID/keyword 1 permitted local cards (same as missing); evidence NOT_FOUND; handoff NOT_FOUND
Historical revision 1: 12; interpretation: proposed; correction replays: 2
```
