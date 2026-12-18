# Recovery and security

## Prepare a restore

Restore preparation checks the target, reads the selected bundle’s manifest and authenticates it
when configured. It then copies the database to a new target and verifies the staged copy. It does not replace the live database or its `-wal` and `-shm` sidecars. Keep the target's
parent writable only by trusted users, inspect the staged file, then switch the application to it
through your own maintenance procedure.

```sh
node ace db:backup restore-prepare --target /srv/app/recovery.sqlite
```

The default is the newest `READY` bundle by name. If that bundle is invalid, the command fails
without falling back. Select an intended bundle explicitly with `--bundle name`. If copying or
recording the staged file’s identity fails, inspect the target before retrying. A partial or
unverified file may remain. Confirm it belongs to that attempt before removing it.

## Authenticate bundles moved between hosts

For shared storage or imports from another host, configure trusted Ed25519 keys outside the archive.
The host that signs bundles supplies both a matching private `signingKey` and the trusted
`verificationKey`. A recovery host supplies only the trusted public `verificationKey` and does not
schedule creation.

```ts
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from '@kevinjohn/adonisjs-sqlite-backup'

export default defineConfig({
  directory: 'storage/backups',
  authenticity: {
    verificationKey: createPublicKey(readFileSync('/etc/backup/trusted-public.pem')),
    signingKey: createPrivateKey(readFileSync('/etc/backup/signing-private.pem')),
  },
})
```

Transfer the complete bundle, including the regular 64-byte `manifest.sig` file, into a private
local archive directory. The signature covers the exact bytes of `manifest.json`; its SHA-256
checksum binds that manifest to the database file. Keep the manifest bytes unchanged and choose the
recovery point using trusted records.

With authenticity configured, verify and restore preparation reject missing or invalid signatures
with `E_BACKUP_INVALID`. They also reject a signed manifest whose recorded name does not match the
bundle folder. A renamed signed bundle is still selected first by its folder name and fails; the
operation does not fall back to an older bundle. Pass `--bundle` to choose another recovery point.
Prune leaves missing, invalid, or name-unbound signed bundles in place, reports them in `failed`,
and excludes them from the retention count. An unexpected filesystem error while reading a
signature can stop prune before removal starts.

Unsigned format-1 bundles remain readable when authenticity is not configured. Older signed
manifests without a bundle name are accepted only when `createdAt` matches the timestamp in the
folder name. If the clock was behind when the bundle was created, it will not satisfy that check.
For a trusted unsigned copy or an older key, use a separate archive configuration without
authenticity or with the public key that signed the bundle. A verification failure never makes a
bundle eligible for deletion.

## Enable or rotate a key

Before enabling authenticity for an existing recovery workflow, create a fresh signed backup.
Unsigned bundles and bundles signed with a previous key do not verify against the new key. Prune
leaves them in place, reports them in `failed`, and does not count them toward `keep`; the Ace
command exits nonzero while they remain. Move those directories, keeping their names, to a separate
private archive and use the key that signed them to verify, restore, and prune them. Retain the
previous trusted public key while old bundles remain in recovery scope.
