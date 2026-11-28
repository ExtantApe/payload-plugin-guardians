import { createHash, randomBytes } from 'node:crypto'

import { APIError, type Payload, type PayloadRequest } from 'payload'

import type { ID, Req, Resolved, User } from './types.js'

/** A refusal the site can show, with a stable code. */
export class GuardianError extends APIError<{ code: string }> {
  code: string
  constructor(code: string, message: string, status = 400) {
    super(message, status, { code }, true)
    this.code = code
  }
}

export const configOf = (payload: Payload): Resolved => {
  const o = payload.config.custom?.guardians as Resolved | undefined
  if (!o) throw new Error('Guardians: the plugin is not configured on this site.')
  return o
}

export const idOf = (v: unknown): ID | null => {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'object') return ((v as { id?: ID }).id ?? null) as ID | null
  return v as ID
}
export const same = (a: unknown, b: unknown) => idOf(a) !== null && String(idOf(a)) === String(idOf(b))

export const asReq = (payload: Payload, req?: Req) => ({ ...(req ?? {}), payload }) as PayloadRequest
export const sys = { overrideAccess: true, depth: 0 } as const

/** A code that's easy to read aloud and type: 12 characters, no look-alikes, grouped in fours. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const newCode = () => {
  const bytes = randomBytes(12)
  const raw = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('')
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`
}
export const normalCode = (code: unknown) => (typeof code === 'string' ? code.toUpperCase().replace(/[^A-Z0-9]/g, '') : '')
export const hashCode = (secret: string, code: string) => createHash('sha256').update(`${secret}:guardians:${normalCode(code)}`).digest('hex')

/**
 * Is this request a manager's? Only an answer of exactly `true` counts. If the site's rule throws, the answer is
 * no: the caller refuses (403 through the API, the plugin's own refusal in its functions), never a 500. If the rule
 * lost the caller's transaction (a Payload read it made failed, caught or not), this throws `TransactionLost`.
 */
export async function managerSays(payload: Payload, manage: Resolved['manage'], args: Parameters<Resolved['manage']>[0]): Promise<boolean> {
  const out = await hostCall(payload, [args.req], () => manage(args))
  if (out.ok) return out.value === true
  payload.logger.error({ err: { name: (out.error as Error)?.name }, msg: 'guardians: access.manage failed, so it counts as no' })
  return false
}

/** Is this account a minor now: yes, no, or unknown (isMinor threw, or gave something other than a boolean). */
export async function minorState(payload: Payload, user: User | null | undefined): Promise<'yes' | 'no' | 'unknown'> {
  if (!user) return 'unknown'
  try {
    const v = await configOf(payload).isMinor(user, { now: new Date() })
    return v === true ? 'yes' : v === false ? 'no' : 'unknown'
  } catch (error) {
    payload.logger.error({ err: { name: (error as Error)?.name }, msg: 'guardians: isMinor failed, so the account counts as unknown and nothing is allowed' })
    return 'unknown'
  }
}
/** For refusals that should hold when unsure: unknown counts as a minor. */
export async function minorNow(payload: Payload, user: User | null | undefined): Promise<boolean> {
  return (await minorState(payload, user)) !== 'no'
}

export async function loadUser(payload: Payload, id: ID | null, req?: Req): Promise<User | null> {
  if (id === null) return null
  const u = (await payload.findByID({ collection: configOf(payload).users as never, id, ...sys, disableErrors: true, ...(req?.transactionID ? { req: asReq(payload, req) } : {}) })) as User | null
  return u ? { ...u, collection: configOf(payload).users } : null
}

/**
 * An error's name and, when it has one that looks like a code, its code: safe to log. Never its message, which
 * can carry ids or text from the request.
 */
export function safeError(error: unknown): { name?: string; code?: string } {
  const e = error as { name?: unknown; code?: unknown } | null | undefined
  const out: { name?: string; code?: string } = {}
  if (typeof e?.name === 'string') out.name = e.name.slice(0, 40)
  if ((typeof e?.code === 'string' || typeof e?.code === 'number') && /^[A-Za-z0-9_.-]{1,40}$/.test(String(e.code))) out.code = String(e.code)
  return out
}

/**
 * An event for the site's `onEvent`. One that fails is logged (the event's type, and the error's name and code)
 * and passed over, like a notice: an audit trail that's down never blocks what the event is about, and never makes
 * a call throw after its writes are saved. If it lost the caller's transaction, this throws `TransactionLost`.
 */
export async function emit(payload: Payload, event: Parameters<NonNullable<Resolved['onEvent']>>[0]) {
  const onEvent = configOf(payload).onEvent
  if (!onEvent) return
  const out = await hostCall(payload, [event.req], () => onEvent(event))
  if (!out.ok) payload.logger.error({ event: event.type, err: safeError(out.error), msg: 'guardians: event not recorded' })
}

/**
 * A notice through the Notifications plugin when it's installed, else the site's own `onNotice`. One that fails is
 * logged (the notice's kind, and the error's name and code) and passed over, so a notifier that's down never blocks what the notice is about.
 * If it lost the caller's transaction (a Payload write or read it made with `req` failed, caught or not), this
 * throws `TransactionLost`, so nothing goes on as if the transaction were still there.
 */
export async function notice(payload: Payload, args: { to: ID; kind: string; params?: Record<string, string>; link?: string; actor?: ID | null; req?: Req }) {
  const out = await hostCall(payload, [args.req], async () => {
    const notify = payload.config.custom?.notifications?.notify as ((p: Payload, i: unknown, r?: Req) => Promise<unknown>) | undefined
    if (notify) await notify(payload, { recipient: args.to, kind: args.kind, params: args.params ?? {}, link: args.link, actor: args.actor ?? null }, args.req)
    else await configOf(payload).onNotice?.({ to: args.to, kind: args.kind, params: args.params ?? {}, link: args.link, req: args.req })
  })
  if (!out.ok) payload.logger.error({ kind: args.kind, err: safeError(out.error), msg: 'guardians: notice not sent' })
}

/** The caller's transaction was rolled back while the plugin, or a site callback it ran, was working in it. */
export class TransactionLost extends GuardianError {
  constructor() {
    super('transactionLost', 'This couldn’t be saved safely, so it wasn’t. Please try again.', 500)
  }
}

/**
 * Is the transaction `id` still open for every request in `reqs`? Payload takes the id off a request whose
 * operation failed, and the official database adapters drop a rolled-back transaction from `payload.db.sessions`,
 * which also catches a request the site copied.
 */
export function stillOpen(payload: Payload, reqs: (Req | undefined)[], id: unknown): boolean {
  for (const r of reqs) if (r && r.transactionID !== id) return false
  const sessions = (payload.db as { sessions?: Record<string, unknown> }).sessions
  if (sessions && typeof sessions === 'object' && !(id instanceof Promise) && !Object.prototype.hasOwnProperty.call(sessions, String(id))) return false
  return true
}

/**
 * Runs a site callback that was handed `reqs` (the request itself, or copies of it). If the first of them was in a
 * transaction and that transaction is gone afterwards, this throws `TransactionLost`, whether the callback threw or
 * not. Otherwise it gives the callback's answer, or its error for the caller to handle.
 */
export async function hostCall<T>(payload: Payload, reqs: (Req | undefined)[], fn: () => T | Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  const id = reqs.find((r) => r?.transactionID)?.transactionID
  let out: { ok: true; value: T } | { ok: false; error: unknown }
  try {
    out = { ok: true, value: await fn() }
  } catch (error) {
    out = { ok: false, error }
  }
  if (id && !stillOpen(payload, reqs, id)) throw new TransactionLost()
  return out
}

/**
 * `req` without its transaction, for site callbacks after writes that didn't join the caller's transaction. The
 * writes are already saved, so a callback that fails can't roll the caller's transaction back.
 */
export function apart(payload: Payload, req?: Req): PayloadRequest {
  const r = asReq(payload, req) as Partial<PayloadRequest>
  delete r.transactionID
  return r as PayloadRequest
}

/**
 * A write that lost a race inside a transaction: MongoDB's WriteConflict (code 112), or any error it labels
 * as a transient transaction error. Looked for on the error and on its causes.
 */
export function lostRace(error: unknown): boolean {
  for (let e = error as Record<string, unknown> | undefined, depth = 0; e && typeof e === 'object' && depth < 5; e = e.cause as Record<string, unknown> | undefined, depth++) {
    if (e.code === 112 || e.codeName === 'WriteConflict') return true
    const labels = (e.errorLabels ?? (e.errorLabelSet instanceof Set ? [...e.errorLabelSet] : [])) as unknown
    if (Array.isArray(labels) && labels.includes('TransientTransactionError')) return true
  }
  return false
}

/**
 * Run `fn` in a transaction, or inside the caller's. A lost race (a write conflict) is rolled back, then
 * `stillPending` is asked: if the request was decided meanwhile, the answer is `notPending` (409); if it's still
 * pending, the conflict was about something else, and the answer is `busy` (409), so the person can try again.
 */
export async function transaction<T>(payload: Payload, req: Req | undefined, fn: (req: PayloadRequest) => Promise<T>, stillPending?: () => Promise<boolean>): Promise<T> {
  const base = asReq(payload, req)
  if (base.transactionID) {
    const id = base.transactionID
    const out = await fn(base)
    if (!stillOpen(payload, [base], id)) throw new TransactionLost()
    return out
  }
  const id = (await payload.db.beginTransaction?.()) ?? undefined
  // Approving applies a change and records the decision together, or not at all: without transactions, refuse.
  if (!id) throw new GuardianError('noTransactions', 'Guardians needs database transactions (a MongoDB replica set) to apply decisions safely.', 500)
  const r = { ...base, transactionID: id } as PayloadRequest
  try {
    const out = await fn(r)
    // Something rolled it back without saying so: committing now would report nothing saved as done.
    if (!stillOpen(payload, [r], id)) throw new TransactionLost()
    await payload.db.commitTransaction(id)
    return out
  } catch (error) {
    if (id) await payload.db.rollbackTransaction(id).catch(() => undefined)
    if (lostRace(error)) {
      let pending = false
      try {
        pending = stillPending ? await stillPending() : false
      } catch {
        pending = false
      }
      if (pending) throw new GuardianError('busy', 'That didn’t go through. Please try again.', 409)
      throw new GuardianError('notPending', 'This has already been decided.', 409)
    }
    throw error
  }
}

export const HOUR = 60 * 60 * 1000
export const DAY = 24 * HOUR
