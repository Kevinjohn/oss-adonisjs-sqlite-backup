import { mkdirSync, rmSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listArchiveProblems, readArchive, type PackedManifest } from './package_contents.ts'
import {
  assertCandidatePath,
  digest,
  readSuiteArchives,
  verifyCandidate,
  writeSuiteEvidence,
} from './suite_artifacts.ts'
import {
  acquireLock,
  ConsumerUsageError,
  consumerUsage,
  killActiveCommand,
  listPackageDiagnostics,
  parseConsumerOptions,
  releaseLock,
  resolveLatestVersion,
  resolvePeerFloor,
  resolveTemporaryParent,
  runCommand,
  type ConsumerProfile,
} from './test_consumer_support.ts'

// Builds and packs the package once, then installs that archive into isolated consumer
// applications at the declared peer floors and at the newest peers in range. `--package=<tgz>`
// checks an existing archive (a local path or an https URL) instead; CI and the release gate
// pass the archive they built.

const root = fileURLToPath(new URL('../', import.meta.url))
const repository = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
  packageManager: string
}
// Consumer tooling, not peers: the versions the repository itself tests with.
const tooling = ['luxon', '@types/node', '@types/luxon']
// A build cleans build/, so two runs in one checkout must not build and pack at once.
const buildLock = join(root, 'tmp', 'consumer-build.lock')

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

// A caller's module search path, preloads or environment must not reach into the consumers;
// each fixture sets its own NODE_ENV.
const consumerEnv: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' }
delete consumerEnv.NODE_PATH
delete consumerEnv.NODE_OPTIONS
delete consumerEnv.NODE_ENV
const temporaryParent = resolveTemporaryParent([tmpdir(), '/tmp'])

const temporary = new Set<string>()
let ownsBuildLock = false

async function makeTemporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(temporaryParent, prefix))
  temporary.add(directory)
  return directory
}

function removeTemporary(directory?: string): void {
  for (const path of directory ? [directory] : [...temporary]) {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 })
    temporary.delete(path)
  }
}

function releaseBuildLock(): void {
  if (!ownsBuildLock) return
  releaseLock(buildLock)
  ownsBuildLock = false
}

for (const [signal, exitCode] of [
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  process.on(signal, () => {
    console.error(`[consumer] ${signal}: stopping and removing temporary directories`)
    killActiveCommand()
    removeTemporary()
    releaseBuildLock()
    process.exit(exitCode)
  })
}

const run = (cwd: string, command: string[], env = consumerEnv) => runCommand(cwd, command, { env })

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

/** Builds and packs the checkout into `archive`, holding the checkout's build lock. */
async function packCheckout(archive: string): Promise<void> {
  mkdirSync(join(root, 'tmp'), { recursive: true })
  acquireLock(buildLock)
  ownsBuildLock = true
  try {
    await run(root, ['pnpm', 'build'], process.env)
    await run(root, ['pnpm', 'pack', '--out', archive], process.env)
  } finally {
    releaseBuildLock()
  }
}

async function copyArchive(source: string, archive: string): Promise<void> {
  if (!source.startsWith('https://')) return copyFile(resolve(root, source), archive)
  const response = await fetch(source)
  if (!response.ok) throw new Error(`Could not download ${source}: HTTP ${response.status}`)
  await writeFile(archive, Buffer.from(await response.arrayBuffer()))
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
  const compilerOptions = {
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    target: 'ES2022',
    noEmit: true,
    skipLibCheck: true,
    strict: true,
  }
  const files = ['smoke.ts', 'commands.ts']
  await writeFile(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions, files }))
  await run(app, ['pnpm', 'exec', 'tsc'])
  // The package's own declarations must check cleanly too. Peers' declarations have errors of
  // their own under full library checking, so only diagnostics inside this package count.
  await writeFile(
    join(app, 'tsconfig.declarations.json'),
    JSON.stringify({ compilerOptions: { ...compilerOptions, skipLibCheck: false }, files })
  )
  const declarations = await runCommand(
    app,
    ['pnpm', 'exec', 'tsc', '--pretty', 'false', '-p', 'tsconfig.declarations.json'],
    { env: consumerEnv, exitCodes: [0, 1, 2] }
  )
  const diagnostics = listPackageDiagnostics(declarations, manifest.name)
  if (diagnostics.length)
    throw new Error(`The packed declarations do not compile:\n${diagnostics.join('\n')}`)
  await run(app, ['node', 'smoke.mjs'], { ...consumerEnv, NODE_ENV: 'test' })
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
  await run(runtime, ['node', 'runtime.mjs'], { ...consumerEnv, NODE_ENV: 'production' })
  removeTemporary(runtime)
  console.log(`[consumer] PASS ${profile}`)
}

try {
  const workspace = await makeTemporary('sqlite_backup_archive_')
  // Every consumer installs this one private copy, so a rebuild cannot change it mid-run.
  const archive = join(workspace, 'package.tgz')
  const suiteCandidate = process.env.SUITE_CANDIDATE_TARBALL
  assertCandidatePath(options.archive)
  await readSuiteArchives()
  if (options.archive === undefined && suiteCandidate === undefined) await packCheckout(archive)
  else await copyArchive(suiteCandidate ?? options.archive!, archive)
  const suiteSha256 = suiteCandidate ? await verifyCandidate(suiteCandidate) : undefined
  if (suiteSha256 && (await digest(archive)) !== suiteSha256)
    throw new Error('Copied candidate archive digest mismatch')
  const { files, manifest } = readArchive(archive)
  const problems = listArchiveProblems(files, manifest)
  if (problems.length) throw new Error(`The archive is not the package:\n${problems.join('\n')}`)
  for (const profile of options.profiles) await checkProfile(profile, archive, manifest)
  if (suiteSha256) {
    if (options.profiles.length !== 1)
      throw new Error('Suite evidence requires exactly one profile per invocation')
    await writeSuiteEvidence(manifest.name, manifest.version, suiteSha256, options.profiles[0])
  }
  console.log(`[consumer] Complete: ${options.profiles.join(', ')}`)
} catch (error) {
  console.error(`[consumer] FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  removeTemporary()
  releaseBuildLock()
}
