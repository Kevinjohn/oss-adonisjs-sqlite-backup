import { isNativeError } from 'node:util/types'
import { BaseCommand, args, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import * as errors from '../src/errors.ts'
import { BACKUP_ERROR_CODES, BackupErrorDetails, E_BACKUP_UNSAFE } from '../src/errors.ts'
import {
  describeFailure,
  logPruneFailures,
  logRecordedFailureDetails,
  readFailureMessage,
} from '../src/failure_output.ts'
import { pruneKeepProblem } from '../src/prune.ts'
import { resolveFilesystemPath } from '../src/paths.ts'
import { assertSafeLayout } from '../src/source.ts'

const OPERATIONS = ['create', 'list', 'verify', 'restore-prepare', 'prune'] as const

/**
 * The operations each flag applies to; a flag given with any other operation is refused, not
 * ignored.
 */
const FLAG_OPERATIONS = {
  bundle: ['verify', 'restore-prepare'],
  target: ['restore-prepare'],
  keep: ['prune'],
  directory: ['list', 'verify', 'restore-prepare', 'prune'],
} as const satisfies Record<string, readonly (typeof OPERATIONS)[number][]>

const formatFlagOperationNames = (items: readonly string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join('')

/** `node ace db:backup <create|list|verify|restore-prepare|prune>` */
export default class DbBackup extends BaseCommand {
  static commandName = 'db:backup'
  static description =
    'Create, list, verify, stage (restore-prepare) or prune SQLite backup bundles'
  static options: CommandOptions = { startApp: true }

  @args.string({ description: OPERATIONS.join(' | ') })
  declare operation: string

  @flags.string({ description: 'Bundle name for verify / restore-prepare (default: newest READY)' })
  declare bundle?: string

  @flags.string({ description: 'restore-prepare: path to stage the copy at (must not exist)' })
  declare target?: string

  @flags.number({ description: 'prune: verified bundles to keep (default: config keep)' })
  declare keep?: number

  @flags.string({
    description: 'list / verify / restore-prepare / prune: use this directory instead of config',
  })
  declare directory?: string

  /**
   * @throws AggregateError propagated by create, prune or restore preparation.
   */
  async run() {
    const backup = await this.app.container.make('sqlite.backup')
    for (const [flag, operations] of Object.entries(FLAG_OPERATIONS)) {
      if (this[flag as keyof typeof FLAG_OPERATIONS] === undefined) continue
      if (!(operations as readonly string[]).includes(this.operation)) {
        throw new E_BACKUP_UNSAFE(
          `--${flag} is only supported for ${formatFlagOperationNames(operations)}`
        )
      }
    }
    switch (this.operation) {
      case 'create': {
        assertSafeLayout(backup.livePath(), resolveFilesystemPath(backup.config.directory))
        backup.prepareDirectory()
        const result = await backup.create()
        for (const warning of result.warnings) this.logger.warning(warning)
        this.logger.success(`Backup ${result.name} written to ${result.path}`)
        return
      }
      case 'list':
        for (const bundle of backup.list(this.directory)) this.logger.log(bundle.name)
        return
      case 'verify':
        this.logger.success(`Bundle ${backup.verify(this.bundle, this.directory).name} verified`)
        return
      case 'restore-prepare': {
        if (!this.target) {
          throw new E_BACKUP_UNSAFE('restore-prepare needs --target')
        }
        const staged = backup.prepareRestore({
          target: this.target,
          name: this.bundle,
          directory: this.directory,
        })
        this.logger.success(
          `Staged ${staged.bundle} at ${staged.target}. The live database is untouched.`
        )
        return
      }
      case 'prune': {
        if (this.keep !== undefined) {
          const keepProblem = pruneKeepProblem(this.keep)
          if (keepProblem) throw new E_BACKUP_UNSAFE(keepProblem)
        }
        const result = await backup.prune({ keep: this.keep, directory: this.directory })
        logPruneFailures(this.logger, result.failed)
        this.logger.success(
          `Pruned ${result.removed.length} bundle(s), ${result.abandoned.length} unfinished`
        )
        if (result.failed.length > 0) this.exitCode = 1
        return
      }
      default:
        throw new E_BACKUP_UNSAFE(
          `unknown operation "${this.operation}" (use ${OPERATIONS.join(', ')})`
        )
    }
  }

  async completed() {
    const error = this.error
    if (!error) return false
    const details = BackupErrorDetails.get(error)
    const primaryFailure = details?.primaryFailure
    const primary = primaryFailure ? primaryFailure.error : error
    const backupCode = isNativeError(primary)
      ? BACKUP_ERROR_CODES.find((code) => primary instanceof errors[code])
      : undefined
    const code = backupCode ? `${backupCode}: ` : ''
    const message = readFailureMessage(error) ?? 'failure details unavailable'
    const primaryMessage =
      primaryFailure && isNativeError(primary) && !(primary instanceof AggregateError)
        ? readFailureMessage(primary)
        : undefined
    const headline = primaryMessage ?? message
    const cause =
      primaryFailure && primaryMessage === undefined ? `: ${describeFailure(primary)}` : ''
    this.logger.error(`db:backup ${this.operation} failed: ${code}${headline}${cause}`)
    logRecordedFailureDetails(this.logger, details)
    return true
  }
}
