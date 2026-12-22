import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import {
  executedTests,
  planChangedChecks,
  type ChangedFile,
  type PlannedCheckStep,
} from '../../bin/check_changed_plan.ts'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const makeChangedFiles = (...paths: string[]): ChangedFile[] =>
  paths.map((path) => ({ path, deleted: false }))

function readPlannedCommands(plan: PlannedCheckStep[]): Record<string, string[]> {
  return Object.fromEntries(
    plan.flatMap((step) => ('command' in step ? [[step.label, step.command]] : []))
  )
}

test('a changed spec runs on its own and requires executed tests', ({ assert }) => {
  const plan = planChangedChecks(makeChangedFiles('tests/create.spec.ts'))
  const tests = plan.find((step) => step.label === 'tests')

  assert.deepEqual(Object.keys(readPlannedCommands(plan)), ['format', 'lint', 'typecheck', 'tests'])
  assert.deepInclude(tests, {
    command: ['pnpm', 'quick:test', '--files=tests/create.spec.ts'],
    countsTests: true,
    requiresTests: true,
  })
})

test('package source and manifests run the suite and build', ({ assert }) => {
  for (const path of ['src/create.ts', 'package.json', 'pnpm-lock.yaml']) {
    const commands = readPlannedCommands(
      planChangedChecks(makeChangedFiles(path, 'tests/create.spec.ts'))
    )
    assert.deepEqual(commands.tests, ['pnpm', 'quick:test'], path)
    assert.deepEqual(commands.build, ['pnpm', 'build'], path)
  }
})

test('files the specs read run the full suite without building the package', ({ assert }) => {
  for (const path of [
    'tests/helpers.ts',
    'tests/helpers/child.ts',
    'CHANGELOG.md',
    'user-stories/README.md',
    '.github/workflows/checks.yml',
  ]) {
    const commands = readPlannedCommands(planChangedChecks(makeChangedFiles(path)))
    assert.deepEqual(commands.tests, ['pnpm', 'quick:test'], path)
    assert.notProperty(commands, 'build', path)
  }
})

test('built-export specs run after a build with TEST_BUILT_EXPORTS, never on their own', ({
  assert,
}) => {
  for (const path of ['tests/package_exports.spec.ts', 'tests/package_files.spec.ts']) {
    const plan = planChangedChecks(makeChangedFiles(path))
    const commands = readPlannedCommands(plan)
    assert.deepEqual(Object.keys(commands), [
      'format',
      'lint',
      'typecheck',
      'build',
      'built exports',
    ])
    assert.deepInclude(plan, { label: 'tests', skip: 'the changed specs run under built exports' })
    assert.deepInclude(plan.at(-1), {
      command: ['pnpm', 'test:built-exports'],
      countsTests: true,
      requiresTests: true,
    })
    assert.deepInclude(planChangedChecks(makeChangedFiles(path), { static: true }), {
      label: 'built exports',
      skip: '--static leaves out pnpm test:built-exports',
    })
  }
  assert.deepEqual(
    readPlannedCommands(
      planChangedChecks(makeChangedFiles('tests/package_exports.spec.ts', 'tests/create.spec.ts'))
    ).tests,
    ['pnpm', 'quick:test', '--files=tests/create.spec.ts']
  )
})

test('package source checks the built exports after the build', ({ assert }) => {
  const labels = planChangedChecks(makeChangedFiles('src/create.ts')).map(({ label }) => label)
  assert.deepEqual(labels.slice(-2), ['build', 'built exports'])
  assert.notProperty(
    readPlannedCommands(planChangedChecks(makeChangedFiles('README.md'))),
    'built exports'
  )
})

test('lockfile and workspace changes run lint and typecheck', ({ assert }) => {
  for (const path of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    assert.properties(
      readPlannedCommands(planChangedChecks(makeChangedFiles(path))),
      ['lint', 'typecheck'],
      path
    )
  }
})

test('docs inputs select source checking and a site build', ({ assert }) => {
  for (const path of [
    '.github/CONTRIBUTING.md',
    'docs/guide/getting-started.md',
    'docs/.vitepress/navigation.ts',
    'bin/docs_check.ts',
    'index.ts',
    'typedoc.json',
    'tsconfig.json',
    'pnpm-workspace.yaml',
    'patches/typedoc@0.28.20.patch',
    '.github/workflows/docs.yml',
  ]) {
    const commands = readPlannedCommands(planChangedChecks(makeChangedFiles(path)))
    assert.deepEqual(commands['docs check'], ['pnpm', 'docs:check'], path)
    assert.deepEqual(commands['docs build'], ['pnpm', 'docs:build'], path)
  }
  const commands = readPlannedCommands(
    planChangedChecks(makeChangedFiles('docs/guide/getting-started.md'))
  )
  assert.notProperty(commands, 'build')
})

test('deleted documentation inputs select docs checks even under --static', ({ assert }) => {
  for (const path of ['.github/CONTRIBUTING.md', 'typedoc.json']) {
    const changes = [{ path, deleted: true }]
    const commands = readPlannedCommands(planChangedChecks(changes))
    assert.deepEqual(commands['docs check'], ['pnpm', 'docs:check'], path)
    assert.deepEqual(commands['docs build'], ['pnpm', 'docs:build'], path)
    assert.notProperty(commands, 'format', path)

    const staticPlan = planChangedChecks(changes, { static: true })
    assert.deepEqual(readPlannedCommands(staticPlan)['docs check'], ['pnpm', 'docs:check'], path)
    assert.deepInclude(
      staticPlan,
      { label: 'docs build', skip: '--static leaves out pnpm docs:build' },
      path
    )
  }
})

test('deleted files select checks but are never passed to tools', ({ assert }) => {
  const commands = readPlannedCommands(
    planChangedChecks([
      { path: 'src/old_module.ts', deleted: true },
      { path: 'tests/old_module.spec.ts', deleted: true },
    ])
  )

  assert.notProperty(commands, 'format')
  assert.deepEqual(commands.typecheck, ['pnpm', 'typecheck'])
  assert.deepEqual(commands.tests, ['pnpm', 'quick:test'])
  assert.notInclude(commands.lint.join(' '), 'old_module')
  assert.deepEqual(
    readPlannedCommands(planChangedChecks([{ path: 'tests/old_module.spec.ts', deleted: true }]))
      .tests,
    ['pnpm', 'quick:test']
  )
})

test('formats only existing files and leaves the lockfile to pnpm', ({ assert }) => {
  const commands = readPlannedCommands(
    planChangedChecks(makeChangedFiles('README.md', 'pnpm-lock.yaml'))
  )

  assert.deepEqual(commands.format.slice(-1), ['README.md'])
  assert.include(commands.format, '--ignore-unknown')
  assert.include(commands.format, '--no-error-on-unmatched-pattern')
})

test('formatter configuration checks the whole tree', ({ assert }) => {
  for (const path of ['.prettierignore', '.editorconfig', 'package.json'])
    assert.deepEqual(
      readPlannedCommands(planChangedChecks(makeChangedFiles(path))).format,
      ['pnpm', 'format:check'],
      path
    )
})

test('lint allows no warnings and skips files ESLint ignores', async ({ assert }) => {
  assert.deepEqual(
    readPlannedCommands(planChangedChecks(makeChangedFiles('commands/db_backup.ts'))).lint,
    ['pnpm', 'lint']
  )
  // The repository's own lint script carries the zero-warning limit for every caller.
  const manifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'))
  assert.include(manifest.scripts.lint, '--max-warnings 0')
  assert.notProperty(
    readPlannedCommands(planChangedChecks(makeChangedFiles('stubs/main.ts'))),
    'lint'
  )
})

test('--static names each selected suite in a skip line instead of running it', ({ assert }) => {
  const plan = planChangedChecks(makeChangedFiles('src/create.ts', 'package.json', 'README.md'), {
    static: true,
  })

  assert.deepEqual(Object.keys(readPlannedCommands(plan)), [
    'format',
    'lint',
    'typecheck',
    'docs check',
  ])
  for (const [label, skip] of [
    ['docs build', '--static leaves out pnpm docs:build'],
    ['test suite', '--static leaves out pnpm quick:test'],
    ['build', '--static leaves out pnpm build'],
    ['built exports', '--static leaves out pnpm test:built-exports'],
  ])
    assert.deepInclude(plan, { label, skip })
})

test('--static still runs the changed specs on their own', ({ assert }) => {
  const plan = planChangedChecks(makeChangedFiles('src/create.ts', 'tests/create.spec.ts'), {
    static: true,
  })

  assert.deepEqual(readPlannedCommands(plan).tests, [
    'pnpm',
    'quick:test',
    '--files=tests/create.spec.ts',
  ])
  assert.deepInclude(plan, { label: 'test suite', skip: '--static leaves out pnpm quick:test' })
  assert.deepInclude(planChangedChecks(makeChangedFiles('src/create.ts'), { static: true }), {
    label: 'tests',
    skip: 'no test files changed',
  })
})

test('--static plans a spec-only change exactly as the default does', ({ assert }) => {
  assert.deepEqual(
    planChangedChecks(makeChangedFiles('tests/create.spec.ts'), { static: true }),
    planChangedChecks(makeChangedFiles('tests/create.spec.ts'))
  )
})

test('counts executed tests from the Japa summary', ({ assert }) => {
  assert.equal(executedTests('\u001b[2mTests\u001b[22m  335 passed, 2 skipped (337)'), 335)
  assert.equal(executedTests('Tests  14 passed, 1 failed (15)'), 15)
  assert.equal(executedTests('Tests  1 regression (1)'), 1)
  assert.equal(executedTests('Tests  2 passed, 1 regression, 3 skipped (6)'), 3)
  assert.equal(executedTests(' NO TESTS EXECUTED '), 0)
})

test('the package script runs the check:changed entry point', async ({ assert }) => {
  const scripts = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')).scripts

  assert.equal(
    scripts['check:changed'],
    'node --import=@poppinss/ts-exec --enable-source-maps bin/check_changed.ts'
  )
})
