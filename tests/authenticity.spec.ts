import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { generateKeyPairSync, verify } from 'node:crypto'
import {
  chmodSync,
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
import { openDatabase } from '../src/native.ts'
import { countItems, createTemporaryRoot, makeLiveDatabase } from './helpers.ts'

const { privateKey: signingKey, publicKey: verificationKey } = generateKeyPairSync('ed25519')
const otherKey = generateKeyPairSync('ed25519').publicKey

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
    InternalHooks.durability = (event, path) => {
      if (event === 'write') writes.push(path)
    }
    const bundle = await signer.create({ livePath }).finally(() => {
      InternalHooks.durability = undefined
    })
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
    InternalHooks.step = (step) => restoreSteps.push(step)
    try {
      assert.throws(() => verifier.verify(), errors.E_BACKUP_INVALID, /signature is missing/)
      assert.throws(
        () => verifier.prepareRestore({ livePath, target }),
        errors.E_BACKUP_INVALID,
        /signature is missing/
      )
    } finally {
      InternalHooks.step = undefined
    }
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
    const result = verifier.prune({ keep: 1 })
    assert.deepEqual(result.removed, [])
    assert.lengthOf(result.failed, 1)
    assert.equal(result.failed[0]?.name, newerUnsigned.name)
    assert.match(result.failed[0]?.reason ?? '', /signature is missing/)
    assert.equal(verifier.verify(previous.name).name, previous.name)
    assert.isTrue(existsSync(newerUnsigned.path))
  })
})
