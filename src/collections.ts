import type { Access, CollectionConfig, CollectionSlug, Where } from 'payload'

import type { Resolved } from './types.js'
import { hostCall, idOf, managerSays, safeError, sys } from './util.js'

const nobody: Access = () => false
const isManager = (o: Resolved) => async (args: Parameters<Access>[0]) => managerSays(args.req.payload, o.manage, args)

/**
 * The two sides of a link or request, and managers. Others see nothing. With `activeOnly`, the two sides see only active links. If the manage rule throws, nobody does; if
 * it lost the caller's transaction, the read fails (`TransactionLost`). `linked` fields (a request's audience) only
 * count for the minors the reader has an active link to now, read from saved data at each check: a stale audience
 * entry, such as one saved by a request that raced the link ending, gives no access. If that read fails, they don't
 * count.
 */
const sides =
  (o: Resolved, fields: string[], linked: string[] = [], activeOnly = false): Access =>
  async (args) => {
    const out = await hostCall(args.req.payload, [args.req], () => o.manage(args))
    if (!out.ok) {
      args.req.payload.logger.error({ err: { name: (out.error as Error)?.name }, msg: 'guardians: access.manage failed, so this read is refused' })
      return false
    }
    if (out.value === true) return true
    const u = args.req.user
    if (!u || u.collection !== o.users) return false
    const or: Where[] = fields.map((f) => ({ [f]: { equals: u.id } }))
    if (linked.length) {
      const minors = await linkedMinors(o, args.req.payload, u.id)
      if (minors.length) for (const f of linked) or.push({ and: [{ [f]: { equals: u.id } }, { minor: { in: minors } }] })
    }
    const own: Where = { or }
    return activeOnly ? { and: [{ status: { equals: 'active' } }, own] } : own
  }

/** The minors a guardian has an active link to, outside any transaction. Empty if the read fails. */
async function linkedMinors(o: Resolved, payload: Parameters<Access>[0]['req']['payload'], guardian: unknown): Promise<unknown[]> {
  try {
    const links = await payload.find({ collection: o.guardianships as CollectionSlug, where: { and: [{ guardian: { equals: guardian } }, { status: { equals: 'active' } }] }, pagination: false, ...sys })
    return links.docs.map((d) => idOf((d as Record<string, unknown>).minor)).filter((m) => m != null)
  } catch (error) {
    payload.logger.error({ err: safeError(error), msg: 'guardians: active links could not be read, so audience access is refused' })
    return []
  }
}

const who = (name: string, o: Resolved) => ({ name, type: 'relationship' as const, relationTo: o.users as never, admin: { readOnly: true } })

export const guardianshipsCollection = (o: Resolved): CollectionConfig => ({
  slug: o.guardianships,
  labels: { singular: 'Guardianship', plural: 'Guardianships' },
  admin: { group: o.adminGroup, defaultColumns: ['guardian', 'minor', 'status', 'startedAt', 'endedAt'] },
  // Every change goes through the plugin's functions, which check the person. Ended links are kept.
  access: { read: sides(o, ['guardian', 'minor'], [], o.hideEndedLinks), create: nobody, update: nobody, delete: nobody },
  timestamps: true,
  indexes: [{ fields: ['minor', 'status'] }, { fields: ['guardian', 'status'] }],
  fields: [
    { ...who('guardian', o), required: true, index: true },
    { ...who('minor', o), required: true, index: true },
    { name: 'status', type: 'select', options: ['active', 'ended'], required: true, index: true },
    { name: 'startedAt', type: 'date', required: true },
    { name: 'endedAt', type: 'date' },
    { name: 'endReason', type: 'select', options: ['came-of-age', 'removed-by-guardian', 'removed-by-minor', 'removed-by-staff', 'account-deleted'] },
    who('madeBy', o),
    who('endedBy', o),
    { name: 'kidLimit', type: 'number', min: 1, max: 50, admin: { readOnly: true, description: 'Set by staff with setKidLimit.' }, access: { read: isManager(o) } },
  ],
})

export const codesCollection = (o: Resolved): CollectionConfig => ({
  slug: o.codes,
  admin: { hidden: true },
  access: { read: nobody, create: nobody, update: nobody, delete: nobody },
  timestamps: true,
  fields: [
    { name: 'hash', type: 'text', required: true, unique: true, index: true },
    { ...who('creator', o), required: true, index: true },
    { name: 'role', type: 'select', options: ['guardian', 'minor'], required: true, admin: { description: 'The creator’s side of the link.' } },
    { name: 'expiresAt', type: 'date', required: true, index: true },
    { name: 'usedAt', type: 'date' },
  ],
})

export const requestsCollection = (o: Resolved): CollectionConfig => ({
  slug: o.requests,
  labels: { singular: 'Guardian request', plural: 'Guardian requests' },
  admin: { group: o.adminGroup, defaultColumns: ['direction', 'kind', 'minor', 'status', 'createdAt'] },
  // The minor, and while they're linked to that minor, the guardian who suggested (to-minor) and the guardians a request
  // went to. A suggestion names the minor, so a guardian whose link has ended stops reading what they suggested.
  access: { read: sides(o, ['minor'], ['guardian', 'audience']), create: nobody, update: nobody, delete: nobody },
  timestamps: true,
  indexes: [{ fields: ['minor', 'status'] }],
  fields: [
    { name: 'direction', type: 'select', options: ['to-minor', 'to-guardian'], required: true, index: true },
    { name: 'kind', type: 'text', required: true },
    { ...who('minor', o), required: true, index: true },
    { ...who('guardian', o), index: true, admin: { readOnly: true, description: 'The guardian who suggested it (to-minor only).' } },
    { name: 'status', type: 'select', options: ['pending', 'approved', 'declined', 'withdrawn', 'expired'], required: true, index: true },
    { name: 'audience', type: 'relationship', relationTo: o.users as never, hasMany: true, index: true, admin: { readOnly: true, description: 'The guardians a request to a guardian went to.' } },
    { name: 'summary', type: 'text' },
    { name: 'ref', type: 'text', admin: { description: 'What a to-guardian request is about (a project id, say).' } },
    { name: 'collectionSlug', type: 'text' },
    { name: 'operation', type: 'select', options: ['create', 'update', 'delete'] },
    { name: 'recordId', type: 'text' },
    // The suggested change: only the two sides and managers read it (the collection's read already says so).
    { name: 'data', type: 'json' },
    { name: 'baseUpdatedAt', type: 'date', admin: { hidden: true } },
    { name: 'suggestedAt', type: 'date', required: true },
    { name: 'expiresAt', type: 'date' },
    { name: 'decidedAt', type: 'date' },
    // Who decided: managers only, so it never widens who reads a request.
    { ...who('decidedBy', o), access: { read: isManager(o) } },
    { name: 'appliedId', type: 'text', admin: { description: 'The record an approved create made.' } },
  ],
})
