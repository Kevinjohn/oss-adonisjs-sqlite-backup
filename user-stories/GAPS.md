# Decision gaps

The package README documents the supported commands, operator limits, expected errors and prepare-only restore boundary. The [standalone API decision](../DECISIONS.md#standalone-api) records the standalone API alignment; it does not specify an automated live-database replacement journey.

Restore preparation stops at a verified staged copy. Any live cutover remains host policy.

The [README limits](../README.md#limits) and [catalogue reference](REFERENCE.md#operator-limits) document that bundle creation awaits the native backup and then performs synchronous filesystem and integrity checks. Backups are operator work. [Cooperative pruning](prune-bundles/us-op-05-prune-bundles.md) yields at lock contention and between full bundle checks. Individual checks, filesystem mutation and final sync still run synchronously.

The [upgrade guide](../README.md#upgrading-a-database) explains that symlinked or later reconfigured pre-migration locations can be subject to retention; [US-OP-06](upgrade-database/us-op-06-upgrade-database.md) records that condition. The [restore guide](../docs/guide/recovery-security.md#prepare-a-restore) distinguishes manifest validation before copying from verification of the staged database. It records the recovery path for copy and identity-capture failures before the cleanup block in [prepareRestore](../src/restore.ts).
