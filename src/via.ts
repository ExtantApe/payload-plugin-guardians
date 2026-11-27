import type { Req } from './types.js'
import { same } from './util.js'
import { actingNow, canActAs } from './act.js'

/**
 * `{ kind: 'guardian', id }` when the request is a guardian acting for a minor they're linked to (through the
 * site's switcher), else null, including when who is acting is unknown. It only labels a change. Give it to an
 * audit trail's `via`, so changes made that way say so.
 */
export async function viaGuardian(req: Req): Promise<{ kind: 'guardian'; id: string } | null> {
  try {
    const acting = await actingNow(req.payload!, req)
    if (!acting || same(acting.actor, acting.target)) return null
    const act = await canActAs(req.payload!, { actor: acting.actor, target: acting.target })
    return act.allowed && act.via === 'guardian' ? { kind: 'guardian', id: String(acting.actor) } : null
  } catch {
    return null
  }
}
