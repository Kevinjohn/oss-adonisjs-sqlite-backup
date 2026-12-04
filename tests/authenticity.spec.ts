import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { testWithHooks as test } from './helpers.ts'
import { generateKeyPairSync, sign, verify } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { BackupArchive, defineConfig, errors, type BackupConfigInput } from '../index.ts'
import { InternalHooks } from '../src/internal_hooks.ts'
import { requireFormattedBundleName } from '../src/names.ts'
import { openDatabase } from '../src/native.ts'
import { countItems, createTemporaryRoot, makeLiveDatabase } from './helpers.ts'

const { privateKey: signingKey, publicKey: verificationKey } = generateKeyPairSync('ed25519')
const otherKey = generateKeyPairSync('ed25519').publicKey
const T = Date.UTC(2026, 0, 1)

/** Rewrite a bundle's manifest without `name`, signed, as a release before name binding wrote it. */
function writeLegacyManifest(path: string) {
  const manifest = join(path, 'manifest.json')
  const signature = join(path, 'manifest.sig')
  const contents = JSON.parse(readFileSync(manifest, 'utf8'))
  delete contents.name
  const bytes = Buffer.from(JSON.stringify(contents, null, 2))
  chmodSync(manifest, 0o600)
  writeFileSync(manifest, bytes)
  chmodSync(signature, 0o600)
  writeFileSync(signature, sign(null, bytes, signingKey))
}

test.group('archive authenticity', (group) => {
  let root: string
  let directory: string
  let livePath: string
  let unsigned: BackupArchive
  let signer: BackupArchive
  let verifier: BackupArchive

  group.each.setup(() => {
    const temporary = createTemporaryRoot()
    root = temporary.root
    directory = join(root, 'backups')
    livePath = join(root, 'live.db')
    makeLiveDatabase(livePath).close()
    unsigned = new BackupArchive(directory)
    signer = new BackupArchive(directory, { authenticity: { signingKey, verificationKey } })
    verifier = new BackupArchive(directory, { authenticity: { verificationKey } })
    signer.prepareDirectory()
    return temporary.cleanup
  })

  test('publishes the signature before READY and restores with only the trusted public key', async ({
    assert,
  }) => {
    const writes: string[] = []
    using durabilityHook = new InternalHooks()
    durabilityHook.onDurability((event, path) => {
      if (event === 'write') writes.push(path)
    })
    const bundle = await signer.create({ livePath })
    const manifest = join(bundle.path, 'manifest.json')
    const signature = join(bundle.path, 'manifest.sig')
    assert.deepEqual(writes, [manifest, signature, join(bundle.path, 'READY')])
    assert.sameMembers(readdirSync(bundle.path), [
      'db.sqlite',
      'manifest.json',
      'manifest.sig',
      'READY',
    ])
    assert.isTrue(verify(null, readFileSync(manifest), verificationKey, readFileSync(signature)))
    assert.equal(verifier.verify().name, bundle.name)
    assert.equal(unsigned.verify().name, bundle.name)
    const target = join(root, 'staged.db')
    assert.deepEqual(verifier.prepareRestore({ livePath, target }), { bundle: bundle.name, target })
    assert.equal(countItems(target), 200)
  })

  test('rejects invalid key configuration and refuses creation with only the public key', async ({
    assert,
  }) => {
    const publicX25519Key = generateKeyPairSync('x25519').publicKey
    for (const authenticity of [
      null,
      { verificationKey: signingKey },
      { verificationKey: publicX25519Key },
    ]) {
      assert.throws(
        () => defineConfig({ authenticity } as BackupConfigInput),
        InvalidArgumentsException,
        /Ed25519 public key/
      )
    }
    for (const authenticity of [
      { verificationKey: otherKey, signingKey },
      { verificationKey, signingKey: verificationKey },
    ]) {
      assert.throws(
        () => new BackupArchive(directory, { authenticity }),
        InvalidArgumentsException,
        /matching Ed25519 private key/
      )
    }
    await assert.rejects(() => verifier.create({ livePath }), /requires a signing key/)
    assert.isEmpty(readdirSync(directory))
  })

  test('rejects prior unsigned bundles before restore copies a file', async ({ assert }) => {
    const bundle = await unsigned.create({ livePath })
    assert.isFalse(existsSync(join(bundle.path, 'manifest.sig')))
    assert.equal(unsigned.verify().name, bundle.name)
    const target = join(root, 'staged.db')
    const restoreSteps: string[] = []
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => restoreSteps.push(step))
    assert.throws(() => verifier.verify(), errors.E_BACKUP_INVALID, /signature is missing/)
    assert.throws(
      () => verifier.prepareRestore({ livePath, target }),
      errors.E_BACKUP_INVALID,
      /signature is missing/
    )
    assert.notInclude(restoreSteps, 'restore:checked')
    assert.isFalse(existsSync(target))
    unsigned.prepareRestore({ livePath, target })
    assert.equal(countItems(target), 200)
  })

  test('rejects wrong keys and modified manifest or signature bytes', async ({ assert }) => {
    const bundle = await signer.create({ livePath })
    const manifest = join(bundle.path, 'manifest.json')
    const signature = join(bundle.path, 'manifest.sig')
    const target = join(root, 'staged.db')
    const wrongVerifier = new BackupArchive(directory, {
      authenticity: { verificationKey: otherKey },
    })
    const assertRefused = (archive: BackupArchive, diagnostic: RegExp) => {
      assert.throws(() => archive.verify(), errors.E_BACKUP_INVALID, diagnostic)
      assert.throws(
        () => archive.prepareRestore({ livePath, target }),
        errors.E_BACKUP_INVALID,
        diagnostic
      )
      assert.isFalse(existsSync(target))
    }
    assertRefused(wrongVerifier, /signature is invalid/)

    const original = readFileSync(manifest, 'utf8')
    chmodSync(manifest, 0o600)
    writeFileSync(manifest, `${original}\n`)
    assert.equal(unsigned.verify().name, bundle.name)
    assertRefused(verifier, /signature is invalid/)
    writeFileSync(manifest, original)

    const signatureBytes = readFileSync(signature)
    chmodSync(signature, 0o600)
    writeFileSync(signature, Buffer.alloc(signatureBytes.length))
    assertRefused(verifier, /signature is invalid/)
    writeFileSync(signature, signatureBytes.subarray(0, -1))
    assertRefused(verifier, /signature is missing or unreadable/)

    const externalSignature = join(root, 'external.sig')
    writeFileSync(externalSignature, signatureBytes)
    unlinkSync(signature)
    symlinkSync(externalSignature, signature)
    assertRefused(verifier, /signature is missing or unreadable/)
  })

  test('valid signatures still require the database checksum for verify and restore', async ({
    assert,
  }) => {
    const bundle = await signer.create({ livePath })
    const path = join(bundle.path, 'db.sqlite')
    chmodSync(path, 0o600)
    const size = statSync(path).size
    const db = openDatabase(path)
    try {
      db.exec("UPDATE items SET body = replace(body, 'x', 'z') WHERE id = 1")
    } finally {
      db.close()
    }
    assert.equal(statSync(path).size, size)
    const target = join(root, 'staged.db')
    assert.throws(() => verifier.verify(), errors.E_BACKUP_INVALID, /checksum/)
    assert.throws(
      () => verifier.prepareRestore({ livePath, target }),
      errors.E_BACKUP_INVALID,
      /checksum/
    )
    assert.isFalse(existsSync(target))
    assert.equal(countItems(livePath), 200)
  })

  test('an unsigned publication cannot displace an authenticated recovery point', async ({
    assert,
  }) => {
    const previous = await signer.create({ livePath })
    const newerUnsigned = await unsigned.create({ livePath })
    const result = await verifier.pruneCooperatively({ keep: 1 })
    assert.deepEqual(result.removed, [])
    assert.lengthOf(result.failed, 1)
    assert.equal(result.failed[0]?.name, newerUnsigned.name)
    assert.match(result.failed[0]?.reason ?? '', /signature is missing/)
    assert.equal(verifier.verify(previous.name).name, previous.name)
    assert.isTrue(existsSync(newerUnsigned.path))
  })

  /**
   * Three genuine signed bundles, then the oldest copied under a newer valid name, as someone
   * with write access to shared storage could do.
   */
  async function replayOldestBundle(archiveDirectory: string, legacy: boolean) {
    const archive = new BackupArchive(archiveDirectory, {
      authenticity: { signingKey, verificationKey },
    })
    archive.prepareDirectory()
    const genuine: string[] = []
    for (const offset of [0, 1000, 2000]) {
      const bundle = await archive.create({ livePath, now: () => T + offset })
      if (legacy) writeLegacyManifest(bundle.path)
      genuine.push(bundle.name)
    }
    const copy = requireFormattedBundleName(T + 3000)
    cpSync(join(archiveDirectory, genuine[0]!), join(archiveDirectory, copy), { recursive: true })
    return {
      genuine,
      copy,
      verifier: new BackupArchive(archiveDirectory, { authenticity: { verificationKey } }),
    }
  }

  test('a signed bundle copied under a newer name cannot displace genuine recovery points', async ({
    assert,
  }) => {
    for (const driver of ['pruneCooperatively', 'prune'] as const) {
      const archiveDirectory = join(root, driver)
      const {
        genuine,
        copy,
        verifier: copyVerifier,
      } = await replayOldestBundle(archiveDirectory, false)
      const newest = join(archiveDirectory, genuine[2]!, 'manifest.json')
      assert.equal(JSON.parse(readFileSync(newest, 'utf8')).name, genuine[2])
      const refusal = new RegExp(`bundle ${copy} manifest names ${genuine[0]}`)
      assert.throws(() => copyVerifier.verify(copy), errors.E_BACKUP_INVALID, refusal)
      assert.throws(() => copyVerifier.verify(), errors.E_BACKUP_INVALID, refusal)
      const target = join(root, `${driver}.db`)
      assert.throws(
        () => copyVerifier.prepareRestore({ livePath, target }),
        errors.E_BACKUP_INVALID,
        refusal
      )
      assert.isFalse(existsSync(target))
      const unsignedArchive = new BackupArchive(archiveDirectory)
      assert.deepEqual(
        unsignedArchive.list().map((bundle) => bundle.name),
        [...genuine, copy]
      )
      assert.equal(unsignedArchive.verify(copy).name, copy)

      const result = await copyVerifier[driver]({ keep: 2 })
      assert.deepEqual(result.removed, [genuine[0]])
      assert.deepEqual(
        result.failed.map((failure) => failure.name),
        [copy]
      )
      assert.match(result.failed[0]?.reason ?? '', refusal)
      assert.deepEqual(
        copyVerifier.list().map((bundle) => bundle.name),
        [genuine[1], genuine[2], copy]
      )
    }
  })

  test('a legacy signed manifest without a name is bound by its creation time', async ({
    assert,
  }) => {
    for (const driver of ['pruneCooperatively', 'prune'] as const) {
      const archiveDirectory = join(root, driver)
      const {
        genuine,
        copy,
        verifier: copyVerifier,
      } = await replayOldestBundle(archiveDirectory, true)
      assert.notProperty(
        JSON.parse(readFileSync(join(archiveDirectory, genuine[1]!, 'manifest.json'), 'utf8')),
        'name'
      )
      assert.equal(copyVerifier.verify(genuine[1]).name, genuine[1])
      const refusal = new RegExp(`bundle ${copy} manifest is not bound to its name`)
      assert.throws(() => copyVerifier.verify(), errors.E_BACKUP_INVALID, refusal)

      const result = await copyVerifier[driver]({ keep: 2 })
      assert.deepEqual(result.removed, [genuine[0]])
      assert.deepEqual(
        result.failed.map((failure) => failure.name),
        [copy]
      )
      assert.match(result.failed[0]?.reason ?? '', refusal)
      assert.deepEqual(
        copyVerifier.list().map((bundle) => bundle.name),
        [genuine[1], genuine[2], copy]
      )
    }
  })

  test('a signed name binds a bundle named after a stepped-back clock; a legacy one does not', async ({
    assert,
  }) => {
    await signer.create({ livePath, now: () => T })
    const adjusted = await signer.create({ livePath, now: () => T - 3_600_000 })
    assert.equal(adjusted.name, requireFormattedBundleName(T + 1))
    assert.equal(adjusted.manifest.name, adjusted.name)
    assert.equal(verifier.verify().name, adjusted.name)
    writeLegacyManifest(adjusted.path)
    assert.throws(
      () => verifier.verify(),
      errors.E_BACKUP_INVALID,
      new RegExp(`bundle ${adjusted.name} manifest is not bound to its name`)
    )
  })
})
