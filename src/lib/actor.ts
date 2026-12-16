/** The header by which an automated caller of the API names itself. A label, not an authority. */
export const ACTOR_HEADER = 'x-linewatch-actor'

/** Actors whose GET reads are loopback self-polls. */
export const POLLING_ACTORS: readonly string[] = ['watchdog', 'heartbeat']
