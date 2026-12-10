import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ConsumerUsageError,
  consumerUsage,
  parseConsumerOptions,
  resolveLatestVersion,
  resolvePeerFloor,
  type ConsumerProfile,
} from './test_consumer_support.ts'

// Builds and packs the package once, then installs that archive into isolated consumer
// applications at the declared peer floors and at the newest peers in range. `--package=<tgz>`
// checks an existing archive instead; the release gate passes its candidate.

interface PackedManifest {
  name: string
  version: string
  exports: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

const root = fileURLToPath(new URL('../', import.meta.url))
const commandTimeoutMs = 10 * 60_000
const repository = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
  packageManager: string
}
// Consumer tooling, not peers: the versions the repository itself tests with.
const tooling = ['luxon', '@types/node', '@types/luxon']
// The configure stub has no export of its own; the configure command reads it through stubsRoot.
const requiredFiles = ['build/commands/commands.json', 'build/stubs/config/backup.stub']

let options: ReturnType<typeof parseConsumerOptions>
try {
  options = parseConsumerOptions(process.argv.slice(2))
} catch (error) {
  if (!(error instanceof ConsumerUsageError)) throw error
  console.error(`${error.message}\n${consumerUsage}`)
  process.exit(2)
}
if (Number(process.versions.node.split('.')[0]) !== 24) {
  console.error(`Use Node 24 (found ${process.version}); run nvm use`)
  process.exit(2)
}

// A caller's module search path or preloads must not reach into the consumers.
const consumerEnv: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' }
delete consumerEnv.NODE_PATH
delete consumerEnv.NODE_OPTIONS

const temporary = new Set<string>()
let active: ChildProcess | undefined

async function makeTemporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  temporary.add(directory)
  return directory
}

function removeTemporary(directory?: string): void {
  for (const path of directory ? [directory] : [...temporary]) {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 })
    temporary.delete(path)
  }
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    // The group has already exited.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

for (const [signal, exitCode] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  process.on(signal, () => {
    console.error(`[consumer] ${signal}: stopping and removing temporary directories`)
    if (active) killGroup(active)
    removeTemporary()
    process.exit(exitCode)
  })
}

/** Runs a command in its own process group and returns its output; throws with it on failure. */
function run(cwd: string, command: string[], env = consumerEnv): Promise<string> {
  console.log(`[consumer] ${command.join(' ')}`)
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    active = child
    let output = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, commandTimeoutMs)
    const fail = (reason: string) =>
      reject(new Error(`${command.join(' ')} ${reason}\n${output.slice(-8000)}`))
    child.once('error', (error) => {
      clearTimeout(timer)
      fail(`could not start: ${error.message}`)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (active === child) active = undefined
      if (code === 0) resolvePromise(output)
      else fail(timedOut ? `timed out after ${commandTimeoutMs}ms` : `failed (${code ?? signal})`)
    })
  })
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

/** The manifest and file list of the archive itself, not of the checkout it came from. */
async function readArchive(archive: string, workspace: string) {
  const listing = await run(workspace, ['tar', '-tzf', archive])
  const files = listing
    .split('\n')
    .filter(Boolean)
    .map((path) => path.replace(/^package\//, ''))
  await run(workspace, ['tar', '-xzf', archive, 'package/package.json'])
  const manifest = await readJson<PackedManifest>(join(workspace, 'package/package.json'))
  return { files, manifest }
}

function assertArtifactFiles(manifest: PackedManifest, files: string[]): void {
  const expected = Object.values(manifest.exports).flatMap((target) => {
    const path = target.replace(/^\.\//, '')
    return [path, path.replace(/\.js$/, '.d.ts')]
  })
  const missing = [...expected, ...requiredFiles].filter((path) => !files.includes(path))
  if (missing.length) throw new Error(`The archive is missing ${missing.join(', ')}`)
}

/** Installs the archive with exactly the given dependencies, under strict peer checks. */
async function install(
  directory: string,
  archive: string,
  manifest: PackedManifest,
  dependencies: Record<string, string>
): Promise<void> {
  await copyFile(archive, join(directory, 'package.tgz'))
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'sqlite-backup-consumer',
      private: true,
      type: 'module',
      packageManager: repository.packageManager,
      dependencies: { [manifest.name]: 'file:./package.tgz', ...dependencies },
    })
  )
  // No overrides: every installed package's own peer requirements must accept these versions.
  await writeFile(
    join(directory, 'pnpm-workspace.yaml'),
    JSON.stringify({ strictPeerDependencies: true, allowBuilds: { 'better-sqlite3': true } })
  )
  const pnpmOutput = await run(directory, ['pnpm', '--version'])
  const pnpmVersion = pnpmOutput.trim()
  if (`pnpm@${pnpmVersion}` !== repository.packageManager)
    throw new Error(`The consumer runs pnpm ${pnpmVersion}, not ${repository.packageManager}`)
  await run(directory, ['pnpm', 'install', '--no-frozen-lockfile'])
  for (const [name, version] of Object.entries({
    ...dependencies,
    [manifest.name]: manifest.version,
  })) {
    const installed = await readJson<{ version: string }>(
      join(directory, 'node_modules', name, 'package.json')
    )
    if (installed.version !== version)
      throw new Error(`${name} resolved ${installed.version}, expected ${version}`)
  }
}

async function resolvePeers(profile: ConsumerProfile, manifest: PackedManifest) {
  const versions: Record<string, string> = {}
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    versions[name] =
      profile === 'floor'
        ? resolvePeerFloor(name, range)
        : resolveLatestVersion(
            name,
            range,
            JSON.parse(await run(root, ['pnpm', 'view', name, 'versions', '--json']))
          )
  }
  return versions
}

async function checkProfile(profile: ConsumerProfile, archive: string, manifest: PackedManifest) {
  const peers = await resolvePeers(profile, manifest)
  console.log(`[consumer] ${profile} peers: ${JSON.stringify(peers)}`)
  const tools: Record<string, string> = {}
  for (const name of tooling) {
    const installed = await readJson<{ version: string }>(
      join(root, 'node_modules', name, 'package.json')
    )
    tools[name] = installed.version
  }

  // A host application: configure, compile against the declarations, then back up and restore.
  const app = await makeTemporary(`sqlite_backup_consumer_${profile}_`)
  await install(app, archive, manifest, { ...peers, ...tools })
  for (const [fixture, target] of [
    ['packed_consumer_fixture.mjs', 'smoke.mjs'],
    ['packed_consumer_types.ts', 'smoke.ts'],
    ['packed_consumer_commands.ts', 'commands.ts'],
  ])
    await copyFile(join(root, 'bin', fixture), join(app, target))
  await writeFile(
    join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        noEmit: true,
        skipLibCheck: true,
        strict: true,
      },
      files: ['smoke.ts', 'commands.ts'],
    })
  )
  await run(app, ['pnpm', 'exec', 'tsc'])
  await run(app, ['node', 'smoke.mjs'])
  removeTemporary(app)

  // A production install with only the required peers: no assembler, no TypeScript. Lucid
  // imports Luxon at runtime although it declares it optional, so every Lucid host installs it.
  const runtime = await makeTemporary(`sqlite_backup_runtime_${profile}_`)
  const optional = manifest.peerDependenciesMeta ?? {}
  const required = Object.entries(peers).filter(([name]) => !optional[name]?.optional)
  await install(runtime, archive, manifest, {
    ...Object.fromEntries(required),
    luxon: tools.luxon,
  })
  await copyFile(join(root, 'bin', 'packed_consumer_runtime.mjs'), join(runtime, 'runtime.mjs'))
  await run(runtime, ['node', 'runtime.mjs'])
  removeTemporary(runtime)
  console.log(`[consumer] PASS ${profile}`)
}

try {
  const workspace = await makeTemporary('sqlite_backup_archive_')
  // Every consumer installs this one private copy, so a rebuild cannot change it mid-run.
  const archive = join(workspace, 'package.tgz')
  if (options.archive === undefined) {
    await run(root, ['pnpm', 'build'], process.env)
    await run(root, ['pnpm', 'pack', '--out', archive], process.env)
  } else await copyFile(resolve(root, options.archive), archive)
  const { files, manifest } = await readArchive(archive, workspace)
  assertArtifactFiles(manifest, files)
  for (const profile of options.profiles) await checkProfile(profile, archive, manifest)
  console.log(`[consumer] Complete: ${options.profiles.join(', ')}`)
} catch (error) {
  console.error(`[consumer] FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  removeTemporary()
}
