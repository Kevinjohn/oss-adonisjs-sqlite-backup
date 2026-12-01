import { AsyncLocalStorage } from 'node:async_hooks'
import { RuntimeException } from '@adonisjs/core/exceptions'

/**
 * Test seam. Not exported from index.ts or the package exports map, so consumers cannot reach it.
 * Crash and race tests register `step` to act at a named point; fsync tests register
 * `durability` to record fsyncs and durable writes in order.
 */
export type HookStep =
  | 'create:copying'
  | 'create:cleanup'
  | 'list:ready'
  | 'create:copied'
  | 'create:checked'
  | 'create:manifest'
  | 'prune:unpublished'
  | 'list:read'
  | 'verify:selected'
  | 'create:naming'
  | 'verify:listed'
  | 'lock:damaged'
  | 'restore:checked'
  | 'restore:copied'

type StepHandler = (step: HookStep, detail: string) => void
type DurabilityHandler = (event: 'sync' | 'write', path: string) => void
type HookHandlers = { step?: StepHandler; durability?: DurabilityHandler }
type HookScope =
  { state: 'active'; handlers: HookHandlers; scopes: HookHandlers[] } | { state: 'disposed' }

/** Temporary hook registrations; use `using` to remove them even when a test throws. */
export class InternalHooks implements Disposable {
  static readonly #scopes = new AsyncLocalStorage<HookHandlers[]>()
  #scope: HookScope

  /** Run work with its own registrations across synchronous calls and awaits. */
  static run<Result>(work: () => Result): Result {
    return this.#scopes.run([], work)
  }

  constructor() {
    const scopes = InternalHooks.#scopes.getStore()
    if (!scopes) {
      throw new RuntimeException('Run SQLite backup test hooks within InternalHooks.run')
    }
    const handlers = {}
    this.#scope = { state: 'active', handlers, scopes }
    scopes.push(handlers)
  }

  static get step(): StepHandler | undefined {
    return this.#scopes.getStore()?.findLast((scope) => scope.step !== undefined)?.step
  }

  static get durability(): DurabilityHandler | undefined {
    return this.#scopes.getStore()?.findLast((scope) => scope.durability !== undefined)?.durability
  }

  onStep(handler: StepHandler): void {
    this.#requireActive().step = handler
  }

  onDurability(handler: DurabilityHandler): void {
    this.#requireActive().durability = handler
  }

  #requireActive(): HookHandlers {
    if (this.#scope.state === 'disposed') {
      throw new RuntimeException('Cannot register a hook in a disposed SQLite backup test scope')
    }
    return this.#scope.handlers
  }

  [Symbol.dispose](): void {
    if (this.#scope.state === 'disposed') return
    const { handlers, scopes } = this.#scope
    scopes.splice(scopes.indexOf(handlers), 1)
    this.#scope = { state: 'disposed' }
  }
}
