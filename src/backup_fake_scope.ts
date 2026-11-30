/**
 * Active test fake scope for the `sqlite.backup` container service.
 * Call `restore()` or bind with `using` to remove the active overrides.
 */
export interface SqliteBackupFake extends Disposable {
  restore(): void
}

/**
 * Idempotent disposable scope that restores the wrapped `SqliteBackup` service.
 */
export class SqliteBackupFakeScope implements SqliteBackupFake {
  #restore: (() => void) | null

  constructor(restore: () => void) {
    this.#restore = restore
  }

  restore(): void {
    const restore = this.#restore
    if (!restore) {
      return
    }
    this.#restore = null
    restore()
  }

  [Symbol.dispose](): void {
    this.restore()
  }
}
