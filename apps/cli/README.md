# Local issuer CLI

Build from the workspace root with `pnpm.cmd install` and `pnpm.cmd exec tsc -b`. Run the commands below as `pnpm.cmd nmm ...` in this checkout (the `@nmm/cli` package also declares the `nmm` executable).

Set `NMM_DATA_DIR` or pass `--data-dir <directory>` after the command. Default: the current user's home directory plus .nmm. Use an owner-controlled directory. The issuer key is in owner/issuer.json. On Windows init disables inheritance on the new key directory and grants full control to the current user only. On POSIX the key directory and file use modes 0700 and 0600. Init refuses to overwrite an existing key directory and prints only the public key. Keep the key file private.

| Command | Arguments and output |
| --- | --- |
| issuer init | Creates a local Ed25519 keypair; prints its public key. |
| issuer register | `--company <UUID[,UUID]>`; registers the local issuer and prints its ID. External issuers use `--public-key <hex>` and optional `--id <UUID>`. |
| issuer revoke | `--id <issuer UUID>`. |
| assignment issue | `--company <UUID> --team <UUID> --project <UUID> --role <role> --ops read,capture --budget 1000 --ttl 1h`; prints bearer token. Optional `--subject` defaults to local-owner. |
| assignment narrow | Token on stdin or `--token <token>`; optional `--project <UUID> --ops read --budget 100 --ttl 10m` or `--expires-at <ISO timestamp>`; prints narrower token. |
| assignment verify | Token on stdin or `--token <token>`; `--op read --company <UUID> --team <UUID> --project <UUID>`; prints effective assignment JSON. Omit team/project as appropriate for team/company scopes. |
| assignment revoke | `--id <assignment UUID or Biscuit revocation ID>`; prints Revoked. |

TTL accepts positive integers in seconds or suffix s, m, h or d. The CLI issues the local owner's assignments only. The public auth API can issue assignments with explicitly granted readScopes.

Treat bearer tokens as secrets. Prefer stdin for narrow and verify to avoid command history and process argument exposure. Errors return exit 1 without the token, key or internal denial reason. The CLI is a local OS-owner administration tool, not an agent-facing command surface.

The smoke test uses disposable local state and checks the exact command exit status, effective grant, revocation and private-key ACL without logging bearer tokens or private keys.
