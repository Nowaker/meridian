# fix(telemetry): keep libsql stores out of WAL mode

- Branch: `pr/libsql-rollback-journal` on `Nowaker/meridian`, commit `c154e082`, cut from `upstream/main` `5247635f`
- Fork commit carrying the same change: `d6816ede` (`main-nowaker`)
- Status: prepared, not filed

## Body

The npm `libsql` 0.5.29 package that Meridian depends on bundles libsql 0.9.30, whose SQLite engine is 3.45.1 (`sqlite_version()` reports `3.45.1`). That engine's `wal.c` predates SQLite's fix for the WAL-reset bug, a rare race between connections that write and checkpoint the same WAL database, which can corrupt it. SQLite fixed it in 3.51.3, with backports to 3.44.6 and 3.50.7 ([advisory](https://sqlite.org/wal.html#walresetbug), check-in [`7168988acbec2d8d`](https://sqlite.org/src/info/7168988acbec2d8d)). libsql has not taken the fix yet: [tursodatabase/libsql#2364](https://github.com/tursodatabase/libsql/pull/2364) adds it and is unmerged.

`telemetry.db` and the Antigravity state open in WAL mode, so they run that code. This PR opens both with the rollback journal (`journal_mode = DELETE`), which never touches `wal.c`:

- `src/telemetry/sqlite.ts` `openDatabase`
- `src/proxy/backends/antigravityState.ts` `AgState`

Leaving WAL needs the only connection to the file. If another connection still holds it, for example an older Meridian sharing `telemetry.db` during an upgrade, the switch fails with `SQLITE_BUSY`. The store then keeps working in WAL, and a later open with no other connection converts it. Any other error still fails the open.

Telemetry keeps `synchronous = NORMAL`: its writes run on the event loop, and the data feeds the dashboard only.

### Tests

- `telemetry-sqlite.test.ts`: a file left in WAL by an exited process opens and ends in `delete`; with another connection holding WAL, the store still opens, records and reads in WAL.
- `antigravity-gaps.test.ts`: the Antigravity state converts a WAL file the same way.
- `bun test src/__tests__/telemetry-sqlite.test.ts src/__tests__/antigravity-gaps.test.ts`: 54 pass. `npm run typecheck`: clean.
