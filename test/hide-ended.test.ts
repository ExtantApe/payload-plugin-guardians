import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createLinkCode, endLink, guardiansPlugin, useLinkCode, type User } from '../src/index.js'

// A made-up install with `hideEndedLinks: true`: the two sides see only active links, managers still see all.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let payload: Payload
let mongo: MongoMemoryReplSet
let n = 0

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('guardians-hide-ended'), ensureIndexes: true }),
      admin: { user: 'users' },
      collections: [{ slug: 'users', auth: true, access: { read: () => true }, fields: [{ name: 'minorUntil', type: 'text' }, { name: 'role', type: 'text' }] }],
      plugins: [
        guardiansPlugin({
          isMinor: (u) => typeof u.minorUntil === 'string' && u.minorUntil > new Date().toISOString().slice(0, 7),
          access: { manage: ({ req }) => (req.user as { role?: string } | null)?.role === 'staff' },
          actingFor: () => null,
          hideEndedLinks: true,
        }),
      ],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const make = async (minorUntil: string | null = null, role = 'member') =>
  ({ ...((await payload.create({ collection: 'users', data: { email: `h${++n}@example.com`, password: 'a made-up password', minorUntil, role } as never, overrideAccess: true })) as Doc), collection: 'users' }) as User
const reqAs = (user: User) => ({ user, headers: new Headers(), payload }) as unknown as PayloadRequest
const link = async (guardian: User, minor: User) => {
  const { code } = await createLinkCode(payload, { user: minor, req: reqAs(minor) })
  return (await useLinkCode(payload, { user: guardian, code, req: reqAs(guardian) })).guardianship
}
const read = async (who: User) => (await payload.find({ collection: 'guardianships' as never, overrideAccess: false, user: who as never, pagination: false })).docs as Doc[]
const ids = (docs: Doc[]) => docs.map((d) => String(d.id)).sort()

describe('hideEndedLinks', () => {
  it('shows each side only its active links, and managers every link', async () => {
    const parent = await make()
    const kid = await make('2099-01')
    const staff = await make(null, 'staff')
    const stranger = await make()
    const kept = await link(parent, kid)
    const gone = await link(await make(), kid)
    expect(ids(await read(kid))).toEqual([String(kept), String(gone)].sort())
    await endLink(payload, { user: kid, guardianship: gone, req: reqAs(kid) })
    expect(ids(await read(kid))).toEqual([String(kept)])
    expect(ids(await read(parent))).toEqual([String(kept)])
    const ended = (await payload.find({ collection: 'guardianships' as never, where: { status: { equals: 'ended' } } as never, overrideAccess: true })).docs as Doc[]
    expect(ids(ended)).toContain(String(gone)) // kept, only hidden
    expect(ids(await read(staff))).toEqual(expect.arrayContaining([String(kept), String(gone)]))
    expect(await read(stranger)).toEqual([])
  })

  it('hides an ended link from the guardian who ended it too', async () => {
    const parent = await make()
    const kid = await make('2099-01')
    const id = await link(parent, kid)
    await endLink(payload, { user: parent, guardianship: id, req: reqAs(parent) })
    expect(await read(parent)).toEqual([])
    expect(await read(kid)).toEqual([])
  })
})
