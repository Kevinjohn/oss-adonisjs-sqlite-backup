import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs'
import { E_BACKUP_WRITE } from './errors.ts'
import { InternalHooks } from './internal_hooks.ts'

/**
 * fsync a file or directory by path.
 */
export function syncPath(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
    InternalHooks.durability?.('sync', path)
  } finally {
    closeSync(fd)
  }
}

/**
 * Write every byte of `data`, however many calls that takes. A single write may stop short
 * (disk full, signal) without throwing; publishing after one would leave a truncated file.
 */
export function writeAll(
  fd: number,
  data: Buffer,
  write: (fd: number, data: Buffer, offset: number) => number = writeSync
): void {
  for (let offset = 0; offset < data.length;) {
    const written = write(fd, data, offset)
    if (written <= 0)
      throw new E_BACKUP_WRITE(`write stopped after ${offset} of ${data.length} bytes`)
    offset += written
  }
}

/** Create `path` exclusively with read-only mode, write `data`, fsync. */
export function writeDurable(path: string, data: string | Buffer): void {
  const fd = openSync(path, 'wx', 0o400)
  try {
    writeAll(fd, typeof data === 'string' ? Buffer.from(data) : data)
    fsyncSync(fd)
    InternalHooks.durability?.('write', path)
  } finally {
    closeSync(fd)
  }
}

/** SHA-256 of a file, read in 1 MiB chunks: constant memory, no 2 GiB limit. */
export function hashFileSha256(path: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1 << 20)
  const fd = openSync(path, 'r')
  try {
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}
