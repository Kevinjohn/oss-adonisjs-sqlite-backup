import { openDatabase, type NativeDatabase } from './native.ts'

type IntegrityProblem = { message: string; cause?: unknown }

/** Full `integrity_check` and `foreign_key_check`. Returns the first problem, or null when clean. */
export function readDatabaseIntegrityProblem(path: string): IntegrityProblem | null {
  let db: NativeDatabase
  try {
    db = openDatabase(path, { fileMustExist: true, readonly: true })
  } catch (cause) {
    return { message: `cannot open: ${String(cause)}`, cause }
  }
  try {
    const rows = db.pragma('integrity_check') as Array<{ integrity_check: string }>
    if (rows.length !== 1 || rows[0]!.integrity_check !== 'ok') {
      return { message: `integrity_check: ${rows.map((row) => row.integrity_check).join('; ')}` }
    }
    // This is a package-owned better-sqlite3 handle. Iterate the pragma directly rather than
    // retaining all diagnostic rows (or resolving a table-valued function by name).
    const statement = db.prepare('PRAGMA foreign_key_check') as ReturnType<
      NativeDatabase['prepare']
    > & {
      iterate(): Iterable<unknown>
    }
    let count = 0
    for (const violation of statement.iterate()) {
      void violation
      count++
    }
    if (count > 0) return { message: `foreign_key_check: ${count} violation(s)` }
    return null
  } catch (cause) {
    return { message: `check failed: ${String(cause)}`, cause }
  } finally {
    db.close()
  }
}
