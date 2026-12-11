# Create and verify a backup

After [configuring the backup directory](../guide/getting-started.md), create a bundle from the
application directory and list the published bundles:

```sh
node ace db:backup create
node ace db:backup list
```

Copy the newly created bundle's name from the command output. Verify that specific recovery point
by passing it to `verify`:

```sh
node ace db:backup verify --bundle '<bundle-name>'
```

Verification checks the publication marker, file size, SHA-256, SQLite integrity and, when
authenticity is configured, the signature. The explicit `--bundle` keeps the check tied to that
recovery point if other backups are created. Use [restore preparation](../guide/recovery-security.md#prepare-a-restore)
to stage a verified copy for a recovery rehearsal.
