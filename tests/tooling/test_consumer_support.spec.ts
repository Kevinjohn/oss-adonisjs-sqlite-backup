import { test } from '@japa/runner'
import {
  ConsumerUsageError,
  parseConsumerOptions,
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
