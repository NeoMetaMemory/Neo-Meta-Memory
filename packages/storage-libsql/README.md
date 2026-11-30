# libSQL migration rollback

Before upgrading, stop all writers and retain the company key. The v1-to-v2
migration records its encrypted rollback snapshot in the adjacent
`*.v1-manifest.json`. To roll back, stop all processes, preserve the current
database separately, remove its WAL/SHM sidecars, and restore the listed
snapshot to the original database path. Use the matching v1 software and key.
Any writes committed after migration will be absent from that snapshot.

Migration snapshots retain pre-redaction content. After accepting the upgrade,
call the trusted storage admin operation `deleteMigrationSnapshots` with a
company-scoped admin context. Redaction reports pending physical erasure until
the snapshots and pending WAL erasure are cleared. Do not restore a snapshot
containing data that has subsequently been redacted.
