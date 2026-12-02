import { join } from 'node:path'
import { createBundle } from '../src/bundles.ts'
import { createTemporaryRoot, makeLiveDatabase, prepared } from './helpers.ts'
import { testWithHooks } from './helpers.ts'
import { test } from '@japa/runner'
import { InternalHooks } from '../src/internal_hooks.ts'

testWithHooks(
  'disposes nested hooks independently and restores the outer hook after a throw',
  ({ assert }) => {
    const wayne = () => {}
    const kent = () => {}
    using outer = new InternalHooks()
    outer.onStep(wayne)
    using sync = new InternalHooks()
    sync.onDurability(kent)
    const interrupted = new Error('Diana Prince interrupted the callback')

    assert.throws(() => {
      using inner = new InternalHooks()
      inner.onStep(kent)
      assert.strictEqual(InternalHooks.step, kent)
      assert.strictEqual(InternalHooks.durability, kent)
      throw interrupted
    }, /Diana Prince interrupted/)
    assert.strictEqual(InternalHooks.step, wayne)

    using inner = new InternalHooks()

    inner.onStep(kent)
    outer[Symbol.dispose]()
    outer[Symbol.dispose]()
    assert.strictEqual(InternalHooks.step, kent)
    sync[Symbol.dispose]()
    assert.isUndefined(InternalHooks.durability)
    assert.throws(() => outer.onStep(wayne), /disposed SQLite backup test scope/)
  }
)

test('requires a hook registry before registering a scope', ({ assert }) => {
  assert.throws(() => new InternalHooks(), /within InternalHooks.run/)
  assert.isUndefined(InternalHooks.step)
  assert.isUndefined(InternalHooks.durability)
})

test('keeps overlapping backup hooks in their own async runs', async ({ assert }) => {
  const { root, cleanup } = createTemporaryRoot()
  const enteredSecond = Promise.withResolvers<void>()
  const finishedFirst = Promise.withResolvers<void>()
  const firstSeen: string[] = []
  const secondSeen: string[] = []
  try {
    const livePath = join(root, 'raven.db')
    makeLiveDatabase(livePath).close()
    const wayne = prepared({ livePath, directory: join(root, 'wayne') })
    const kent = prepared({ livePath, directory: join(root, 'kent') })

    const first = InternalHooks.run(async () => {
      using hooks = new InternalHooks()
      hooks.onStep((step, detail) => {
        if (step === 'create:naming') firstSeen.push(detail)
      })
      await enteredSecond.promise
      await createBundle(wayne)
    }).finally(() => finishedFirst.resolve())

    const second = InternalHooks.run(async () => {
      using hooks = new InternalHooks()
      hooks.onStep((step, detail) => {
        if (step === 'create:naming') secondSeen.push(detail)
      })
      enteredSecond.resolve()
      await finishedFirst.promise
      await createBundle(kent)
    })

    const results = await Promise.allSettled([first, second])
    assert.deepEqual(
      results.map(({ status }) => status),
      ['fulfilled', 'fulfilled']
    )
    assert.deepEqual(firstSeen, [wayne.directory])
    assert.deepEqual(secondSeen, [kent.directory])
    assert.isUndefined(InternalHooks.step)
  } finally {
    cleanup()
  }
})
