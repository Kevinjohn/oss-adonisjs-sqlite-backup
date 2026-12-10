// The `./commands` declaration exists only in the build, so only the packed consumer compiles
// this file; the repository tsconfig excludes it.
import { getCommand, getMetaData } from '@kevinjohn/adonisjs-sqlite-backup/commands'

export async function commandTypes() {
  const [metadata] = await getMetaData()
  const command = await getCommand(metadata)
  const name: string | undefined = command?.commandName
  // @ts-expect-error A loaded command is a command class, not `any`.
  const wrong: number | undefined = command?.commandName
  return [name, wrong]
}
