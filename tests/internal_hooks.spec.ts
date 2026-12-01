import { test } from '@japa/runner'
import { InternalHooks } from '../src/internal_hooks.ts'

test('disposes nested hooks independently and restores the outer hook after a throw', ({
  assert,
}) => {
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
})
