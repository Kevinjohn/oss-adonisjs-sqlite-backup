import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { createPublicKey, KeyObject, verify } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { E_BACKUP_INVALID } from './errors.ts'
import { MANIFEST_SIGNATURE } from './names.ts'
import type { ArchiveAuthenticity, BundleLocation } from './types.ts'

function isEd25519Key(key: unknown, type: 'public' | 'private'): key is KeyObject {
  return key instanceof KeyObject && key.type === type && key.asymmetricKeyType === 'ed25519'
}

type AuthenticityCapability =
  | { mode: 'unsigned' }
  | { mode: 'verify_only'; verificationKey: KeyObject }
  | { mode: 'sign_and_verify'; verificationKey: KeyObject; signingKey: KeyObject }

export function resolveArchiveAuthenticity(
  authenticity?: ArchiveAuthenticity
): AuthenticityCapability {
  if (authenticity === undefined) return { mode: 'unsigned' }
  const { verificationKey, signingKey } = authenticity ?? {}
  if (!isEd25519Key(verificationKey, 'public')) {
    throw new InvalidArgumentsException('backup authenticity requires an Ed25519 public key')
  }
  if (signingKey === undefined) return { mode: 'verify_only', verificationKey }
  if (
    !isEd25519Key(signingKey, 'private') ||
    !createPublicKey(signingKey).equals(verificationKey)
  ) {
    throw new InvalidArgumentsException(
      'backup authenticity signing key must be the matching Ed25519 private key'
    )
  }
  return { mode: 'sign_and_verify', verificationKey, signingKey }
}

export function assertManifestSignature(
  bundle: BundleLocation,
  manifest: Buffer,
  verificationKey: KeyObject
): void {
  const path = join(bundle.path, MANIFEST_SIGNATURE)
  let signature: Buffer
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size !== 64) {
      throw new E_BACKUP_INVALID('expected a regular 64-byte Ed25519 signature file')
    }
    signature = readFileSync(path)
  } catch (cause) {
    throw new E_BACKUP_INVALID(
      `bundle ${bundle.name} manifest signature is missing or unreadable`,
      {
        cause,
      }
    )
  }
  if (!verify(null, manifest, verificationKey, signature)) {
    throw new E_BACKUP_INVALID(`bundle ${bundle.name} manifest signature is invalid`)
  }
}
