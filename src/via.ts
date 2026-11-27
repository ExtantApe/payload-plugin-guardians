import type { Req } from './types.js'
import { same } from './util.js'
import { actingNow, canActAs, UnknownActor } from './act.js'

/**
 * `{ kind: 'guardian', id }` when the request is a guardian acting for a minor they're linked to (through the
 * site's switcher), else null, including when `actingFor` answers without naming an actor who has an account. It only
 * labels a change. Give it to an audit trail's `via`, so changes made that way say so. If `actingFor` or the actor's
 * account read throws, so does this: a failure may have rolled the caller's transaction back, so it isn't hidden.
 */
export async function viaGuardian(req: Req): Promise<{ kind: 'guardian'; id: string } | null> {
  try {
    const acting = await actingNow(req.payload!, req)
    if (!acting || same(acting.actor, acting.target)) return null
    const act = await canActAs(req.payload!, { actor: acting.actor, target: acting.target })
    return act.allowed && act.via === 'guardian' ? { kind: 'guardian', id: String(acting.actor) } : null
  } catch (error) {
    if (error instanceof UnknownActor) return null
    throw error
  }
}
