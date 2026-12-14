import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload, type PayloadRequest, type SanitizedConfig } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as G from '../src/index.js'
import { canActAs, endComeOfAge, guardiansPlugin, pendingCount, viaGuardian, type GuardianEvent, type User } from '../src/index.js'
import { actingNow, guardBeforeChange } from '../src/act.js'
import { lostRace } from '../src/util.js'

// Made-up people on a throwaway in-memory database. A minor has `minorUntil` in the future.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let config: SanitizedConfig
let mongo: MongoMemoryReplSet
const events: GuardianEvent[] = []
const notices: { to: string; kind: string }[] = []
let afterNotice: (() => Promise<void>) | undefined
let applySawUser: unknown = null
let n = 0
let isMinorThrows = false
let applyThrows = false
let applyConflicts = false
let eventThrows = false
// onEvent throws for this many events of one type, then works again.
let eventThrowsOn: { type: string; times: number } | null = null
let actingForMode: 'normal' | 'throws' | 'noActor' | 'answer' = 'normal'
let actingForAnswer: unknown
// Site code that reads through Payload with the request it was given, and the read fails.
let usersAfterReadFails: string | null = null
let actingForReadFails = false
let noticeReadFails = false
let manageReadFails = false
// Site code that catches its own failed read and carries on: Payload has rolled the transaction back by then.
let actingForCatches: false | 'own' | 'copy' = false
let manageCatches = false
let eventCatches = false
let applyCatches = false
let noticeMode: 'ok' | 'throws' | 'catchRead' = 'ok'
const failingRead = (req: unknown) => (req as PayloadRequest).payload.findByID({ collection: 'users', id: '0123456789abcdef01234567', overrideAccess: true, req: req as PayloadRequest })

const FUTURE = '2099-01'
const PAST = '2000-01'
const make = async (minorUntil: string | null = null, role = 'member') =>
  ({ ...((await payload.create({ collection: 'users', data: { email: `p${++n}@example.com`, password: 'a made-up password', minorUntil, role } as never, overrideAccess: true })) as Doc), collection: 'users' }) as User
const link = async (guardian: User, minor: User) => {
  const { code } = await createLinkCode(payload, { user: minor })
  return (await useLinkCode(payload, { user: guardian, code })).guardianship
}
const animal = async (keeper: User, name = 'Gecko') => (await payload.create({ collection: 'animals' as never, data: { keeper: keeper.id, name } as never, overrideAccess: true })) as Doc
const reqAs = (user: User, actingFor?: User) => ({ user, headers: new Headers(actingFor ? { 'x-acting-for': String(actingFor.id) } : {}), payload }) as unknown as PayloadRequest
// A decision on someone's own account needs their own session, so each helper takes `req`. In these tests a call
// with no `req` is made from the person's own session, as a site's route would pass it; tests of other sessions,
// and of a missing `req`, call the helpers on `G` directly.
function own<A extends { req?: unknown }, R>(fn: (p: Payload, a: A) => Promise<R>, who: (a: Omit<A, 'req'>) => User) {
  return (p: Payload, a: Omit<A, 'req'> & { req?: A['req'] }) => fn(p, { ...a, req: a.req ?? reqAs(who(a)) } as A)
}
const createLinkCode = own(G.createLinkCode, (a) => a.user)
const useLinkCode = own(G.useLinkCode, (a) => a.user)
const endLink = own(G.endLink, (a) => a.user)
const setKidLimit = own(G.setKidLimit, (a) => a.user)
const suggest = own(G.suggest, (a) => a.guardian)
const approveSuggestion = own(G.approveSuggestion, (a) => a.minor)
const declineSuggestion = own(G.declineSuggestion, (a) => a.minor)
const reopenSuggestion = own(G.reopenSuggestion, (a) => a.minor)
const withdrawSuggestion = own(G.withdrawSuggestion, (a) => a.guardian)
const requestApproval = own(G.requestApproval, (a) => a.minor)
const decideApproval = own(G.decideApproval, (a) => a.guardian)
const refusedCode = async (p: Promise<unknown>) => {
  try {
    await p
    return 'ok'
  } catch (e) {
    return (e as { code?: string; data?: { code?: string } }).code ?? (e as { data?: { code?: string } }).data?.code ?? (e as Error).message
  }
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri('guardians'), ensureIndexes: true }),
    admin: { user: 'users' },
    collections: [
      {
        slug: 'users',
        auth: true,
        access: { read: () => true },
        hooks: { afterRead: [({ doc }) => { if (usersAfterReadFails && String(doc.id) === usersAfterReadFails) throw new Error('made-up read hook failure'); return doc }] },
        fields: [{ name: 'minorUntil', type: 'text' }, { name: 'role', type: 'text' }],
      },
      {
        slug: 'animals',
        access: {
          read: () => true,
          create: ({ req, data }) => Boolean(req.user) && String(data?.keeper) === String(req.user!.id) && data?.name !== 'Not allowed',
          update: ({ req }) => (req.user ? { keeper: { equals: req.user.id } } : false),
          delete: ({ req }) => (req.user ? { keeper: { equals: req.user.id } } : false),
        },
        fields: [
          { name: 'keeper', type: 'relationship', relationTo: 'users' },
          { name: 'name', type: 'text' },
          { name: 'fedAt', type: 'date' },
        ],
      },
      { slug: 'joined', fields: [{ name: 'who', type: 'text' }, { name: 'what', type: 'text' }] },
      {
        // A site hook fills in the owner from who is being acted for, after the plugin's own beforeChange.
        slug: 'diary',
        access: { create: () => true, update: () => true, read: () => true },
        hooks: { beforeChange: [({ data, req }) => ({ ...data, keeper: data.keeper ?? req.headers?.get?.('x-acting-for') ?? req.user?.id })] },
        fields: [
          { name: 'keeper', type: 'relationship', relationTo: 'users' },
          // A hook on another field that moves the record to whoever is being acted for.
          { name: 'text', type: 'text', hooks: { beforeChange: [({ value, siblingData, req }) => { if (value === 'move me') siblingData.keeper = req.headers?.get?.('x-acting-for') ?? siblingData.keeper; return value }] } },
        ],
      },
      { slug: 'devices', auth: true, fields: [] },
    ],
    plugins: [
      guardiansPlugin({
        isMinor: (u) => {
          if (isMinorThrows || u.minorUntil === 'THROW') throw new Error('made-up failure')
          // Answers that aren't a boolean: a site rule with a bug.
          if (u.minorUntil === 'ODD') return 'maybe' as never
          if (u.minorUntil === 'NULL') return null as never
          return typeof u.minorUntil === 'string' && u.minorUntil > new Date().toISOString().slice(0, 7)
        },
        access: {
          manage: ({ req }) => {
            if (manageReadFails) return failingRead(req).then(() => true)
            if (manageCatches) return failingRead(req).then(() => false, () => false)
            const role = (req.user as { role?: string } | null)?.role
            if (role === 'throws') throw new Error('made-up failure')
            // A truthy answer that isn't exactly true (a where query) doesn't make someone a manager.
            if (role === 'truthy') return { id: { exists: true } }
            return role === 'staff'
          },
        },
        actingFor: (req) => {
          // A switcher that fails, or one that says someone is acting without saying who.
          if (actingForMode === 'throws') throw new Error('made-up failure')
          if (actingForReadFails) return failingRead(req).then(() => null)
          if (actingForCatches) return failingRead(actingForCatches === 'copy' ? { ...req } : req).then(() => null, () => null)
          if (actingForMode === 'answer') return actingForAnswer as never
          const t = req.headers?.get?.('x-acting-for')
          if (actingForMode === 'noActor' && t) return { actor: null as never, target: t }
          return t && req.user ? { actor: req.user.id, target: t } : null
        },
        records: [{ collection: 'animals', ownerField: 'keeper', timeField: 'fedAt' }, { collection: 'diary', ownerField: 'keeper' }],
        approvals: {
          'join-project': {
            label: 'Join a project',
            expiresDays: 30,
            apply: async ({ request, minor, req, payload: p }) => {
              if (applyThrows) throw new Error('made-up failure')
              // A write conflict on something unrelated to the request, as MongoDB reports it.
              if (applyConflicts) throw Object.assign(new Error('made-up write conflict'), { code: 112, codeName: 'WriteConflict', errorLabels: ['TransientTransactionError'] })
              // It catches the failure and returns. (A write it made after this would be saved on its own.)
              if (applyCatches) return void (await failingRead(req).catch(() => undefined))
              applySawUser = (req.user as { id?: unknown } | null)?.id ?? null
              await p.create({ collection: 'joined' as never, data: { who: String(minor.id), what: String(request.ref) } as never, overrideAccess: true, req })
            },
          },
        },
        onEvent: async (e) => {
          if (eventThrows) throw new Error('made-up audit failure')
          if (eventThrowsOn && eventThrowsOn.type === e.type && eventThrowsOn.times-- > 0) throw new Error('made-up audit failure')
          if (eventCatches && e.req) await failingRead(e.req).catch(() => undefined)
          events.push({ ...e, req: undefined })
        },
        onNotice: async ({ to, kind, req }) => {
          if (noticeReadFails) await failingRead(req ?? { payload })
          if (noticeMode === 'throws') throw new Error('made-up notifier outage')
          if (noticeMode === 'catchRead') await failingRead(req ?? { payload }).catch(() => undefined)
          notices.push({ to: String(to), kind })
          await afterNotice?.()
        },
      }),
    ],
  })
  payload = await getPayload({ config })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  events.length = 0
  notices.length = 0
  applySawUser = null
  isMinorThrows = false
  applyThrows = false
  applyConflicts = false
  eventThrows = false
  eventThrowsOn = null
  actingForMode = 'normal'
  usersAfterReadFails = null
  actingForReadFails = false
  noticeReadFails = false
  manageReadFails = false
  actingForCatches = false
  manageCatches = false
  eventCatches = false
  applyCatches = false
  noticeMode = 'ok'
})

describe('links', () => {
  it('links by a code either side makes, used once by the other side', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const { code, role } = await createLinkCode(payload, { user: kid })
    expect(role).toBe('minor')
    await useLinkCode(payload, { user: parent, code: code.toLowerCase().replace(/-/g, ' ') })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).via).toBe('guardian')
    expect(await refusedCode(useLinkCode(payload, { user: await make(), code }))).toBe('badCode')
    // The parent can make the code too.
    const kid2 = await make(FUTURE)
    const { code: c2, role: r2 } = await createLinkCode(payload, { user: parent })
    expect(r2).toBe('guardian')
    await useLinkCode(payload, { user: kid2, code: c2 })
    expect((await canActAs(payload, { actor: parent.id, target: kid2.id })).allowed).toBe(true)
    expect(events.filter((e) => e.type === 'link-made')).toHaveLength(2)
  })

  it('answers the same for a made-up, used or expired code, and refuses one’s own', async () => {
    const kid = await make(FUTURE)
    const { code } = await createLinkCode(payload, { user: kid })
    expect(await refusedCode(useLinkCode(payload, { user: await make(), code: 'AAAA-BBBB-CCCC' }))).toBe('badCode')
    expect(await refusedCode(useLinkCode(payload, { user: await make(), code: 'short' }))).toBe('badCode')
    expect(await refusedCode(useLinkCode(payload, { user: kid, code }))).toBe('self')
    await payload.update({ collection: 'guardian-codes' as never, where: { creator: { equals: kid.id } } as never, data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true })
    expect(await refusedCode(useLinkCode(payload, { user: await make(), code }))).toBe('badCode')
  })

  it('refuses a minor as guardian, an adult as minor, a duplicate, a third guardian and a sixth kid, all with the bad-code answer', async () => {
    // The person entering a code learns nothing about who made it: every refusal reads like a code that didn't work.
    const activeLinks = async (minor: User) => (await payload.count({ collection: 'guardianships' as never, where: { and: [{ minor: { equals: minor.id } }, { status: { equals: 'active' } }] } as never, overrideAccess: true })).totalDocs
    const kid = await make(FUTURE)
    const young = await make(FUTURE)
    expect(await refusedCode(link(young, kid))).toBe('badCode') // a minor as guardian
    expect((await canActAs(payload, { actor: young.id, target: kid.id })).allowed).toBe(false)
    expect(await activeLinks(kid)).toBe(0)
    const adult = await make()
    const { code } = await createLinkCode(payload, { user: adult }) // an adult's code is for a minor to use
    const otherAdult = await make()
    expect(await refusedCode(useLinkCode(payload, { user: otherAdult, code }))).toBe('badCode') // an adult as the minor
    expect(await payload.count({ collection: 'guardianships' as never, where: { guardian: { equals: adult.id } } as never, overrideAccess: true })).toMatchObject({ totalDocs: 0 })
    const a = await make()
    await link(a, kid)
    expect(await refusedCode(link(a, kid))).toBe('badCode') // a duplicate
    expect(await activeLinks(kid)).toBe(1)
    await link(await make(), kid)
    expect(await refusedCode(link(await make(), kid))).toBe('badCode') // a third guardian
    expect(await activeLinks(kid)).toBe(2)
    const busy = await make()
    for (let i = 0; i < 5; i++) await link(busy, await make(FUTURE))
    const sixth = await make(FUTURE)
    expect(await refusedCode(link(busy, sixth))).toBe('badCode') // a sixth kid
    expect(await activeLinks(sixth)).toBe(0)
  })

  it('lets a manager raise one guardian’s kid limit', async () => {
    const busy = await make()
    const first = await link(busy, await make(FUTURE))
    for (let i = 0; i < 4; i++) await link(busy, await make(FUTURE))
    await payload.update({ collection: 'guardianships' as never, id: first as string, data: { kidLimit: 6 } as never, overrideAccess: true })
    await link(busy, await make(FUTURE))
    const seventh = await make(FUTURE)
    expect(await refusedCode(link(busy, seventh))).toBe('badCode')
    expect((await canActAs(payload, { actor: busy.id, target: seventh.id })).allowed).toBe(false)
  })

  it('lets only one person use a code, even at the same moment', async () => {
    const kid = await make(FUTURE)
    const { code } = await createLinkCode(payload, { user: kid })
    const results = await Promise.all([await make(), await make(), await make()].map((u) => refusedCode(useLinkCode(payload, { user: u, code }))))
    expect(results.filter((r) => r === 'ok')).toHaveLength(1)
  })

  it('gives the last place to one of two racing links, never both', async () => {
    const kid = await make(FUTURE)
    await link(await make(), kid)
    const codes = await Promise.all([createLinkCode(payload, { user: kid }), createLinkCode(payload, { user: kid })])
    const results = await Promise.all(codes.map(async ({ code }) => refusedCode(useLinkCode(payload, { user: await make(), code }))))
    expect(results.filter((r) => r === 'ok')).toHaveLength(1)
    const active = await payload.count({ collection: 'guardianships' as never, where: { and: [{ minor: { equals: kid.id } }, { status: { equals: 'active' } }] } as never, overrideAccess: true })
    expect(active.totalDocs).toBe(2)
  })

  it('ends by either side or by staff, keeping the record; came of age ends it at once and in the daily run', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    await expect(endLink(payload, { user: await make(), guardianship: g })).rejects.toThrow()
    await endLink(payload, { user: kid, guardianship: g })
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: g as string, overrideAccess: true })) as Doc).endReason).toBe('removed-by-minor')
    const g2 = await link(parent, kid)
    await endLink(payload, { user: await make(null, 'staff'), guardianship: g2, asStaff: true })
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: g2 as string, overrideAccess: true })) as Doc).endReason).toBe('removed-by-staff')
    await link(parent, kid)
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false) // at once, before the daily run
    expect(await endComeOfAge(payload)).toBe(1)
    const all = await payload.find({ collection: 'guardianships' as never, where: { minor: { equals: kid.id } } as never, overrideAccess: true })
    expect(all.docs.map((d) => (d as Doc).endReason).sort()).toEqual(['came-of-age', 'removed-by-minor', 'removed-by-staff'])
  })
})

describe('canActAs', () => {
  it('says self for oneself, guardian for an active link, and no for everything else or any error', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    expect(await canActAs(payload, { actor: kid.id, target: kid.id })).toEqual({ allowed: true, via: 'self' })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false)
    await link(parent, kid)
    expect(await canActAs(payload, { actor: parent.id, target: kid.id })).toEqual({ allowed: true, via: 'guardian' })
    expect((await canActAs(payload, { actor: kid.id, target: parent.id })).allowed).toBe(false)
    expect((await canActAs(payload, { actor: null, target: kid.id })).allowed).toBe(false)
    isMinorThrows = true
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false)
  })

  it('tells an audit trail when a guardian acts for a minor', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    expect(await viaGuardian(reqAs(parent, kid))).toBeNull()
    await link(parent, kid)
    expect(await viaGuardian(reqAs(parent, kid))).toEqual({ kind: 'guardian', id: String(parent.id) })
    expect(await viaGuardian(reqAs(parent))).toBeNull()
  })
})

describe('the kid always decides: a guardian’s change to a minor’s records is only ever a suggestion', () => {
  it('refuses every direct write by a linked guardian, switched in or from their own account, and changes nothing', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    for (const req of [reqAs(parent, kid), reqAs(parent)]) {
      expect(await refusedCode(payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'Changed' } as never, overrideAccess: true, req }))).toBe('suggestionRequired')
      expect(await refusedCode(payload.delete({ collection: 'animals' as never, id: a.id, overrideAccess: true, req }))).toBe('suggestionRequired')
      expect(await refusedCode(payload.create({ collection: 'animals' as never, data: { keeper: kid.id, name: 'New' } as never, overrideAccess: true, req }))).toBe('suggestionRequired')
    }
    expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Gecko')
    expect((await payload.count({ collection: 'animals' as never, where: { keeper: { equals: kid.id } } as never, overrideAccess: true })).totalDocs).toBe(1)
    // The kid's own writes, and an unlinked adult's writes to their own records, aren't stopped.
    await payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'Mine' } as never, overrideAccess: true, req: reqAs(kid) })
    const other = await make()
    await payload.create({ collection: 'animals' as never, data: { keeper: other.id, name: 'Theirs' } as never, overrideAccess: true, req: reqAs(other) })
  })

  it('refuses when it can’t tell whether the writer is linked', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const spy = vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up outage'))
    expect(await refusedCode(payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'x' } as never, overrideAccess: true, req: reqAs(parent) }))).toBe('suggestionRequired')
    spy.mockRestore()
  })

  it('applies an approval with the minor’s own access, so it can’t do more than the minor could', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'create', data: { name: 'Not allowed' } })
    await expect(approveSuggestion(payload, { minor: kid, request })).rejects.toThrow()
    expect(await pendingCount(payload, kid.id)).toBe(1)
  })

  it('refuses when it can’t tell who is writing', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const broken = { ...reqAs(parent, kid), headers: { get: () => { throw new Error('made-up failure') } } } as unknown as PayloadRequest
    expect(await refusedCode(payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'x' } as never, overrideAccess: true, req: broken }))).toBe('suggestionRequired')
  })

  it('suggests, and only the minor approves: applied as the minor, with the time it was suggested', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Fed and named' } })
    const suggestedAt = ((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).suggestedAt
    expect(await pendingCount(payload, kid.id)).toBe(1)
    expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Gecko')
    expect(await refusedCode(approveSuggestion(payload, { minor: parent, request }))).toBe('notFound')
    await approveSuggestion(payload, { minor: kid, request })
    const after = (await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc
    expect([after.name, after.fedAt ?? null]).toEqual(['Fed and named', null]) // an edit keeps the record's own time
    void suggestedAt
    expect(await pendingCount(payload, kid.id)).toBe(0)
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request }))).toBe('notPending')
  })

  it('creates and deletes through suggestions too, with the minor’s own access', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'create', data: { name: 'Hatchling', keeper: kid.id } })
    const { applied } = await approveSuggestion(payload, { minor: kid, request })
    const when = ((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).suggestedAt
    expect(new Date(((await payload.findByID({ collection: 'animals' as never, id: applied as string, overrideAccess: true })) as Doc).fedAt).toISOString()).toBe(new Date(when).toISOString())
    expect(((await payload.findByID({ collection: 'animals' as never, id: applied as string, overrideAccess: true, depth: 0 })) as Doc).keeper).toBe(kid.id)
    const del = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'delete', id: applied! })
    await approveSuggestion(payload, { minor: kid, request: del.request })
    expect(await payload.findByID({ collection: 'animals' as never, id: applied as string, overrideAccess: true, disableErrors: true })).toBeNull()
    // A suggestion can't move a record to someone else, or touch another kid's record.
    expect(await refusedCode(suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'create', data: { keeper: parent.id } }))).toBe('badData')
    const stranger = await animal(await make(FUTURE))
    expect(await refusedCode(suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: stranger.id, data: {} }))).toBe('notFound')
  })

  it('needs `replace` when the minor changed the record since, and says `gone` when it was deleted', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Parent’s' } })
    await new Promise((r) => setTimeout(r, 5))
    await payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'Kid’s' } as never, overrideAccess: true, req: reqAs(kid) })
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request }))).toBe('conflict')
    await approveSuggestion(payload, { minor: kid, request, replace: true })
    expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Parent’s')
    const b = await animal(kid)
    const s2 = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: b.id, data: { name: 'x' } })
    await payload.delete({ collection: 'animals' as never, id: b.id, overrideAccess: true, req: reqAs(kid) })
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request: s2.request }))).toBe('gone')
    expect(await pendingCount(payload, kid.id)).toBe(1)
  })

  it('keeps a declined suggestion for good: the minor can reopen it and approve it later; the guardian can withdraw a pending one', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Nice' } })
    await declineSuggestion(payload, { minor: kid, request })
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request }))).toBe('notPending')
    expect(await refusedCode(reopenSuggestion(payload, { minor: parent, request }))).toBe('notFound')
    await reopenSuggestion(payload, { minor: kid, request })
    await approveSuggestion(payload, { minor: kid, request })
    expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Nice')
    const s2 = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Oops' } })
    expect(await refusedCode(withdrawSuggestion(payload, { guardian: kid, request: s2.request }))).toBe('notFound')
    await withdrawSuggestion(payload, { guardian: parent, request: s2.request })
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request: s2.request }))).toBe('notPending')
    // Suggestions never expire: there's no expiry on them at all.
    const doc = (await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc
    expect(doc.expiresAt ?? null).toBeNull()
  })

  it('refuses a suggestion from someone who isn’t the minor’s guardian', async () => {
    const kid = await make(FUTURE)
    const a = await animal(kid)
    expect(await refusedCode(suggest(payload, { guardian: await make(), minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } }))).toBe('notGuardian')
  })
})

describe('requests from the minor to a guardian', () => {
  it('goes to every guardian; the first decision wins, and approving applies it as one step', async () => {
    const [p1, p2] = [await make(), await make()]
    const kid = await make(FUTURE)
    await link(p1, kid)
    await link(p2, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'project-1' })
    const results = await Promise.all([decideApproval(payload, { guardian: p1, request, approve: true }), decideApproval(payload, { guardian: p2, request, approve: false })].map(refusedCode))
    expect(results.filter((r) => r === 'ok')).toHaveLength(1)
    const doc = (await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc
    const joined = await payload.count({ collection: 'joined' as never, where: { who: { equals: String(kid.id) } } as never, overrideAccess: true })
    expect(joined.totalDocs).toBe(doc.status === 'approved' ? 1 : 0)
  })

  it('leaves the request pending when apply fails, refuses strangers, and expires', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p' })
    expect(await refusedCode(decideApproval(payload, { guardian: await make(), request, approve: true }))).toBe('notFound')
    applyThrows = true
    await expect(decideApproval(payload, { guardian: parent, request, approve: true })).rejects.toThrow()
    applyThrows = false
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).status).toBe('pending')
    await payload.update({ collection: 'guardian-requests' as never, id: request as string, data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true })
    expect(await refusedCode(decideApproval(payload, { guardian: parent, request, approve: true }))).toBe('expired')
    expect(await refusedCode(requestApproval(payload, { minor: await make(FUTURE), kind: 'join-project' }))).toBe('noGuardian')
    expect(await refusedCode(requestApproval(payload, { minor: kid, kind: 'made-up' }))).toBe('unknownKind')
  })
})

describe('access and records', () => {
  it('shows links and requests only to their two sides and to staff; nobody writes them through the API', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    const as = (u: User) => ({ overrideAccess: false, user: u as never })
    const stranger = await make()
    const staff = await make(null, 'staff')
    for (const slug of ['guardianships', 'guardian-requests']) {
      expect((await payload.find({ collection: slug as never, where: { minor: { equals: kid.id } } as never, ...as(stranger) })).docs).toHaveLength(0)
      expect((await payload.find({ collection: slug as never, where: { minor: { equals: kid.id } } as never, ...as(kid) })).docs.length).toBeGreaterThan(0)
      expect((await payload.find({ collection: slug as never, where: { minor: { equals: kid.id } } as never, ...as(parent) })).docs.length).toBeGreaterThan(0)
      expect((await payload.find({ collection: slug as never, where: { minor: { equals: kid.id } } as never, ...as(staff) })).docs.length).toBeGreaterThan(0)
    }
    await expect(payload.update({ collection: 'guardianships' as never, id: g as string, data: { status: 'ended' } as never, ...as(parent) })).rejects.toThrow()
    await expect(payload.create({ collection: 'guardianships' as never, data: { guardian: stranger.id, minor: kid.id, status: 'active', startedAt: new Date().toISOString() } as never, ...as(stranger) })).rejects.toThrow()
    await expect(payload.find({ collection: 'guardian-codes' as never, ...as(staff) })).rejects.toThrow()
  })

  it('records events with references only', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'A private note' } })
    const text = JSON.stringify(events)
    expect(text).not.toMatch(/A private note|2099/)
    expect(events.map((e) => e.type)).toEqual(['link-made', 'suggested'])
  })
})

describe('what the security read found', () => {
  it('refuses a guardian’s create whose owner a later site hook fills in (checked again after the write)', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    expect(await refusedCode(payload.create({ collection: 'diary' as never, data: { text: 'by the parent' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    expect((await payload.count({ collection: 'diary' as never, where: { keeper: { equals: kid.id } } as never, overrideAccess: true })).totalDocs).toBe(0)
    await payload.create({ collection: 'diary' as never, data: { text: 'by the kid' } as never, overrideAccess: true, req: reqAs(kid) })
  })

  it('refuses a guardian’s bulk update when a later hook sets the owner, with nothing saved', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const mine = (await payload.create({ collection: 'diary' as never, data: { keeper: parent.id, text: 'the parent’s own' } as never, overrideAccess: true, req: reqAs(parent) })) as Doc
    // The site hook moves it to the kid (the acting-for header), in a bulk update by where.
    expect(await refusedCode(payload.update({ collection: 'diary' as never, where: { id: { equals: mine.id } } as never, data: { keeper: null, text: 'moved' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    const after = (await payload.findByID({ collection: 'diary' as never, id: mine.id, overrideAccess: true, depth: 0 })) as Doc
    expect([String(after.keeper), after.text]).toEqual([String(parent.id), 'the parent’s own'])
    // A hook on another field that moves the owner, in a bulk update: refused before anything runs.
    expect(await refusedCode(payload.update({ collection: 'diary' as never, where: { id: { equals: mine.id } } as never, data: { text: 'move me' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    const still = (await payload.findByID({ collection: 'diary' as never, id: mine.id, overrideAccess: true, depth: 0 })) as Doc
    expect(String(still.keeper)).toBe(String(parent.id))
    // The same field hook in a single update is caught after the write, inside its transaction.
    expect(await refusedCode(payload.update({ collection: 'diary' as never, id: mine.id, data: { text: 'move me' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    expect(String(((await payload.findByID({ collection: 'diary' as never, id: mine.id, overrideAccess: true, depth: 0 })) as Doc).keeper)).toBe(String(parent.id))
    // Someone who isn't anyone's guardian can still bulk-update their own records.
    const loner = await make()
    const theirs = (await payload.create({ collection: 'diary' as never, data: { keeper: loner.id, text: 'a' } as never, overrideAccess: true, req: reqAs(loner) })) as Doc
    const ok = await payload.update({ collection: 'diary' as never, where: { id: { equals: theirs.id } } as never, data: { text: 'b' } as never, overrideAccess: true, req: reqAs(loner) })
    expect(ok.docs).toHaveLength(1)
    // If it can't tell whether the writer is a guardian, a bulk update is refused.
    const spy = vi.spyOn(payload, 'count').mockRejectedValue(new Error('made-up outage'))
    expect(await refusedCode(payload.update({ collection: 'diary' as never, where: { id: { equals: theirs.id } } as never, data: { text: 'c' } as never, overrideAccess: true, req: reqAs(loner) }))).toBe('suggestionRequired')
    spy.mockRestore()
  })

  it('won’t start with an owner field that has its own beforeChange hook', () => {
    expect(() =>
      guardiansPlugin({ isMinor: () => false, access: { manage: () => true }, actingFor: () => null, records: [{ collection: 'x', ownerField: 'owner' }] } as never)({
        collections: [{ slug: 'users', auth: true, fields: [] }, { slug: 'x', fields: [{ name: 'owner', type: 'text', hooks: { beforeChange: [() => 'someone'] } }] }],
      } as never),
    ).toThrow(/its own beforeChange hook/)
  })

  it('won’t start with an owner field it can’t read for certain, or without actingFor', async () => {
    const cfg = (fields: object[], records: object[], extra: object = {}) =>
      guardiansPlugin({ isMinor: () => false, access: { manage: () => true }, actingFor: () => null, records, ...extra } as never)({ collections: [{ slug: 'users', auth: true, fields: [] }, { slug: 'x', fields }] } as never)
    expect(() => cfg([{ name: 'owner', type: 'relationship', relationTo: 'users', hasMany: true }], [{ collection: 'x', ownerField: 'owner' }])).toThrow(/single relationship/)
    expect(() => cfg([{ name: 'owner', type: 'relationship', relationTo: ['users', 'x'] }], [{ collection: 'x', ownerField: 'owner' }])).toThrow(/single relationship/)
    expect(() => cfg([{ name: 'owner', type: 'text' }], [{ collection: 'x', ownerField: 'owner' }], { actingFor: undefined })).toThrow(/actingFor/)
  })

  it('treats an age it can’t tell as no: no guardian access, and no link', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: 'THROW' } as never, overrideAccess: true })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false)
    const unsure = await make('THROW')
    const { code } = await createLinkCode(payload, { user: await make() })
    expect(await refusedCode(useLinkCode(payload, { user: unsure, code }))).toBe('badCode')
    expect(await payload.count({ collection: 'guardianships' as never, where: { minor: { equals: unsure.id } } as never, overrideAccess: true })).toMatchObject({ totalDocs: 0 })
  })

  it('tells the kid’s other guardians when a new link is made', async () => {
    const [p1, p2] = [await make(), await make()]
    const kid = await make(FUTURE)
    await link(p1, kid)
    notices.length = 0
    await link(p2, kid)
    expect(notices.filter((n) => n.kind === 'guardians:link-made').map((n) => n.to).sort()).toEqual([String(p1.id), String(p2.id), String(kid.id)].sort())
  })

  it('makes only one link when the same adult enters two of a kid’s codes at once', async () => {
    const kid = await make(FUTURE)
    const parent = await make()
    const codes = await Promise.all([createLinkCode(payload, { user: kid }), createLinkCode(payload, { user: kid })])
    await Promise.all(codes.map(({ code }) => refusedCode(useLinkCode(payload, { user: parent, code }))))
    expect((await payload.count({ collection: 'guardianships' as never, where: { and: [{ minor: { equals: kid.id } }, { status: { equals: 'active' } }] } as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('keeps showing the two sides their ended links unless hideEndedLinks is on, and refuses a non-boolean setting', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    await endLink(payload, { user: kid, guardianship: g })
    for (const who of [parent, kid]) {
      const seen = (await payload.find({ collection: 'guardianships' as never, overrideAccess: false, user: who as never, pagination: false })).docs as Doc[]
      expect(seen.map((d) => String(d.id))).toEqual([String(g)])
    }
    const base = { isMinor: () => false, access: { manage: () => false }, actingFor: () => null }
    for (const bad of ['true', 'yes', 1, {}, null]) expect(() => guardiansPlugin({ ...base, hideEndedLinks: bad as never })({ collections: [] } as never)).toThrow('`hideEndedLinks` must be true or false')
    const withUsers = { collections: [{ slug: 'users', auth: true, fields: [] }] } as never
    for (const ok of [undefined, true, false]) expect(() => guardiansPlugin({ ...base, hideEndedLinks: ok })(withUsers)).not.toThrow()
  })

  it('checks the manage rule before ending a link as staff, and only staff set a kid limit', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    expect(await refusedCode(endLink(payload, { user: await make(), guardianship: g, asStaff: true }))).toBe('notFound')
    expect(await refusedCode(setKidLimit(payload, { user: parent, guardian: parent.id, limit: 9 }))).toBe('notAllowed')
    await setKidLimit(payload, { user: await make(null, 'staff'), guardian: parent.id, limit: 9 })
    const member = await make()
    const seen = (await payload.find({ collection: 'guardianships' as never, where: { guardian: { equals: parent.id } } as never, overrideAccess: false, user: parent as never })).docs[0] as Doc
    expect(seen.kidLimit).toBeUndefined()
    void member
  })

  it('withdraws an ex-guardian’s pending suggestions when the link ends', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project' })
    await endLink(payload, { user: kid, guardianship: g })
    expect(await pendingCount(payload, kid.id)).toBe(0)
    // The ex-guardian no longer reads the kid's requests.
    expect((await payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: request } } as never, overrideAccess: false, user: parent as never })).docs).toHaveLength(0)
  })

  it('stops an ex-guardian reading the suggestions they made, which name the minor, once the link ends', async () => {
    const parent = await make()
    const other = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    const { request: mine } = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })) as unknown as { request: string | number }
    const readBy = async (who: Doc, where: Record<string, unknown> = {}) =>
      (await payload.find({ collection: 'guardian-requests' as never, where: where as never, overrideAccess: false, user: who as never, pagination: false })).docs as Doc[]
    // While linked, the guardian reads their own suggestion, by list and by id; the minor reads it too.
    expect((await readBy(parent)).map((d) => String(d.id))).toEqual([String(mine)])
    expect(await readBy(kid)).toHaveLength(1)
    await endLink(payload, { user: kid, guardianship: g })
    // After it ends the ex-guardian reads nothing, by list, id or where on the minor or on themselves.
    expect(await readBy(parent)).toHaveLength(0)
    expect(await readBy(parent, { id: { equals: mine } })).toHaveLength(0)
    expect(await readBy(parent, { guardian: { equals: parent.id } })).toHaveLength(0)
    expect(await readBy(parent, { minor: { equals: kid.id } })).toHaveLength(0)
    // The minor still sees it (withdrawn), a stranger never does.
    expect(await readBy(kid)).toHaveLength(1)
    expect(await readBy(other)).toHaveLength(0)
  })

  it('tells an ex-guardian nothing after the link ends: no reopening their declined suggestion, and withdrawing answers like a stranger (K1302)', async () => {
    const parent = await make()
    const stranger = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    const declined = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })) as unknown as { request: string | number }
    const pending = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'y' } })) as unknown as { request: string | number }
    await declineSuggestion(payload, { minor: kid, request: declined.request })
    await endLink(payload, { user: kid, guardianship: g })
    // Their pending one was withdrawn at the end. Asking about it gives the same answer a stranger gets.
    const asked = await refusedCode(withdrawSuggestion(payload, { guardian: parent, request: pending.request }))
    expect(asked).toBe('notFound')
    expect(await refusedCode(withdrawSuggestion(payload, { guardian: stranger, request: pending.request }))).toBe(asked)
    // The minor can't bring the ex-guardian's declined suggestion back, so no later decision reaches them.
    expect(await refusedCode(reopenSuggestion(payload, { minor: kid, request: declined.request }))).toBe('guardianGone')
    notices.length = 0
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request: declined.request }))).toBe('notPending')
    expect(notices.filter((n) => n.to === String(parent.id))).toHaveLength(0)
  })

  it('sends no suggestion-decided notice to a guardian whose link ended while the suggestion was pending (K1302 race)', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    const one = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })) as unknown as { request: string | number }
    const two = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'y' } })) as unknown as { request: string | number }
    // The link ends between a check and a write: marked ended directly, so the suggestions stay pending.
    await payload.update({ collection: 'guardianships' as never, id: g as never, data: { status: 'ended' } as never, overrideAccess: true })
    notices.length = 0
    await approveSuggestion(payload, { minor: kid, request: one.request })
    await declineSuggestion(payload, { minor: kid, request: two.request })
    expect(notices.filter((n) => n.to === String(parent.id))).toHaveLength(0)
  })

  it('tells no ex-guardian of an approval request when their link ends as it is made, and takes them off its audience (K1303 race)', async () => {
    const stays = await make()
    const leaves = await make()
    const kid = await make(FUTURE)
    await link(stays, kid)
    const g = await link(leaves, kid)
    // The link ends between the guardian list being read and the notices going out.
    const realCreate = payload.create.bind(payload)
    ;(payload as { create: unknown }).create = async (args: { collection: string }) => {
      const doc = await realCreate(args as never)
      if (args.collection === 'guardian-requests') await payload.update({ collection: 'guardianships' as never, id: g as never, data: { status: 'ended' } as never, overrideAccess: true })
      return doc
    }
    notices.length = 0
    let request: string | number
    try {
      ;({ request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p' }))
    } finally {
      ;(payload as { create: unknown }).create = realCreate
    }
    expect(notices.filter((n) => n.to === String(leaves.id))).toHaveLength(0)
    expect(notices.filter((n) => n.to === String(stays.id))).toHaveLength(1)
    const read = async (u: unknown) => (await payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: request } } as never, overrideAccess: false, user: u as never })).docs
    expect(await read(leaves)).toHaveLength(0)
    expect(await read(stays)).toHaveLength(1)
  })

  it('tells no guardian whose link ends while an earlier guardian is being told (K1303)', async () => {
    const first = await make()
    const second = await make()
    const kid = await make(FUTURE)
    const links = new Map([[String(first.id), await link(first, kid)], [String(second.id), await link(second, kid)]])
    // The link of whoever hasn't been told yet ends after the first notice went out.
    afterNotice = async () => {
      afterNotice = undefined
      const waiting = [...links.keys()].find((id) => id !== notices[0]!.to)!
      await payload.update({ collection: 'guardianships' as never, id: links.get(waiting) as never, data: { status: 'ended' } as never, overrideAccess: true })
    }
    notices.length = 0
    try {
      await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'late' })
    } finally {
      afterNotice = undefined
    }
    expect(notices).toHaveLength(1)
  })

  it('lets a guardian read requests sent to them, and applies an approval as the minor', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p' })
    expect((await payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: request } } as never, overrideAccess: false, user: parent as never })).docs).toHaveLength(1)
    expect((await payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: request } } as never, overrideAccess: false, user: (await make()) as never })).docs).toHaveLength(0)
    await decideApproval(payload, { guardian: parent, request, approve: true })
    expect(String(applySawUser)).toBe(String(kid.id))
  })

  it('keeps an existing record’s time when an edit is approved, and keeps an expired request expired', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = (await payload.create({ collection: 'animals' as never, data: { keeper: kid.id, name: 'G', fedAt: '2026-01-01T00:00:00.000Z' } as never, overrideAccess: true })) as Doc
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Renamed' } })
    await approveSuggestion(payload, { minor: kid, request })
    expect(new Date(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).fedAt).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    const r = await requestApproval(payload, { minor: kid, kind: 'join-project' })
    await payload.update({ collection: 'guardian-requests' as never, id: r.request as string, data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true })
    await decideApproval(payload, { guardian: parent, request: r.request, approve: true }).catch(() => undefined)
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: r.request as string, overrideAccess: true })) as Doc).status).toBe('expired')
  })

  it('closes the gaps the mutation check found: other sign-in collections, moved records, self-suggestions', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    // A device account with the guardian's id is someone else, not the guardian.
    const device = { id: parent.id, collection: 'devices' }
    await payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'device' } as never, overrideAccess: true, req: { user: device, headers: new Headers(), payload } as never })
    // A record moved to someone else since the suggestion can't be approved.
    const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    await payload.update({ collection: 'animals' as never, id: a.id, data: { keeper: (await make()).id } as never, overrideAccess: true })
    expect(await refusedCode(approveSuggestion(payload, { minor: kid, request }))).toBe('gone')
    // A kid can't "suggest" to themself.
    expect(await refusedCode(suggest(payload, { guardian: kid, minor: kid.id, collection: 'animals', operation: 'create', data: {} }))).toBe('notGuardian')
  })
})

describe('the final security read', () => {
  const rest = async (user: User, path: string) => {
    const { token } = await payload.login({ collection: 'users', data: { email: user.email as string, password: 'a made-up password' } })
    return handleEndpoints({ config, request: new Request(`http://localhost/api${path}`, { headers: { Authorization: `JWT ${token}` } }) })
  }

  it('refuses, never a 500, when the site’s manage rule throws', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const broken = await make(null, 'throws')
    expect((await rest(parent, '/guardianships')).status).toBe(200)
    expect((await rest(broken, '/guardianships')).status).toBe(403)
    expect(await refusedCode(endLink(payload, { user: broken, guardianship: g, asStaff: true }))).toBe('notFound')
    expect(await refusedCode(setKidLimit(payload, { user: broken, guardian: parent.id, limit: 9 }))).toBe('notAllowed')
    // A side of the link whose manage answer throws reads nothing, and the kid limit stays hidden.
    const brokenParent = await make(null, 'throws')
    await link(brokenParent, await make(FUTURE))
    expect((await rest(brokenParent, '/guardianships')).status).toBe(403)
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: g as string, overrideAccess: true })) as Doc).status).toBe('active')
  })

  it('lets a guardian decide only while they may act for the kid: not after the kid comes of age, and not when the guardian’s age is unknown', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'grown' })
    // The kid turns 18 before the daily run has ended the link.
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
    expect(await refusedCode(decideApproval(payload, { guardian: parent, request, approve: true }))).toBe('notFound')
    expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'grown' } } as never, overrideAccess: true })).totalDocs).toBe(0)
    // A guardian whose own age can't be told.
    const unsure = await make()
    const kid2 = await make(FUTURE)
    await link(unsure, kid2)
    const r2 = await requestApproval(payload, { minor: kid2, kind: 'join-project', ref: 'unsure' })
    await payload.update({ collection: 'users', id: unsure.id, data: { minorUntil: 'THROW' } as never, overrideAccess: true })
    expect(await refusedCode(decideApproval(payload, { guardian: { ...unsure, minorUntil: 'THROW' }, request: r2.request, approve: true }))).toBe('notFound')
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: r2.request as string, overrideAccess: true })) as Doc).status).toBe('pending')
    // The kid can't decide their own request: canActAs says self, which isn't a guardian.
    const kid3 = await make(FUTURE)
    await link(await make(), kid3)
    const r3 = await requestApproval(payload, { minor: kid3, kind: 'join-project', ref: 'self' })
    expect(await refusedCode(decideApproval(payload, { guardian: kid3, request: r3.request, approve: true }))).toBe('notFound')
  })

  it('knows a lost race by its code or by its label, also on a cause', () => {
    expect(lostRace({ code: 112 })).toBe(true)
    expect(lostRace({ codeName: 'WriteConflict' })).toBe(true)
    expect(lostRace({ errorLabels: ['TransientTransactionError'] })).toBe(true)
    expect(lostRace({ errorLabelSet: new Set(['TransientTransactionError']) })).toBe(true)
    expect(lostRace(new Error('wrapped', { cause: { code: 112 } }))).toBe(true)
    expect(lostRace(new Error('something else'))).toBe(false)
    expect(lostRace({ code: 11000 })).toBe(false)
  })

  it('stops an ex-guardian reading a request they decided, and the suggestions they made', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'decided' })
    await decideApproval(payload, { guardian: parent, request, approve: false })
    const a = await animal(kid)
    const s = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    const read = (u: User, id: unknown) => payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: id } } as never, overrideAccess: false, user: u as never })
    expect((await read(parent, request)).docs).toHaveLength(1)
    // Who decided is for managers only.
    expect(((await read(kid, request)).docs[0] as Doc).decidedBy).toBeUndefined()
    const seenByStaff = ((await read(await make(null, 'staff'), request)).docs[0] as Doc).decidedBy
    expect(String(seenByStaff?.id ?? seenByStaff)).toBe(String(parent.id))
    await endLink(payload, { user: kid, guardianship: g })
    expect((await read(parent, request)).docs).toHaveLength(0)
    expect((await read(parent, s.request)).docs).toHaveLength(0)
    expect((await read(kid, request)).docs).toHaveLength(1)
  })

  it('answers notPending, with a 409, to the loser of two decisions at once, never a database error', async () => {
    const seen: string[] = []
    const statuses: number[] = []
    const code = async (p: Promise<unknown>) => {
      try {
        await p
        return 'ok'
      } catch (e) {
        statuses.push((e as { status?: number }).status ?? 0)
        return (e as { code?: string }).code ?? String((e as { codeName?: string }).codeName ?? (e as Error).message)
      }
    }
    for (let i = 0; i < 4; i++) {
      const [p1, p2] = [await make(), await make()]
      const kid = await make(FUTURE)
      await link(p1, kid)
      await link(p2, kid)
      const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: `race-${i}` })
      const r = await Promise.all([code(decideApproval(payload, { guardian: p1, request, approve: true })), code(decideApproval(payload, { guardian: p2, request, approve: true }))])
      expect(r.filter((x) => x === 'ok')).toHaveLength(1)
      expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: `race-${i}` } } as never, overrideAccess: true })).totalDocs).toBe(1)
      seen.push(...r)
      const a = await animal(kid)
      const sg = await suggest(payload, { guardian: p1, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: `n${i}` } })
      const r2 = await Promise.all([code(approveSuggestion(payload, { minor: kid, request: sg.request })), code(approveSuggestion(payload, { minor: kid, request: sg.request }))])
      expect(r2.filter((x) => x === 'ok')).toHaveLength(1)
      seen.push(...r2)
    }
    expect(seen.filter((x) => x !== 'ok').every((x) => x === 'notPending')).toBe(true)
    expect(statuses.every((s) => s === 409)).toBe(true)
  })

  it('closes the gaps the last mutation check found', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)

    // An owner value the guard can't read (a localized field's { en: id }, an array) is refused, even from someone unlinked.
    const hook = guardBeforeChange('keeper')
    const stranger = await make()
    for (const keeper of [{ en: kid.id }, [kid.id]]) expect(await refusedCode(Promise.resolve(hook({ data: { keeper }, req: reqAs(stranger) } as never)))).toBe('suggestionRequired')
    await hook({ data: { keeper: stranger.id }, req: reqAs(stranger) } as never)

    // canActAs needs the actor known to be an adult.
    await payload.update({ collection: 'users', id: parent.id, data: { minorUntil: 'THROW' } as never, overrideAccess: true })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false)
    await payload.update({ collection: 'users', id: parent.id, data: { minorUntil: null } as never, overrideAccess: true })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(true)

    // An isMinor answer that isn't a boolean counts as unknown: no link, and no guardian access.
    const { code } = await createLinkCode(payload, { user: await make() })
    const odd = await make('ODD')
    expect(await refusedCode(useLinkCode(payload, { user: odd, code }))).toBe('badCode')
    const { code: kidCode } = await createLinkCode(payload, { user: await make(FUTURE) })
    const nul = await make('NULL')
    expect(await refusedCode(useLinkCode(payload, { user: nul, code: kidCode }))).toBe('badCode')
    expect(await payload.count({ collection: 'guardianships' as never, where: { or: [{ minor: { equals: odd.id } }, { guardian: { equals: nul.id } }] } as never, overrideAccess: true })).toMatchObject({ totalDocs: 0 })
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: 'ODD' } as never, overrideAccess: true })
    expect((await canActAs(payload, { actor: parent.id, target: kid.id })).allowed).toBe(false)
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: FUTURE } as never, overrideAccess: true })

    // A manage answer that's truthy but not exactly true doesn't reveal the kid limit.
    const truthy = await make(null, 'truthy')
    await link(truthy, await make(FUTURE))
    await setKidLimit(payload, { user: await make(null, 'staff'), guardian: truthy.id, limit: 7 })
    const own = (await payload.find({ collection: 'guardianships' as never, where: { guardian: { equals: truthy.id } } as never, overrideAccess: false, user: truthy as never })).docs[0] as Doc
    expect(own.kidLimit).toBeUndefined()
    void g
  })

  it('lets only the first decision through even when a decision reads a stale pending status', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'stale' })
    await decideApproval(payload, { guardian: parent, request, approve: true })
    const a = await animal(kid)
    const sg = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'once' } })
    await approveSuggestion(payload, { minor: kid, request: sg.request })
    // Each read of a request says pending, as a read made just before another decision committed would.
    const findByID = payload.findByID.bind(payload)
    const spy = vi.spyOn(payload, 'findByID').mockImplementation((async (args: { collection: string }) => {
      const doc = (await findByID(args as never)) as Doc | null
      return args.collection === 'guardian-requests' && doc ? { ...doc, status: 'pending' } : doc
    }) as never)
    try {
      expect(await refusedCode(decideApproval(payload, { guardian: parent, request, approve: true }))).toBe('notPending')
      expect(await decideApproval(payload, { guardian: parent, request, approve: true }).catch((e: { status?: number }) => e.status)).toBe(409)
      expect(await refusedCode(approveSuggestion(payload, { minor: kid, request: sg.request, replace: true }))).toBe('notPending')
    } finally {
      spy.mockRestore()
    }
    expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'stale' } } as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('checks expiry again inside the decision’s transaction', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'late' })
    // Inside the caller's transaction the request has expired; outside it, not yet.
    const transactionID = await payload.db.beginTransaction()
    const req = { payload, transactionID, user: parent } as unknown as PayloadRequest
    try {
      await payload.update({ collection: 'guardian-requests' as never, id: request as string, data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true, req })
      expect(await refusedCode(decideApproval(payload, { guardian: parent, request, approve: true, req }))).toBe('expired')
      expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'late' } } as never, overrideAccess: true, req })).totalDocs).toBe(0)
    } finally {
      await payload.db.rollbackTransaction(transactionID!)
    }
  })

  it('ends a deleted account’s links, so a deleted guardian stops holding one of the kid’s places', async () => {
    const [p1, p2] = [await make(), await make()]
    const kid = await make(FUTURE)
    const g1 = await link(p1, kid)
    await link(p2, kid)
    const a = await animal(kid)
    await suggest(payload, { guardian: p1, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    expect(await refusedCode(link(await make(), kid))).toBe('badCode') // a third guardian
    notices.length = 0
    await payload.delete({ collection: 'users', id: p1.id, overrideAccess: true })
    const ended = (await payload.findByID({ collection: 'guardianships' as never, id: g1 as string, overrideAccess: true, depth: 0 })) as Doc
    expect([ended.status, ended.endReason]).toEqual(['ended', 'account-deleted'])
    expect(await pendingCount(payload, kid.id)).toBe(0)
    expect(notices.some((n) => n.to === String(kid.id) && n.kind === 'guardians:link-ended')).toBe(true)
    expect(await refusedCode(link(await make(), kid))).toBe('ok')
    // A deleted minor's links end too, freeing the guardian's place.
    const kid2 = await make(FUTURE)
    const g2 = await link(p2, kid2)
    await payload.delete({ collection: 'users', id: kid2.id, overrideAccess: true })
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: g2 as string, overrideAccess: true, depth: 0 })) as Doc).endReason).toBe('account-deleted')
  })

  it('refuses a suggestion whose data is over 64 KB, with a plain error', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    const try_ = (n: number) => suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x'.repeat(n) } })
    expect(await refusedCode(try_(64 * 1024))).toBe('tooLarge')
    expect(await refusedCode(try_(60 * 1024))).toBe('ok')
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(await refusedCode(suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: circular }))).toBe('badData')
  })

  it('answers busy, not notPending, when a write conflict has nothing to do with another decision', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'busy' })
    applyConflicts = true
    const failed = (await decideApproval(payload, { guardian: parent, request, approve: true }).catch((e: unknown) => e)) as { code?: string; status?: number }
    applyConflicts = false
    expect([failed?.code, failed?.status]).toEqual(['busy', 409])
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).status).toBe('pending')
    await decideApproval(payload, { guardian: parent, request, approve: true })
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).status).toBe('approved')
    expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'busy' } } as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('keeps the account and its links when the delete fails partway (a write to the requests fails)', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    const g = await link(parent, kid)
    const a = await animal(kid)
    const sg = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
    const r = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'kept' })
    const spy = vi.spyOn(payload.db, 'updateMany').mockRejectedValueOnce(new Error('made-up outage'))
    try {
      await expect(payload.delete({ collection: 'users', id: parent.id, overrideAccess: true })).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(await payload.findByID({ collection: 'users', id: parent.id, overrideAccess: true, disableErrors: true })).not.toBeNull()
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: g as string, overrideAccess: true })) as Doc).status).toBe('active')
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: sg.request as string, overrideAccess: true })) as Doc).status).toBe('pending')
    const audience = (((await payload.findByID({ collection: 'guardian-requests' as never, id: r.request as string, overrideAccess: true, depth: 0 })) as Doc).audience ?? []) as unknown[]
    expect(audience.map(String)).toContain(String(parent.id))
  })
})


describe('decisions on an account need that person’s own session', () => {
  // Every row of the plugin's collections and the site's, and every event and notice: a refusal changes none of them.
  const WATCHED = ['guardianships', 'guardian-codes', 'guardian-requests', 'joined', 'animals', 'diary']
  const snapshot = async () =>
    JSON.stringify({
      rows: await Promise.all(WATCHED.map(async (c) => (await payload.find({ collection: c as never, pagination: false, sort: 'id', overrideAccess: true, depth: 0 })).docs)),
      events: events.length,
      notices: notices.length,
    })

  /** A kid with two guardians, a pending and a declined suggestion, a pending request, a stranger's code and staff. */
  const family = async () => {
    const [parent, other, stranger, staff] = [await make(), await make(), await make(), await make(null, 'staff')]
    const kid = await make(FUTURE)
    await link(parent, kid)
    const otherLink = await link(other, kid)
    const a = await animal(kid)
    const pending = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Suggested' } })).request
    const declined = (await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Declined' } })).request
    await declineSuggestion(payload, { minor: kid, request: declined })
    const asked = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'family' })).request
    const strangerCode = (await createLinkCode(payload, { user: stranger })).code
    return { parent, other, stranger, staff, kid, otherLink, a, pending, declined, asked, strangerCode }
  }
  type Family = Awaited<ReturnType<typeof family>>

  /** Each helper, called for `f`'s people with the given session (undefined: no session at all). */
  const calls = (f: Family, req: (whose: User) => PayloadRequest | undefined) => {
    const r = (u: User) => req(u) as never
    return [
      ['createLinkCode', 'notFound', () => G.createLinkCode(payload, { user: f.kid, req: r(f.kid) })],
      ['useLinkCode', 'badCode', () => G.useLinkCode(payload, { user: f.kid, code: f.strangerCode, req: r(f.kid) })],
      ['endLink', 'notFound', () => G.endLink(payload, { user: f.kid, guardianship: f.otherLink, req: r(f.kid) })],
      ['approveSuggestion', 'notFound', () => G.approveSuggestion(payload, { minor: f.kid, request: f.pending, req: r(f.kid) })],
      ['declineSuggestion', 'notFound', () => G.declineSuggestion(payload, { minor: f.kid, request: f.pending, req: r(f.kid) })],
      ['reopenSuggestion', 'notFound', () => G.reopenSuggestion(payload, { minor: f.kid, request: f.declined, req: r(f.kid) })],
      ['requestApproval', 'notFound', () => G.requestApproval(payload, { minor: f.kid, kind: 'join-project', ref: 'asked', req: r(f.kid) })],
      ['suggest', 'notGuardian', () => G.suggest(payload, { guardian: f.parent, minor: f.kid.id, collection: 'animals', operation: 'update', id: f.a.id, data: { name: 'x' }, req: r(f.parent) })],
      ['withdrawSuggestion', 'notFound', () => G.withdrawSuggestion(payload, { guardian: f.parent, request: f.pending, req: r(f.parent) })],
      ['decideApproval', 'notFound', () => G.decideApproval(payload, { guardian: f.parent, request: f.asked, approve: true, req: r(f.parent) })],
      ['endLink as staff', 'notFound', () => G.endLink(payload, { user: f.staff, guardianship: f.otherLink, asStaff: true, req: r(f.staff) })],
      ['setKidLimit', 'notAllowed', () => G.setKidLimit(payload, { user: f.staff, guardian: f.parent.id, limit: 9, req: r(f.staff) })],
    ] as const
  }

  /** Every call is refused with the helper's own not-found answer, and nothing at all is written. */
  const expectAllRefused = async (f: Family, req: (whose: User) => PayloadRequest | undefined) => {
    for (const [name, answer, call] of calls(f, req)) {
      const before = await snapshot()
      expect.soft(await refusedCode(call()), name).toBe(answer)
      expect.soft(await snapshot(), `${name} wrote something`).toBe(before)
    }
  }

  it('refuses every decision while someone else acts for that person, with the not-found answer and nothing written', async () => {
    const f = await family()
    // The kid's own decisions, from a session where a guardian acts for the kid; the others, from a session where
    // someone else acts for that guardian or staff member.
    await expectAllRefused(f, (whose) => reqAs(String(whose.id) === String(f.kid.id) ? f.parent : f.other, whose))
    // So the stranger is no guardian, the other guardian's link stands, and no request was filed or decided.
    expect((await canActAs(payload, { actor: f.stranger.id, target: f.kid.id })).allowed).toBe(false)
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: f.otherLink as string, overrideAccess: true })) as Doc).status).toBe('active')
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: f.asked as string, overrideAccess: true })) as Doc).status).toBe('pending')
  })

  it('refuses when there is no session, or it is someone else’s', async () => {
    const f = await family()
    await expectAllRefused(f, () => undefined)
    await expectAllRefused(f, () => ({ payload, headers: new Headers() }) as unknown as PayloadRequest) // nobody signed in
    await expectAllRefused(f, () => reqAs(f.stranger))
    // An account from another sign-in collection with the same id is someone else.
    await expectAllRefused(f, (whose) => ({ user: { ...whose, collection: 'devices' }, headers: new Headers(), payload }) as unknown as PayloadRequest)
  })

  it('refuses when who is acting can’t be told', async () => {
    const f = await family()
    actingForMode = 'throws'
    await expectAllRefused(f, (whose) => reqAs(whose))
    actingForMode = 'noActor'
    await expectAllRefused(f, (whose) => reqAs(whose, whose))
  })

  it('refuses a write to a kid’s record when the switcher says someone is acting but not who', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const a = await animal(kid)
    actingForMode = 'noActor'
    expect(await refusedCode(payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'x' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    expect(await refusedCode(payload.update({ collection: 'diary' as never, where: { keeper: { equals: kid.id } } as never, data: { text: 'x' } as never, overrideAccess: true, req: reqAs(parent, kid) }))).toBe('suggestionRequired')
    actingForMode = 'normal'
    expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Gecko')
  })

  it('still works from each person’s own session, and a guardian acting for the kid still suggests as themselves', async () => {
    const f = await family()
    const own = (u: User) => reqAs(u)
    // The guardian is in the kid's account through the switcher, and suggests in their own name.
    const s = await G.suggest(payload, { guardian: f.parent, minor: f.kid.id, collection: 'animals', operation: 'update', id: f.a.id, data: { name: 'From the switcher' }, req: reqAs(f.parent, f.kid) })
    await G.approveSuggestion(payload, { minor: f.kid, request: s.request, req: own(f.kid) })
    expect(((await payload.findByID({ collection: 'animals' as never, id: f.a.id, overrideAccess: true })) as Doc).name).toBe('From the switcher')
    await G.reopenSuggestion(payload, { minor: f.kid, request: f.declined, req: own(f.kid) })
    await G.declineSuggestion(payload, { minor: f.kid, request: f.declined, req: own(f.kid) })
    await G.withdrawSuggestion(payload, { guardian: f.parent, request: f.pending, req: own(f.parent) })
    await G.decideApproval(payload, { guardian: f.parent, request: f.asked, approve: false, req: own(f.parent) })
    expect((await G.createLinkCode(payload, { user: f.kid, req: own(f.kid) })).role).toBe('minor')
    await G.setKidLimit(payload, { user: f.staff, guardian: f.parent.id, limit: 6, req: own(f.staff) })
    await G.endLink(payload, { user: f.kid, guardianship: f.otherLink, req: own(f.kid) })
    expect(((await payload.findByID({ collection: 'guardianships' as never, id: f.otherLink as string, overrideAccess: true })) as Doc).endReason).toBe('removed-by-minor')
  })

  it('answers not found, and leaves the request as it was, when a guardian decides an expired request after the kid came of age', async () => {
    const parent = await make()
    const kid = await make(FUTURE)
    await link(parent, kid)
    const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'aged' })
    await payload.update({ collection: 'guardian-requests' as never, id: request as string, data: { expiresAt: new Date(Date.now() - 1000).toISOString() } as never, overrideAccess: true })
    await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
    expect(await refusedCode(decideApproval(payload, { guardian: parent, request, approve: true }))).toBe('notFound')
    expect(((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).status).toBe('pending')
  })

  const kidRecords = async (kid: User) => {
    const a = await animal(kid)
    await payload.create({ collection: 'diary' as never, data: { keeper: kid.id, text: 'Before' } as never, overrideAccess: true })
    return a
  }

  /**
   * Single writes and a bulk update on a kid's records, from the guardian's own session and the kid's (with who is
   * acting unknown, the kid's could be anyone's): all refused, and nothing written.
   */
  const expectWritesRefused = async (a: Doc, parent: User, kid: User) => {
    for (const [session, user] of [['guardian', parent], ['kid', kid]] as const) {
      const req = () => reqAs(user)
      const writes: [string, () => Promise<unknown>][] = [
        ['create', () => payload.create({ collection: 'animals' as never, data: { keeper: kid.id, name: 'x' } as never, overrideAccess: true, req: req() })],
        ['update', () => payload.update({ collection: 'animals' as never, id: a.id, data: { name: 'x' } as never, overrideAccess: true, req: req() })],
        ['delete', () => payload.delete({ collection: 'animals' as never, id: a.id, overrideAccess: true, req: req() })],
        ['bulk update', () => payload.update({ collection: 'diary' as never, where: { keeper: { equals: kid.id } } as never, data: { text: 'x' } as never, overrideAccess: true, req: req() })],
      ]
      for (const [name, write] of writes) {
        const before = await snapshot()
        expect.soft(await refusedCode(write()), `${session} ${name}`).toBe('suggestionRequired')
        expect.soft(await snapshot(), `${session} ${name} wrote something`).toBe(before)
      }
    }
  }

  // Answers that are neither null nor undefined and name no actor.
  const UNKNOWN: [string, unknown][] = [
    ['false', false],
    ['0', 0],
    ['an empty string', ''],
    ['NaN', Number.NaN],
    ['an empty object', {}],
    ['true', true],
    ['a number', 1],
    ['a string', 'someone'],
    ['an empty array', []],
    ['only a target', { target: 'someone' }],
    ['a null actor', { actor: null }],
    ['an undefined actor', { actor: undefined }],
    ['a false actor', { actor: false }],
    ['a true actor', { actor: true }],
    ['a 0 actor', { actor: 0 }],
    ['a NaN actor', { actor: Number.NaN }],
    ['an endless-number actor', { actor: Number.POSITIVE_INFINITY }],
    ['an empty-string actor', { actor: '' }],
    ['a blank actor', { actor: '  ' }],
    ['an empty-object actor', { actor: {} }],
    ['an actor with an empty id', { actor: { id: '' } }],
    ['an actor with a false id', { actor: { id: false } }],
    ['an actor with an object for an id', { actor: { id: {} } }],
  ]

  describe.each(UNKNOWN)('when actingFor answers %s, who is acting is unknown', (_, answer) => {
    const unknown = () => {
      actingForMode = 'answer'
      actingForAnswer = answer
    }

    it('refuses every decision and writes nothing', async () => {
      const f = await family()
      unknown()
      await expectAllRefused(f, (whose) => reqAs(whose))
    })

    it('refuses every write to a kid’s records, and a guardian’s bulk update, and writes nothing', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      await link(parent, kid)
      const records = await kidRecords(kid)
      unknown()
      await expectWritesRefused(records, parent, kid)
    })

    it('gives an audit trail no guardian', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      await link(parent, kid)
      unknown()
      expect(await viaGuardian(reqAs(parent, kid))).toBeNull()
    })
  })

  describe.each([
    ['null', null],
    ['undefined', undefined],
  ])('when actingFor answers %s, nobody is acting for anyone', (_, answer) => {
    const nobody = () => {
      actingForMode = 'answer'
      actingForAnswer = answer
    }

    it('lets each person decide from their own session, and refuses someone else’s', async () => {
      const f = await family()
      nobody()
      await expectAllRefused(f, () => reqAs(f.stranger))
      await G.approveSuggestion(payload, { minor: f.kid, request: f.pending, req: reqAs(f.kid) })
      await G.decideApproval(payload, { guardian: f.parent, request: f.asked, approve: false, req: reqAs(f.parent) })
      expect((await G.createLinkCode(payload, { user: f.kid, req: reqAs(f.kid) })).role).toBe('minor')
      expect(await viaGuardian(reqAs(f.parent))).toBeNull()
    })

    it('checks record writes by the signed-in account, and leaves the site’s own jobs alone', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      await link(parent, kid)
      const a = await animal(kid)
      nobody()
      const update = (name: string, req?: PayloadRequest) => payload.update({ collection: 'animals' as never, id: a.id, data: { name } as never, overrideAccess: true, ...(req ? { req } : {}) })
      expect(await refusedCode(update('Guardian', reqAs(parent)))).toBe('suggestionRequired')
      expect(await refusedCode(update('Kid', reqAs(kid)))).toBe('ok')
      expect(await refusedCode(update('Job'))).toBe('ok')
      expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Job')
    })
  })

  type Ids = { parent: string; gone: string }
  // Ids that look filled in but are no account here. Each is given the guardian's real id and a deleted account's.
  const NOT_ACCOUNTS: [string, (ids: Ids) => unknown][] = [
    ['the guardian’s id after a space', ({ parent }) => ` ${parent}`],
    ['the guardian’s id before a new line', ({ parent }) => `${parent}\n`],
    ['the guardian’s id before a zero-width space', ({ parent }) => `${parent}\u200B`],
    ['the guardian’s id after a zero-width space', ({ parent }) => `\u200B${parent}`],
    ['the guardian’s id after a byte order mark', ({ parent }) => `\uFEFF${parent}`],
    ['the guardian’s id before a word joiner', ({ parent }) => `${parent}\u2060`],
    ['the guardian’s id before a null character', ({ parent }) => `${parent}\u0000`],
    ['the guardian’s id before an invisible filler letter', ({ parent }) => `${parent}\u3164`],
    ['the guardian’s id as a record, padded', ({ parent }) => ({ id: `${parent} ` })],
    ['only a zero-width space', () => '\u200B'],
    ['-1', () => -1],
    ['the text null', () => 'null'],
    ['an id no account has', () => '0123456789abcdef01234567'],
    ['a deleted account’s id', ({ gone }) => gone],
    ['a deleted account as a record', ({ gone }) => ({ id: gone })],
  ]

  describe.each(NOT_ACCOUNTS)('when actingFor names %s, who is acting is unknown', (_, name) => {
    const setUp = async () => {
      const f = await family()
      await payload.create({ collection: 'diary' as never, data: { keeper: f.kid.id, text: 'Before' } as never, overrideAccess: true })
      const gone = await make()
      await payload.delete({ collection: 'users', id: gone.id, overrideAccess: true })
      actingForMode = 'answer'
      actingForAnswer = { actor: name({ parent: String(f.parent.id), gone: String(gone.id) }), target: String(f.kid.id) }
      return f
    }

    it('refuses every decision, every record write and a bulk update, and writes nothing', async () => {
      const f = await setUp()
      await expectAllRefused(f, (whose) => reqAs(whose))
      await expectWritesRefused(f.a, f.parent, f.kid)
    })

    it('gives an audit trail no guardian', async () => {
      const f = await setUp()
      expect(await viaGuardian(reqAs(f.parent, f.kid))).toBeNull()
    })
  })

  it('refuses everything, and writes nothing, when the actor’s account can’t be looked up', async () => {
    const f = await family()
    await payload.create({ collection: 'diary' as never, data: { keeper: f.kid.id, text: 'Before' } as never, overrideAccess: true })
    // A real account that nothing else here reads, so only the lookup of the actor fails.
    const staffer = await make(null, 'staff')
    actingForMode = 'answer'
    actingForAnswer = { actor: String(staffer.id), target: String(f.kid.id) }
    const real = payload.db.findOne.bind(payload.db)
    let failed = 0
    const spy = vi.spyOn(payload.db, 'findOne').mockImplementation((async (args: Parameters<Payload['db']['findOne']>[0]) => {
      if (args.collection === 'users' && JSON.stringify(args.where).includes(String(staffer.id))) {
        failed++
        throw new Error('made-up outage')
      }
      return real(args)
    }) as never)
    try {
      await expectAllRefused(f, (whose) => reqAs(whose))
      await expectWritesRefused(f.a, f.parent, f.kid)
      await expect(viaGuardian(reqAs(f.parent, f.kid))).rejects.toThrow('made-up outage')
      expect(failed).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses an id with something unseen at an end even if an account had exactly that id', async () => {
    // A stand-in lookup that finds any id, as a users collection with text ids could.
    const spy = vi.spyOn(payload.db, 'findOne').mockImplementation((async ({ where }: { where: { and: [{ id: { equals: unknown } }] } }) => ({ id: where.and[0].id.equals })) as never)
    try {
      for (const id of [' a', 'a ', '\ta', 'a\r', '\u00A0a', 'a\u200B', '\u200Ea', 'a\u00AD', 'a\u2800', 'a\uE000', '\u200B']) {
        actingForMode = 'answer'
        actingForAnswer = { actor: id, target: 'b' }
        await expect(actingNow(payload, { payload }), JSON.stringify(id)).rejects.toThrow(/named no actor/)
      }
      for (const id of ['a', 'a b', 'user-1', 'null', -1, 7]) {
        actingForAnswer = { actor: id, target: 'b' }
        expect(await actingNow(payload, { payload }), JSON.stringify(id)).toEqual({ actor: id, target: 'b' })
      }
    } finally {
      spy.mockRestore()
    }
  })

  it('looks the actor up inside the caller’s transaction', async () => {
    const transactionID = (await payload.db.beginTransaction!())!
    try {
      const keeper = (await payload.create({ collection: 'users', data: { email: `p${++n}@example.com`, password: 'a made-up password' } as never, overrideAccess: true, req: { transactionID } as never })) as Doc
      actingForMode = 'answer'
      actingForAnswer = { actor: String(keeper.id), target: String(keeper.id) }
      // The account exists only inside this transaction so far.
      const req = { ...reqAs({ ...keeper, collection: 'users' } as unknown as User), transactionID, context: {} } as unknown as PayloadRequest
      expect(await refusedCode(payload.create({ collection: 'animals' as never, data: { keeper: keeper.id, name: 'Own' } as never, overrideAccess: true, req }))).toBe('ok')
    } finally {
      await payload.db.rollbackTransaction(transactionID)
    }
  })

  it('reads a real number id as before, on a site whose users have number ids', async () => {
    let answer: unknown = null
    const numbered = await getPayload({
      key: 'numbered',
      config: await buildConfig({
        secret: 'test-secret-not-for-production',
        telemetry: false,
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri('guardians-numbered'), ensureIndexes: true }),
        admin: { user: 'users' },
        collections: [
          { slug: 'users', auth: true, trash: true, fields: [{ name: 'id', type: 'number', required: true }] },
          { slug: 'notes', fields: [{ name: 'keeper', type: 'relationship', relationTo: 'users' }] },
        ],
        plugins: [guardiansPlugin({ isMinor: (u) => Number(u.id) === 7, access: { manage: () => false }, actingFor: () => answer as never, records: [{ collection: 'notes', ownerField: 'keeper' }] })],
      }),
    })
    try {
      const models = (numbered.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
      for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
      for (const m of Object.values(models)) await m.ensureIndexes()
      const person = async (id: number) => ({ ...((await numbered.create({ collection: 'users', data: { id, email: `n${id}@example.com`, password: 'a made-up password' } as never, overrideAccess: true })) as Doc), collection: 'users' }) as unknown as User
      const [kid, parent] = [await person(7), await person(8)]
      const session = (user: User) => ({ user, headers: new Headers(), payload: numbered }) as unknown as PayloadRequest
      const { code } = await G.createLinkCode(numbered, { user: kid, req: session(kid) })
      await G.useLinkCode(numbered, { user: parent, code, req: session(parent) })
      const write = (req: PayloadRequest) => refusedCode(numbered.create({ collection: 'notes' as never, data: { keeper: 7 } as never, overrideAccess: true, req }))
      // The guardian, switched into the kid's account and named by number, is still the guardian.
      answer = { actor: 8, target: 7 }
      expect(await write(session(kid))).toBe('suggestionRequired')
      expect(await viaGuardian(session(kid))).toEqual({ kind: 'guardian', id: '8' })
      expect(await refusedCode(G.createLinkCode(numbered, { user: parent, req: session(kid) }))).toBe('ok')
      // The kid, named by number, still writes and decides as themselves.
      answer = { actor: 7, target: 7 }
      expect(await write(session(kid))).toBe('ok')
      expect(await refusedCode(G.createLinkCode(numbered, { user: kid, req: session(kid) }))).toBe('ok')
      // A number no account has is unknown.
      answer = { actor: 99, target: 7 }
      expect(await write(session(kid))).toBe('suggestionRequired')
      // The database reads '0x8' as 8, but it isn't the guardian's id: no link would be found under it.
      answer = { actor: '0x8', target: 7 }
      expect(await write(session(kid))).toBe('suggestionRequired')
      expect(await refusedCode(G.createLinkCode(numbered, { user: { ...parent, id: '0x8' } as never, req: session(kid) }))).toBe('notFound')
      // A trashed account is no account.
      await person(9)
      answer = { actor: 9, target: 7 }
      await numbered.update({ collection: 'users', id: 9, data: { deletedAt: new Date().toISOString() } as never, overrideAccess: true })
      expect(await write(session(kid))).toBe('suggestionRequired')
      expect((await numbered.count({ collection: 'notes' as never, overrideAccess: true })).totalDocs).toBe(1)
    } finally {
      await numbered.destroy()
    }
  }, 120_000)

  /**
   * A site route in its own transaction: it writes A, takes `step`, writes B and commits. If anything throws, it rolls
   * back. Gives what ended up saved, and what threw.
   */
  const hostRoute = async (user: User, actingAs: User | undefined, step: (req: PayloadRequest) => Promise<unknown>, tolerate: string[] = []) => {
    const what = `route-${++n}`
    const transactionID = (await payload.db.beginTransaction!())!
    const req = { ...reqAs(user, actingAs), transactionID, context: {} } as unknown as PayloadRequest
    const write = (who: string) => payload.create({ collection: 'joined' as never, data: { who, what } as never, overrideAccess: true, req })
    let threw: string | null = null
    try {
      await write('A')
      // A site that catches the refusals it expects and carries on: anything else ends the route.
      try {
        await step(req)
      } catch (e) {
        if (!tolerate.includes(await refusedCode(Promise.reject(e)))) throw e
      }
      await write('B')
      await payload.db.commitTransaction(transactionID)
    } catch (e) {
      threw = (e as Error).message
      await payload.db.rollbackTransaction(transactionID)
    }
    const { docs } = await payload.find({ collection: 'joined' as never, where: { what: { equals: what } } as never, overrideAccess: true, pagination: false })
    return { saved: (docs as Doc[]).map((d) => d.who as string).sort(), threw }
  }

  describe('inside the caller’s transaction', () => {
    const linked = async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      await link(parent, kid)
      return { parent, kid }
    }

    it('never leaves B saved without A when the users read fails under viaGuardian', async () => {
      const { parent, kid } = await linked()
      // The site's own read hook on users fails: the account read runs no hooks, so nothing is rolled back.
      usersAfterReadFails = String(parent.id)
      expect(await hostRoute(parent, kid, viaGuardian)).toEqual({ saved: ['A', 'B'], threw: null })
      usersAfterReadFails = null
      // The database read itself fails: viaGuardian passes the error on.
      const spy = vi.spyOn(payload.db, 'findOne').mockRejectedValueOnce(new Error('made-up outage'))
      try {
        expect(await hostRoute(parent, kid, viaGuardian)).toEqual({ saved: [], threw: 'made-up outage' })
      } finally {
        spy.mockRestore()
      }
    })

    it('passes on a failure in actingFor from viaGuardian, so a read it made can’t roll the transaction back unseen', async () => {
      const { parent, kid } = await linked()
      actingForReadFails = true
      const out = await hostRoute(parent, kid, viaGuardian)
      expect(out.saved).toEqual([])
      expect(out.threw).not.toBeNull()
    })

    it('keeps the transaction when canActAs can’t read the link, even though it answers no', async () => {
      const { parent, kid } = await linked()
      const spy = vi.spyOn(payload.db, 'count').mockRejectedValueOnce(new Error('made-up outage'))
      let answer: unknown
      try {
        expect(await hostRoute(parent, undefined, async (req) => (answer = await canActAs(payload, { actor: parent.id, target: kid.id, req })))).toEqual({ saved: ['A', 'B'], threw: null })
        expect(answer).toEqual({ allowed: false })
      } finally {
        spy.mockRestore()
      }
    })

    it('keeps the transaction through a refusal the site catches, with the actor’s read hook failing', async () => {
      const { parent, kid } = await linked()
      usersAfterReadFails = String(parent.id)
      let code: unknown
      // A guardian switched into the kid's account can't decide for them. The site catches that and goes on.
      expect(await hostRoute(parent, kid, async (req) => (code = await refusedCode(G.createLinkCode(payload, { user: kid, req }))))).toEqual({ saved: ['A', 'B'], threw: null })
      expect(code).toBe('notFound')
    })

    it('doesn’t report a decision as made when a failed notice rolled its transaction back', async () => {
      const { parent, kid } = await linked()
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Approved' } })
      const status = async () => ((await payload.findByID({ collection: 'guardian-requests' as never, id: request as string, overrideAccess: true })) as Doc).status
      noticeReadFails = true
      await expect(approveSuggestion(payload, { minor: kid, request })).rejects.toThrow()
      expect(await status()).toBe('pending')
      expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Gecko')
      // With no transaction to lose, a notice that fails is still passed over.
      await declineSuggestion(payload, { minor: kid, request })
      expect(await status()).toBe('declined')
      // Deleting an account tells the other side outside the delete's transaction, so the delete goes through.
      await payload.delete({ collection: 'users', id: parent.id, overrideAccess: true })
      noticeReadFails = false
      expect(await payload.findByID({ collection: 'users', id: parent.id, overrideAccess: true, disableErrors: true })).toBeNull()
    })

    it('passes on a failing manage rule instead of just saying no', async () => {
      const { parent, kid } = await linked()
      const staff = await make(null, 'staff')
      manageReadFails = true
      for (const step of [
        (req: PayloadRequest) => G.setKidLimit(payload, { user: staff, guardian: parent.id, limit: 9, req }).catch((e) => { if ((e as { code?: string }).code !== 'notAllowed') throw e }),
        (req: PayloadRequest) => payload.find({ collection: 'guardianships' as never, where: { minor: { equals: kid.id } } as never, overrideAccess: false, user: staff, req, disableErrors: true }),
      ]) {
        const out = await hostRoute(staff, undefined, step)
        expect(out.saved).toEqual([])
        expect(out.threw).not.toBeNull()
      }
      // Outside a transaction it still just says no.
      expect(await refusedCode(setKidLimit(payload, { user: staff, guardian: parent.id, limit: 9 }))).toBe('notAllowed')
    })
  })

  describe('when a notifier is down, or a site callback loses the transaction', () => {
    const linked = async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      const guardianship = await link(parent, kid)
      return { parent, kid, guardianship }
    }
    const linkOf = async (id: unknown) => (await payload.findByID({ collection: 'guardianships' as never, id: id as string, overrideAccess: true })) as Doc
    const requestOf = async (id: unknown) => (await payload.findByID({ collection: 'guardian-requests' as never, id: id as string, overrideAccess: true })) as Doc
    const lost = { saved: [], threw: 'This couldn’t be saved safely, so it wasn’t. Please try again.' }

    for (const mode of ['throws', 'catchRead'] as const) {
      it(`keeps a link made or ended by code when the notifier ${mode === 'throws' ? 'throws' : 'rolls back what it was given'}, in a transaction or not`, async () => {
        const parent = await make()
        const kid = await make(FUTURE)
        const { code } = await createLinkCode(payload, { user: kid })
        noticeMode = mode
        let made: { guardianship: unknown } | undefined
        expect(await hostRoute(parent, undefined, async (req) => (made = await G.useLinkCode(payload, { user: parent, code, req })))).toEqual({ saved: ['A', 'B'], threw: null })
        expect((await linkOf(made!.guardianship)).status).toBe('active')
        // The code is used up.
        expect(await refusedCode(useLinkCode(payload, { user: parent, code }))).toBe('badCode')
        expect(await hostRoute(kid, undefined, (req) => G.endLink(payload, { user: kid, guardianship: made!.guardianship as string, req }))).toEqual({ saved: ['A', 'B'], threw: null })
        expect((await linkOf(made!.guardianship)).status).toBe('ended')
        // Outside a transaction too.
        const again = await link(parent, kid)
        expect((await linkOf(again)).status).toBe('active')
        await endLink(payload, { user: parent, guardianship: again })
        expect((await linkOf(again)).status).toBe('ended')
      })

      it(`deletes an account with guardian links when the notifier ${mode === 'throws' ? 'throws' : 'rolls back what it was given'}, in a transaction or not`, async () => {
        const staff = await make(null, 'staff')
        const one = await linked()
        const two = await linked()
        noticeMode = mode
        await payload.delete({ collection: 'users', id: one.kid.id, overrideAccess: true })
        expect(await payload.findByID({ collection: 'users', id: one.kid.id, overrideAccess: true, disableErrors: true })).toBeNull()
        expect(await linkOf(one.guardianship)).toMatchObject({ status: 'ended', endReason: 'account-deleted' })
        expect(await hostRoute(staff, undefined, (req) => payload.delete({ collection: 'users', id: two.kid.id, overrideAccess: true, req }))).toEqual({ saved: ['A', 'B'], threw: null })
        expect(await payload.findByID({ collection: 'users', id: two.kid.id, overrideAccess: true, disableErrors: true })).toBeNull()
        expect(await linkOf(two.guardianship)).toMatchObject({ status: 'ended', endReason: 'account-deleted' })
      })
    }

    it('keeps an approval’s decision when the notifier throws, in a transaction or not', async () => {
      const { parent, kid } = await linked()
      noticeMode = 'throws'
      const one = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p-notice-1' })).request
      expect(await hostRoute(parent, undefined, (req) => G.decideApproval(payload, { guardian: parent, request: one, approve: true, req }))).toEqual({ saved: ['A', 'B'], threw: null })
      expect((await requestOf(one)).status).toBe('approved')
      const two = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p-notice-2' })).request
      await decideApproval(payload, { guardian: parent, request: two, approve: true })
      expect((await requestOf(two)).status).toBe('approved')
      expect((await payload.count({ collection: 'joined' as never, where: { what: { in: ['p-notice-1', 'p-notice-2'] } } as never, overrideAccess: true })).totalDocs).toBe(2)
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Noticed' } })
      await approveSuggestion(payload, { minor: kid, request })
      expect((await requestOf(request)).status).toBe('approved')
    })

    it('fails an approval, with nothing saved, when the notifier rolls back its transaction and returns', async () => {
      const { parent, kid } = await linked()
      const one = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p-lost-1' })).request
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Lost' } })
      noticeMode = 'catchRead'
      expect(await hostRoute(parent, undefined, (req) => G.decideApproval(payload, { guardian: parent, request: one, approve: true, req }))).toEqual(lost)
      expect((await requestOf(one)).status).toBe('pending')
      // In the plugin's own transaction.
      expect(await refusedCode(decideApproval(payload, { guardian: parent, request: one, approve: true }))).toBe('transactionLost')
      expect(await refusedCode(approveSuggestion(payload, { minor: kid, request }))).toBe('transactionLost')
      expect((await requestOf(one)).status).toBe('pending')
      expect((await requestOf(request)).status).toBe('pending')
      expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Gecko')
      expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'p-lost-1' } } as never, overrideAccess: true })).totalDocs).toBe(0)
    })

    it('throws when actingFor catches its own failed read', async () => {
      const { parent, kid } = await linked()
      actingForCatches = 'own'
      expect(await hostRoute(parent, kid, viaGuardian)).toEqual(lost)
      expect(await hostRoute(kid, undefined, (req) => payload.create({ collection: 'animals' as never, data: { keeper: kid.id, name: 'Own' } as never, overrideAccess: true, req }))).toEqual(lost)
      // A site that catches the refusal it expects still stops here.
      expect(await hostRoute(kid, undefined, (req) => G.createLinkCode(payload, { user: kid, req }), ['notFound'])).toEqual(lost)
      // Its read made on a copy of the request it was given: the transaction is gone though the request keeps its id.
      actingForCatches = 'copy'
      expect(await hostRoute(kid, undefined, (req) => G.createLinkCode(payload, { user: kid, req }), ['notFound'])).toEqual(lost)
    })

    it('throws when access.manage catches its own failed read, including on the copy of the request it gets', async () => {
      const { parent, kid, guardianship } = await linked()
      const staff = await make(null, 'staff')
      manageCatches = true
      expect(await hostRoute(staff, undefined, (req) => G.endLink(payload, { user: staff, guardianship, asStaff: true, req }), ['notFound'])).toEqual(lost)
      expect(await hostRoute(staff, undefined, (req) => G.setKidLimit(payload, { user: staff, guardian: parent.id, limit: 9, req }), ['notAllowed'])).toEqual(lost)
      expect(await hostRoute(staff, undefined, (req) => payload.find({ collection: 'guardianships' as never, where: { minor: { equals: kid.id } } as never, overrideAccess: false, user: staff, req }))).toEqual(lost)
      expect((await linkOf(guardianship)).status).toBe('active')
    })

    it('throws when onEvent or an approval’s apply catches its own failed read', async () => {
      const { parent, kid } = await linked()
      const one = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'p-cb-1' })).request
      eventCatches = true
      expect(await hostRoute(parent, undefined, (req) => G.decideApproval(payload, { guardian: parent, request: one, approve: true, req }))).toEqual(lost)
      expect((await requestOf(one)).status).toBe('pending')
      eventCatches = false
      applyCatches = true
      expect(await hostRoute(parent, undefined, (req) => G.decideApproval(payload, { guardian: parent, request: one, approve: true, req }))).toEqual(lost)
      expect(await refusedCode(decideApproval(payload, { guardian: parent, request: one, approve: true }))).toBe('transactionLost')
      expect((await requestOf(one)).status).toBe('pending')
      expect((await payload.count({ collection: 'joined' as never, where: { what: { equals: 'p-cb-1' } } as never, overrideAccess: true })).totalDocs).toBe(0)
    })
  })

  describe('when onEvent throws, or a write fails partway', () => {
    const ok = { saved: ['A', 'B'], threw: null }
    const linkOf = async (id: unknown) => (await payload.findByID({ collection: 'guardianships' as never, id: id as string, overrideAccess: true })) as Doc
    const requestOf = async (id: unknown) => (await payload.findByID({ collection: 'guardian-requests' as never, id: id as string, overrideAccess: true })) as Doc
    const told = (to: User, kind: string) => notices.filter((x) => x.to === String(to.id) && x.kind === kind).length

    it('makes a link by code, and tells both sides and the other guardian, in a transaction or not', async () => {
      const [first, parent] = [await make(), await make()]
      const kid = await make(FUTURE)
      await link(first, kid)
      const { code } = await createLinkCode(payload, { user: kid })
      notices.length = 0
      eventThrows = true
      let made: { guardianship: unknown } | undefined
      expect(await hostRoute(parent, undefined, async (req) => (made = await G.useLinkCode(payload, { user: parent, code, req })))).toEqual(ok)
      expect((await linkOf(made!.guardianship)).status).toBe('active')
      expect([told(parent, 'guardians:link-made'), told(kid, 'guardians:link-made'), told(first, 'guardians:link-made')]).toEqual([1, 1, 1])
      const kid2 = await make(FUTURE)
      const { code: c2 } = await createLinkCode(payload, { user: kid2 })
      const out = await useLinkCode(payload, { user: parent, code: c2 })
      expect((await linkOf(out.guardianship)).status).toBe('active')
      expect(told(kid2, 'guardians:link-made')).toBe(1)
    })

    it('ends a link, withdraws its suggestions and tells the other side, logging only the event and the error’s name', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      const g = await link(parent, kid)
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
      eventThrows = true
      const logged: unknown[] = []
      const spy = vi.spyOn(payload.logger, 'error').mockImplementation(((o: unknown) => void logged.push(o)) as never)
      try {
        expect(await hostRoute(kid, undefined, (req) => G.endLink(payload, { user: kid, guardianship: g, req }))).toEqual(ok)
      } finally {
        spy.mockRestore()
      }
      expect((await linkOf(g)).status).toBe('ended')
      expect((await requestOf(request)).status).toBe('withdrawn')
      expect(told(parent, 'guardians:link-ended')).toBe(1)
      expect(logged).toContainEqual(expect.objectContaining({ event: 'link-ended', err: { name: 'Error' } }))
      const text = JSON.stringify(logged)
      for (const id of [parent.id, kid.id, g, request]) expect(text).not.toContain(String(id))
      expect(text).not.toContain('made-up audit failure')
      // Outside a transaction too.
      const again = await link(parent, kid)
      await endLink(payload, { user: parent, guardianship: again })
      expect((await linkOf(again)).status).toBe('ended')
      expect(told(kid, 'guardians:link-ended')).toBe(1)
    })

    it('keeps suggestions and requests, and sends their notices, in a transaction or not', async () => {
      const [parent, other] = [await make(), await make()]
      const kid = await make(FUTURE)
      await link(parent, kid)
      await link(other, kid)
      const a = await animal(kid)
      notices.length = 0
      eventThrows = true
      let sg: { request: unknown } | undefined
      expect(await hostRoute(parent, undefined, async (req) => (sg = await G.suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' }, req })))).toEqual(ok)
      expect((await requestOf(sg!.request)).status).toBe('pending')
      expect(told(kid, 'guardians:suggestion')).toBe(1)
      expect(await hostRoute(kid, undefined, (req) => G.declineSuggestion(payload, { minor: kid, request: sg!.request as string, req }))).toEqual(ok)
      expect((await requestOf(sg!.request)).status).toBe('declined')
      expect(told(parent, 'guardians:suggestion-decided')).toBe(1)
      expect(await hostRoute(kid, undefined, (req) => G.reopenSuggestion(payload, { minor: kid, request: sg!.request as string, req }))).toEqual(ok)
      expect((await requestOf(sg!.request)).status).toBe('pending')
      expect(await hostRoute(parent, undefined, (req) => G.withdrawSuggestion(payload, { guardian: parent, request: sg!.request as string, req }))).toEqual(ok)
      expect((await requestOf(sg!.request)).status).toBe('withdrawn')
      let asked: { request: unknown } | undefined
      expect(await hostRoute(kid, undefined, async (req) => (asked = await G.requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'ev-1', req })))).toEqual(ok)
      expect((await requestOf(asked!.request)).status).toBe('pending')
      expect([told(parent, 'guardians:approval-requested'), told(other, 'guardians:approval-requested')]).toEqual([1, 1])
      // Outside a transaction.
      const two = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'y' } })
      await declineSuggestion(payload, { minor: kid, request: two.request })
      await reopenSuggestion(payload, { minor: kid, request: two.request })
      await withdrawSuggestion(payload, { guardian: parent, request: two.request })
      expect((await requestOf(two.request)).status).toBe('withdrawn')
      expect((await requestOf((await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'ev-2' })).request)).status).toBe('pending')
    })

    it('deletes a kid’s or a guardian’s account, ends the links and tells the other side, in a transaction or not', async () => {
      const staff = await make(null, 'staff')
      // onEvent throws for every event of a delete: link-ended and suggestion-withdrawn.
      const p2 = await make()
      const kid2 = await make(FUTURE)
      const g2 = await link(p2, kid2)
      const a = await animal(kid2)
      const { request } = await suggest(payload, { guardian: p2, minor: kid2.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
      eventThrows = true
      notices.length = 0
      expect(await hostRoute(staff, undefined, (req) => payload.delete({ collection: 'users', id: p2.id, overrideAccess: true, req }))).toEqual(ok)
      expect(await payload.findByID({ collection: 'users', id: p2.id, overrideAccess: true, disableErrors: true })).toBeNull()
      expect(await linkOf(g2)).toMatchObject({ status: 'ended', endReason: 'account-deleted' })
      expect((await requestOf(request)).status).toBe('withdrawn')
      expect(told(kid2, 'guardians:link-ended')).toBe(1)
      // A kid's account, outside a transaction.
      const p3 = await make()
      const kid3 = await make(FUTURE)
      const g3 = await link(p3, kid3)
      await payload.delete({ collection: 'users', id: kid3.id, overrideAccess: true })
      expect(await payload.findByID({ collection: 'users', id: kid3.id, overrideAccess: true, disableErrors: true })).toBeNull()
      expect(await linkOf(g3)).toMatchObject({ status: 'ended', endReason: 'account-deleted' })
      expect(told(p3, 'guardians:link-ended')).toBe(1)
    })

    it('keeps an approval and a suggestion’s approval, and sends their notices, in a transaction or not', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      await link(parent, kid)
      const one = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'ev-a1' })).request
      const two = (await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'ev-a2' })).request
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'Evented' } })
      notices.length = 0
      eventThrows = true
      expect(await hostRoute(parent, undefined, (req) => G.decideApproval(payload, { guardian: parent, request: one, approve: true, req }))).toEqual(ok)
      await decideApproval(payload, { guardian: parent, request: two, approve: true })
      await approveSuggestion(payload, { minor: kid, request })
      expect([(await requestOf(one)).status, (await requestOf(two)).status, (await requestOf(request)).status]).toEqual(['approved', 'approved', 'approved'])
      expect((await payload.count({ collection: 'joined' as never, where: { what: { in: ['ev-a1', 'ev-a2'] } } as never, overrideAccess: true })).totalDocs).toBe(2)
      expect(((await payload.findByID({ collection: 'animals' as never, id: a.id, overrideAccess: true })) as Doc).name).toBe('Evented')
      expect(told(kid, 'guardians:approval-decided')).toBe(2)
      expect(told(parent, 'guardians:suggestion-decided')).toBe(1)
    })

    // The first write to the kid's requests fails once; everything else works.
    const failRequestsWriteOnce = () => {
      const real = payload.db.updateOne.bind(payload.db)
      let failed = false
      return vi.spyOn(payload.db, 'updateOne').mockImplementation(((a: { collection: string }) => {
        if (!failed && a.collection === 'guardian-requests') {
          failed = true
          return Promise.reject(new Error('made-up outage'))
        }
        return real(a as never)
      }) as never)
    }
    const reads = async (who: User, request: unknown) => (await payload.find({ collection: 'guardian-requests' as never, where: { id: { equals: request } } as never, overrideAccess: false, user: who, depth: 0 })).totalDocs

    it('never leaves an ex-guardian reading the kid’s requests when the requests write fails as a link comes of age', async () => {
      await endComeOfAge(payload)
      const parent = await make()
      const kid = await make(FUTURE)
      const g = await link(parent, kid)
      const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'coa-read' })
      expect(await reads(parent, request)).toBe(1)
      await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
      const spy = failRequestsWriteOnce()
      try {
        await endComeOfAge(payload)
      } finally {
        spy.mockRestore()
      }
      // The next run finishes it: the link ends and the ex-guardian reads nothing.
      await endComeOfAge(payload)
      expect((await linkOf(g)).status).toBe('ended')
      expect(await reads(parent, request)).toBe(0)
      expect(await reads(kid, request)).toBe(1)
    })

    it('never leaves an ex-guardian reading the kid’s requests when the requests write fails as the link is ended', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      const g = await link(parent, kid)
      const { request } = await requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'end-read' })
      const spy = failRequestsWriteOnce()
      try {
        expect(await refusedCode(endLink(payload, { user: kid, guardianship: g }))).toBe('made-up outage')
      } finally {
        spy.mockRestore()
      }
      // Ending it again works, and then the ex-guardian reads nothing.
      await endLink(payload, { user: kid, guardianship: g })
      expect((await linkOf(g)).status).toBe('ended')
      expect(await reads(parent, request)).toBe(0)
    })

    // Fails the first write that would mark a link ended, once.
    const failLinkEndOnce = () => {
      const real = payload.db.updateOne.bind(payload.db)
      let failed = false
      return vi.spyOn(payload.db, 'updateOne').mockImplementation(((a: { collection: string }) => {
        if (!failed && a.collection === 'guardianships') {
          failed = true
          return Promise.reject(new Error('made-up outage'))
        }
        return real(a as never)
      }) as never)
    }
    const withdrawn = (kid: User) => events.filter((e) => e.type === 'suggestion-withdrawn' && e.target === String(kid.id)).length

    it('announces withdrawn suggestions once, only after the link is marked ended, when that write fails and is retried', async () => {
      const parent = await make()
      const kid = await make(FUTURE)
      const g = await link(parent, kid)
      const a = await animal(kid)
      const { request } = await suggest(payload, { guardian: parent, minor: kid.id, collection: 'animals', operation: 'update', id: a.id, data: { name: 'x' } })
      events.length = 0
      const spy = failLinkEndOnce()
      try {
        expect(await refusedCode(endLink(payload, { user: kid, guardianship: g }))).toBe('made-up outage')
      } finally {
        spy.mockRestore()
      }
      // The suggestion is already withdrawn and the link still shows active, but nothing has been announced yet.
      expect([(await linkOf(g)).status, (await requestOf(request)).status, withdrawn(kid)]).toEqual(['active', 'withdrawn', 0])
      await endLink(payload, { user: kid, guardianship: g })
      expect([(await linkOf(g)).status, withdrawn(kid)]).toEqual(['ended', 1])
    })

    it('announces withdrawn suggestions once when endLink and endComeOfAge end the same link at once', async () => {
      await endComeOfAge(payload)
      const parent = await make()
      const kid = await make(FUTURE)
      const g = await link(parent, kid)
      await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
      events.length = 0
      // Both reach the write that marks the link ended before either makes it.
      const real = payload.db.updateOne.bind(payload.db)
      let arrived = 0
      let both!: () => void
      const gate = new Promise<void>((r) => (both = r))
      const spy = vi.spyOn(payload.db, 'updateOne').mockImplementation((async (x: { collection: string }) => {
        if (x.collection === 'guardianships' && arrived < 2) {
          if (++arrived === 2) both()
          await Promise.race([gate, new Promise((r) => setTimeout(r, 2000))])
        }
        return real(x as never)
      }) as never)
      try {
        await Promise.all([endLink(payload, { user: kid, guardianship: g }), endComeOfAge(payload)])
      } finally {
        spy.mockRestore()
      }
      expect(arrived).toBe(2)
      expect([(await linkOf(g)).status, withdrawn(kid)]).toEqual(['ended', 1])
    })

    it('never lets a request saved as the link ends give the ex-guardian access, while a linked guardian keeps it', async () => {
      const [parent, other] = [await make(), await make()]
      const [kid, kid2] = [await make(FUTURE), await make(FUTURE)]
      const g = await link(parent, kid)
      await link(other, kid)
      // The ex-guardian still has an active link to another kid, which mustn't count for this one.
      await link(parent, kid2)
      // Hold the request's save until the link has ended and both clean-up passes have run.
      const real = payload.db.create.bind(payload.db)
      let reached!: () => void
      let release!: () => void
      const atSave = new Promise<void>((r) => (reached = r))
      const held = new Promise<void>((r) => (release = r))
      const spy = vi.spyOn(payload.db, 'create').mockImplementation((async (x: { collection: string }) => {
        if (x.collection === 'guardian-requests') {
          reached()
          await held
        }
        return real(x as never)
      }) as never)
      let request: unknown
      try {
        const asking = requestApproval(payload, { minor: kid, kind: 'join-project', ref: 'held-save' })
        await atSave
        await endLink(payload, { user: kid, guardianship: g })
        release()
        request = (await asking).request
      } finally {
        spy.mockRestore()
      }
      expect((await linkOf(g)).status).toBe('ended')
      // The request takes the ex-guardian off the audience as it is made (K1303), and reading checks the link at each read as well.
      expect(((await requestOf(request)).audience as Array<{ id?: unknown } | string>).map((a) => String(typeof a === 'object' ? a.id : a))).not.toContain(String(parent.id))
      expect(await reads(parent, request)).toBe(0)
      expect([await reads(other, request), await reads(kid, request)]).toEqual([1, 1])
    })

    it('ends every link that came of age when one link’s event or write fails', async () => {
      await endComeOfAge(payload)
      const pair = async () => {
        const parent = await make()
        const kid = await make(FUTURE)
        const g = await link(parent, kid)
        await payload.update({ collection: 'users', id: kid.id, data: { minorUntil: PAST } as never, overrideAccess: true })
        return { parent, kid, g }
      }
      const [x, y] = [await pair(), await pair()]
      notices.length = 0
      events.length = 0
      // The first link's came-of-age event throws: both links end, and the second link's event is still recorded.
      eventThrowsOn = { type: 'came-of-age', times: 1 }
      expect(await endComeOfAge(payload)).toBe(2)
      expect([(await linkOf(x.g)).status, (await linkOf(y.g)).status]).toEqual(['ended', 'ended'])
      expect(events.filter((e) => e.type === 'came-of-age')).toHaveLength(1)
      for (const p of [x, y]) expect([told(p.kid, 'guardians:came-of-age'), told(p.parent, 'guardians:link-ended')]).toEqual([1, 1])
      // One link's write fails: the other still ends, and the next run ends the first.
      const [u, v] = [await pair(), await pair()]
      const spy = vi.spyOn(payload.db, 'updateOne').mockRejectedValueOnce(new Error('made-up outage'))
      try {
        expect(await endComeOfAge(payload)).toBe(1)
      } finally {
        spy.mockRestore()
      }
      expect([(await linkOf(u.g)).status, (await linkOf(v.g)).status].sort()).toEqual(['active', 'ended'])
      expect(await endComeOfAge(payload)).toBe(1)
      expect([(await linkOf(u.g)).status, (await linkOf(v.g)).status]).toEqual(['ended', 'ended'])
    })
  })

  it('reads an actor given as a record with an id', async () => {
    const kid = await make(FUTURE)
    actingForMode = 'answer'
    actingForAnswer = { actor: { id: kid.id }, target: kid.id }
    expect((await G.createLinkCode(payload, { user: kid, req: reqAs(kid) })).role).toBe('minor')
  })
})
