// Copied over the Ace indexer's generated declaration by `pnpm compile`. The indexer's stub
// imports a `Command` type that `@adonisjs/ace/types` does not export, from a package this one
// does not depend on, so consumers that check library declarations failed and the rest saw `any`.
import type { BaseCommand } from '@adonisjs/core/ace'
import type { CommandMetaData } from '@adonisjs/core/types/ace'

export function getMetaData(): Promise<CommandMetaData[]>
export function getCommand(metaData: CommandMetaData): Promise<typeof BaseCommand | null>
