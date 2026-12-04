/**
 * Active test fake scope for the `sqlite.backup` container service.
 * Call `restore()` or bind with `using` to remove the active overrides.
 */
export interface SqliteBackupFake extends Disposable {
  /**
   * Remove the active overrides so the service calls its real methods again.
   * Later calls on the same scope do nothing.
   *
   * @example
   * ```ts
   * fake.restore()
   * ```
   */
  restore(): void
}

type ScopeState = { state: 'active'; restore: () => void } | { state: 'restored' }

/**
 * Idempotent disposable scope that restores the wrapped `SqliteBackup` service.
 */
export class SqliteBackupFakeScope implements SqliteBackupFake {
  #scope: ScopeState

  constructor(restore: () => void) {
    this.#scope = { state: 'active', restore }
  }

  restore(): void {
    const scope = this.#scope
    if (scope.state === 'restored') return
    this.#scope = { state: 'restored' }
    scope.restore()
  }

  [Symbol.dispose](): void {
    this.restore()
  }
}
