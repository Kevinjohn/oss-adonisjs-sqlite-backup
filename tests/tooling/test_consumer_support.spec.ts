import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '@japa/runner'
import {
  acquireLock,
  ConsumerUsageError,
  listPackageDiagnostics,
  parseConsumerOptions,
  releaseLock,
  resolveTemporaryParent,
  runCommand,
  resolveLatestVersion,
  resolvePeerFloor,
} from '../../bin/test_consumer_support.ts'

test('consumer options default to both profiles and accept one profile or an archive', ({
  assert,
}) => {
  assert.deepEqual(parseConsumerOptions([]), { profiles: ['floor', 'latest'], archive: undefined })
  assert.deepEqual(parseConsumerOptions(['--profile=floor']).profiles, ['floor'])
  assert.deepEqual(parseConsumerOptions(['--profile=latest']).profiles, ['latest'])
  assert.deepEqual(parseConsumerOptions(['--profile=all', '--package=tmp/a.tgz']), {
    profiles: ['floor', 'latest'],
    archive: 'tmp/a.tgz',
  })
})

test('consumer options refuse unknown, malformed and repeated arguments', ({ assert }) => {
  for (const args of [
    ['--profile=pg'],
    ['--database=sqlite'],
    ['--profile'],
    ['--profile='],
    ['profile=floor'],
    ['--profile', 'floor'],
    ['--profile=floor', '--profile=latest'],
    ['--package=a.tgz', '--package=a.tgz'],
  ])
    assert.throws(() => parseConsumerOptions(args), ConsumerUsageError, /./, args.join(' '))
})

test('a peer floor is the lowest caret alternative', ({ assert }) => {
  assert.equal(resolvePeerFloor('core', '^7.0.0'), '7.0.0')
  assert.equal(resolvePeerFloor('typescript', '^6.0.3 || ^5.9.3'), '5.9.3')
  for (const range of ['>=7.0.0', '~7.0.0', '^7', '7.0.0', '^7.0.0-next.1', '*'])
    assert.throws(() => resolvePeerFloor('core', range), /only \^x\.y\.z peer ranges/)
})

test('the latest peer is the greatest stable version inside the range', ({ assert }) => {
  const published = ['5.9.2', '5.9.3', '5.10.0', '6.0.0', '6.0.3', '6.1.0-beta', '7.0.0', 7]
  assert.equal(resolveLatestVersion('typescript', '^5.9.3', published), '5.10.0')
  assert.equal(resolveLatestVersion('typescript', '^5.9.3 || ^6.0.3', published), '6.0.3')
  assert.equal(resolveLatestVersion('zero', '^0.2.0', ['0.2.0', '0.2.5', '0.3.0']), '0.2.5')
  assert.equal(resolveLatestVersion('zero', '^0.0.3', ['0.0.3', '0.0.4']), '0.0.3')
  assert.throws(
    () => resolveLatestVersion('typescript', '^8.0.0', published),
    /no stable version for "\^8\.0\.0"/
  )
  assert.throws(() => resolveLatestVersion('typescript', '^5.9.3', '6.0.3'), /no version list/)
})

test('a command returns its stdout without its stderr', async ({ assert }) => {
  const script = "process.stdout.write('out'); process.stderr.write('warn')"
  const stdout = await runCommand(process.cwd(), [process.execPath, '-e', script], {
    env: process.env,
  })
  assert.equal(stdout, 'out')
  await assert.rejects(
    () =>
      runCommand(process.cwd(), [process.execPath, '-e', `${script}; process.exit(3)`], {
        env: process.env,
      }),
    /failed \(3\)\noutwarn/
  )
  assert.equal(
    await runCommand(process.cwd(), [process.execPath, '-e', 'process.exit(2)'], {
      env: process.env,
      exitCodes: [0, 2],
    }),
    ''
  )
})

test('a timed-out command fails even when its group leader exited zero', async ({ assert }) => {
  // The background sleep keeps the output pipe open after the shell exits zero.
  await assert.rejects(
    () =>
      runCommand(process.cwd(), ['sh', '-c', 'sleep 30 & exit 0'], {
        env: process.env,
        timeoutMs: 300,
      }),
    /timed out after 300ms/
  )
}).timeout(10_000)

test('temporary directories avoid parents with node_modules above them', async ({
  assert,
  cleanup,
}) => {
  const base = await mkdtemp(join(tmpdir(), 'sqlite_backup_parent_'))
  cleanup(() => rm(base, { recursive: true, force: true }))
  await mkdir(join(base, 'checkout', 'node_modules'), { recursive: true })
  await mkdir(join(base, 'checkout', 'tmp'))
  await mkdir(join(base, 'clean'))
  const inside = join(base, 'checkout', 'tmp')
  assert.equal(resolveTemporaryParent([inside, join(base, 'clean')]), join(base, 'clean'))
  assert.throws(() => resolveTemporaryParent([inside]), /set TMPDIR elsewhere/)
})

test('only diagnostics inside the package count', ({ assert }) => {
  const output = [
    'node_modules/.pnpm/core/node_modules/@adonisjs/core/build/a.d.ts(1,2): error TS2307: x',
    'node_modules/.pnpm/pkg/node_modules/@kevinjohn/adonisjs-sqlite-backup/build/commands/main.d.ts(1,27): error TS2305: y',
    'node_modules/@kevinjohn/adonisjs-sqlite-backup/build/index.d.ts(2,1): error TS2307: w',
    'node_modules/@kevinjohn/adonisjs-sqlite-backup-extra/build/index.d.ts(2,1): error TS2307: v',
    'smoke.ts(3,1): error TS2322: z',
  ].join('\n')
  assert.deepEqual(listPackageDiagnostics(output, '@kevinjohn/adonisjs-sqlite-backup'), [
    'node_modules/.pnpm/pkg/node_modules/@kevinjohn/adonisjs-sqlite-backup/build/commands/main.d.ts(1,27): error TS2305: y',
    'node_modules/@kevinjohn/adonisjs-sqlite-backup/build/index.d.ts(2,1): error TS2307: w',
  ])
})

test('the build lock records its owner and refuses a live one', async ({ assert, cleanup }) => {
  const directory = await mkdtemp(join(tmpdir(), 'sqlite_backup_lock_'))
  cleanup(() => rm(directory, { recursive: true, force: true }))
  const lock = join(directory, 'consumer-build.lock')

  acquireLock(lock)
  assert.equal(await readFile(lock, 'utf8'), String(process.pid))
  assert.throws(
    () => acquireLock(lock),
    `wait for it, or delete ${lock} if PID ${process.pid} is not a consumer run`
  )
  releaseLock(lock)
  assert.deepEqual(await readdir(directory), [])

  await writeFile(lock, String(process.ppid))
  releaseLock(lock)
  assert.equal(await readFile(lock, 'utf8'), String(process.ppid), 'another owner keeps its lock')
})

test('a lock left by an exited run is claimed without leftovers', async ({ assert, cleanup }) => {
  const directory = await mkdtemp(join(tmpdir(), 'sqlite_backup_lock_'))
  cleanup(() => rm(directory, { recursive: true, force: true }))
  const lock = join(directory, 'consumer-build.lock')
  const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  })
  await writeFile(lock, exited.stdout)

  acquireLock(lock)
  assert.equal(await readFile(lock, 'utf8'), String(process.pid))
  assert.deepEqual(await readdir(directory), ['consumer-build.lock'])
  releaseLock(lock)
})
