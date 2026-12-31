# Decision gaps

The package README documents the supported commands, operator limits, expected errors and prepare-only restore boundary. The [standalone API decision](../DECISIONS.md#standalone-api) records the standalone API alignment; it does not specify an automated live-database replacement journey.

Restore preparation stops at a verified staged copy. Any live cutover remains host policy.

The [README limits](../README.md#limits) and [catalogue reference](REFERENCE.md#operator-limits) document that bundle creation awaits the native backup and then performs synchronous filesystem and integrity checks. Backups are operator work. [Cooperative pruning](prune-bundles/us-op-05-prune-bundles.md) yields at lock contention and between full bundle checks. Individual checks, filesystem mutation and final sync still run synchronously.

The [upgrade guide](../README.md#upgrading-a-database) explains that symlinked or later reconfigured pre-migration locations can be subject to retention; [US-OP-06](upgrade-database/us-op-06-upgrade-database.md) records that condition. The [restore guide](../docs/guide/recovery-security.md#prepare-a-restore) distinguishes manifest validation before copying from verification of the staged database. It records the recovery path for copy and identity-capture failures before the cleanup block in [prepareRestore](../src/restore.ts).

## Catalogue refresh at v0.11.6

- The package test runner now fails when no tests execute or any are skipped or pending, even if Japa would otherwise exit successfully. [US-OP-08](operations/us-op-08-verify-package-and-consumers.md) records the current maintainer verification journey. Evidence: [runner](../bin/test.ts), [runner tests](../tests/tooling/test_runner.spec.ts), [consumer CLI](../bin/test_consumer.ts) and [contributor guide](../.github/CONTRIBUTING.md).
- No backup, retention or restore behavior change was found after the prior v0.11.2 story baseline. No live database replacement journey is agreed or implemented; restore preparation still hands off the staged copy to host policy.
