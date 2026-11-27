import type { CollectionAfterChangeHook, CollectionBeforeChangeHook, CollectionBeforeDeleteHook, CollectionBeforeOperationHook, CollectionSlug, Payload } from 'payload'

import type { ID, Req, User } from './types.js'
import { configOf, GuardianError, hostCall, idOf, loadUser, minorState, same, TransactionLost } from './util.js'

/** Set by the plugin while applying an approved suggestion as the minor. */
export const APPLYING = Symbol.for('guardians.applying')

/**
 * The caller's transaction, for a read made straight through the database adapter. A Payload operation that fails
 * rolls back the transaction it joined, even if the error is then caught; an adapter read doesn't, and runs no hooks.
 */
const joined = (req?: Req) => (req?.transactionID ? { req: { transactionID: req.transactionID } as never } : {})

/** An active link with `guardian` guarding `minor`, read inside the caller's transaction when there is one. */
export async function activeLink(payload: Payload, guardian: ID, minor: ID, req?: Req): Promise<boolean> {
  const o = configOf(payload)
  const { totalDocs } = await payload.db.count({
    collection: o.guardianships as CollectionSlug,
    where: { and: [{ guardian: { equals: guardian } }, { minor: { equals: minor } }, { status: { equals: 'active' } }] },
    ...joined(req),
  })
  return totalDocs > 0
}

/**
 * May `actor` act for `target`? `self` for one's own account; `guardian` for an active link while the target is
 * still a minor and the actor isn't. Anything else, or any error, is no. Hats links (one person's own accounts) are
 * the site's own check.
 */
export async function canActAs(payload: Payload, args: { actor: ID | null | undefined; target: ID | null | undefined; req?: Req }): Promise<{ allowed: boolean; via?: 'self' | 'guardian' }> {
  try {
    const actor = idOf(args.actor)
    const target = idOf(args.target)
    if (actor === null || target === null) return { allowed: false }
    if (same(actor, target)) return { allowed: true, via: 'self' }
    if (!(await activeLink(payload, actor, target, args.req))) return { allowed: false }
    const [a, t] = await Promise.all([loadUser(payload, actor), loadUser(payload, target)])
    // Both must be known: the actor an adult, the target a minor. Unknown on either side is no.
    if (!a || !t || (await minorState(payload, a)) !== 'no' || (await minorState(payload, t)) !== 'yes') return { allowed: false }
    return { allowed: true, via: 'guardian' }
  } catch (error) {
    payload.logger.error({ err: { name: (error as Error)?.name }, msg: 'guardians: canActAs failed, so it said no' })
    return { allowed: false }
  }
}

/** A space, or an invisible, format or control character (U+200B, say), at either end of an id. */
const UNSEEN_END = /^[\s\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]|[\s\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]$/u
/** An id in a form that can name someone: text with nothing unseen at its ends, or a finite number other than 0. */
const canName = (id: unknown) => (typeof id === 'string' && id !== '' && !UNSEEN_END.test(id)) || (typeof id === 'number' && Number.isFinite(id) && id !== 0)

/** `actingFor` answered, but not with an actor who has an account here: who is acting is unknown. */
export class UnknownActor extends Error {}

/** Is there an account with exactly this id? A trashed one doesn't count. */
async function isAccount(payload: Payload, id: ID, req: Req): Promise<boolean> {
  const users = configOf(payload).users as CollectionSlug
  const trash = payload.collections[users]?.config.trash
  let account: { id: ID } | null
  try {
    account = await payload.db.findOne<{ id: ID }>({
      collection: users,
      where: { and: [{ id: { equals: id } }, ...(trash ? [{ deletedAt: { exists: false } }] : [])] },
      ...joined(req),
    })
  } catch (error) {
    // A value the adapter can't read as an id is nobody's. It's turned down before any query is sent.
    if ((error as Error)?.name === 'CastError') return false
    throw error
  }
  // The account found must have exactly this id, not one the database read it as.
  return Boolean(account) && String(account!.id) === String(id)
}

/**
 * The site's `actingFor` answer for `req`. Only null or undefined means nobody is acting for anyone (null here). Any
 * other answer must name the actor, by id or as a record with an id, and the actor must be an account in the users
 * collection, read inside the caller's transaction when there is one. Otherwise, or if that read fails, who is acting
 * is unknown: this throws, as it does when `actingFor` throws. The read can't roll the transaction back. If
 * `actingFor` lost the caller's transaction (a Payload read it made failed, caught or not), this throws
 * `TransactionLost`, and so does every caller.
 */
export async function actingNow(payload: Payload, req: Req): Promise<{ actor: ID; target: ID } | null> {
  const out = await hostCall(payload, [req], () => configOf(payload).actingFor(req))
  if (!out.ok) throw out.error
  const acting: unknown = out.value
  if (acting === null || acting === undefined) return null
  const { actor, target } = acting as { actor?: unknown; target: ID }
  const id = idOf(actor)
  if (!canName(id)) throw new UnknownActor('Guardians: actingFor named no actor.')
  if (!(await isAccount(payload, id!, req))) throw new UnknownActor('Guardians: actingFor named an actor who isn’t an account here.')
  return { actor: id!, target }
}

/**
 * Who is writing: the person a site's switcher says is acting, else (only when it answers null or undefined) the
 * signed-in account, else null (nobody signed in). If who is acting is unknown, this throws, so the caller refuses.
 */
async function writer(req: Req, payload: Payload = req.payload!): Promise<ID | null> {
  const o = configOf(payload)
  const acting = await actingNow(payload, req)
  if (acting) return acting.actor
  const u = req.user as User | null | undefined
  return u && u.collection === o.users ? idOf(u.id) : null
}

/**
 * A decision on someone's own account needs their own session: the person really acting on `req` must be `user`,
 * with nobody else acting for them. Refused with `refusal` (each function's not-found answer, so nothing is learned)
 * when someone else is acting for them, when `req` is missing or nobody is signed in on it, when it's another
 * person's session, or when who is acting can't be told. Called before anything is read for or written.
 */
export async function ownSession(payload: Payload, req: Req | undefined, user: User | null | undefined, refusal: () => Error): Promise<void> {
  let ok = false
  try {
    const o = configOf(payload)
    const id = idOf(user?.id)
    // The account given must be one of the site's users, as far as it says.
    const fromUsers = user?.collection === undefined || user.collection === o.users
    ok = Boolean(req && id !== null && fromUsers && same(await writer(req, payload), id))
  } catch (error) {
    if (error instanceof TransactionLost) throw error
    payload.logger.error({ err: { name: (error as Error)?.name }, msg: 'guardians: couldn’t tell who is acting, so it said no' })
    ok = false
  }
  if (!ok) throw refusal()
}

/**
 * The kid always decides, in code: a guardian's direct write to a linked minor's records is refused, whether they switched into the
 * kid's account or wrote from their own. Changes go through `suggest`, and the kid decides. A write the plugin
 * makes while applying an approved suggestion runs as the kid, so it isn't stopped. Code with no signed-in person
 * (the site's own jobs) isn't a guardian and isn't stopped. If the check can't decide, the write is refused.
 */
async function refuseGuardianWrite(req: Req, owners: unknown[]) {
  if ((req.context as Record<symbol, unknown> | undefined)?.[APPLYING]) return
  const payload = req.payload!
  let who: ID | null
  try {
    who = await writer(req)
  } catch (error) {
    if (error instanceof TransactionLost) throw error
    throw new GuardianError('suggestionRequired', 'This change can’t be checked right now, so it wasn’t saved.', 403)
  }
  if (who === null) return
  for (const owner of owners) {
    if (owner === null || owner === undefined || owner === '') continue
    const id = typeof owner === 'string' || typeof owner === 'number' || (typeof owner === 'object' && !Array.isArray(owner) && 'id' in (owner as object)) ? idOf(owner) : null
    // An owner we can't read (an array, an odd shape) is refused, not skipped.
    if (id === null) throw new GuardianError('suggestionRequired', 'This change can’t be checked, so it wasn’t saved.', 403)
    if (same(id, who)) continue
    let linked = true
    try {
      linked = await activeLink(payload, who, id, req)
    } catch {
      linked = true // can't tell: refuse
    }
    if (linked) throw new GuardianError('suggestionRequired', 'Changes to your kid’s records go to them as suggestions. They decide.', 403)
  }
}

export const guardBeforeChange =
  (ownerField: string): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, req }) => {
    await refuseGuardianWrite(req, [originalDoc?.[ownerField], data?.[ownerField]])
    return data
  }

/**
 * Checked again after the write, inside its transaction, against the record as saved: a later hook (the site's,
 * or a field's) that fills in the owner can't slip a guardian's write past the check. Throwing rolls it back.
 */
export const guardAfterChange =
  (ownerField: string): CollectionAfterChangeHook =>
  async ({ doc, previousDoc, req }) => {
    await refuseGuardianWrite(req, [previousDoc?.[ownerField], doc?.[ownerField]])
    return doc
  }

export const guardBeforeDelete =
  (collection: string, ownerField: string): CollectionBeforeDeleteHook =>
  async ({ id, req }) => {
    const doc = (await req.payload.findByID({ collection: collection as CollectionSlug, id, depth: 0, overrideAccess: true, disableErrors: true, req })) as Record<string, unknown> | null
    await refuseGuardianWrite(req, [doc?.[ownerField]])
  }

/**
 * A bulk update (by `where`) on a minor's records, from anyone who is an active guardian, is refused outright.
 * Payload doesn't roll back one document of a bulk update when a later check fails, and hooks the plugin can't see
 * (a hook on another field, or another plugin's) could move a record to the kid after the last check. Single
 * updates are checked before and after, inside their transaction; deletes are checked before anything goes.
 */
export const guardBulkUpdate: CollectionBeforeOperationHook = async ({ operation, args, req }) => {
  if (operation !== 'update' || (args as { id?: unknown })?.id !== undefined) return args
  if ((req.context as Record<symbol, unknown> | undefined)?.[APPLYING]) return args
  const o = configOf(req.payload)
  let who: ID | null
  let guarding = true
  try {
    who = await writer(req)
    if (who === null) return args
    const { totalDocs } = await req.payload.count({ collection: o.guardianships as CollectionSlug, where: { and: [{ guardian: { equals: who } }, { status: { equals: 'active' } }] }, overrideAccess: true })
    guarding = totalDocs > 0
  } catch (error) {
    if (error instanceof TransactionLost) throw error
    guarding = true // can't tell: refuse
  }
  if (guarding) throw new GuardianError('suggestionRequired', 'Guardians change records one at a time, so each change can be checked. Bulk updates aren’t allowed here.', 403)
  return args
}
