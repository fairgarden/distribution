/**
 * How a rotated secret is kept in the environment, for the apps that read it
 * and `fg-dist env rotate`, which writes it.
 *
 * A secret is never read back once it is set: on Vercel it is a sensitive
 * variable, which only a deployment can see. So rotating it cannot keep the
 * old value by reading it and writing it next to the new one. Instead it has
 * three slots, `NAME_A`, `NAME_B` and `NAME_C`, taken in turn, and a pointer —
 * a letter, and no secret — says which is in use: `FG_MEMBERS_ROTATION` for
 * `FG_MEMBERS_SECRET` (see `pointerVariable`). With it at B:
 *
 *     A  before   opens what it sealed, and seals nothing more
 *     B  in use   seals, signs and sends
 *     C  next     opens only, until the pointer reaches it
 *
 * A value is handed out before it is used, so there is never one in use that
 * a running deployment has not heard of, however long a release takes to reach
 * them all, nor one a deployment rolled back to cannot open. Rotating points at
 * the next, which every deployment has by then, and puts the one after it in
 * the slot of the one before, whose time is over.
 *
 * So an app has until the next rotation to seal again whatever it keeps that
 * the one before sealed: `secretsOf` says which that is.
 *
 * A plain `NAME` is a secret set by hand — several values, newest first, if it
 * is being rotated by hand. Alongside the slots it is still accepted after
 * them: the value from before rotating began, which the next rotation removes.
 *
 * Imported by the apps, so it keeps to nothing but itself.
 */

export const SLOTS = ['A', 'B', 'C'] as const
export type Slot = (typeof SLOTS)[number]

export const isSlot = (value: string | undefined): value is Slot => (SLOTS as readonly (string | undefined)[]).includes(value)

/** The slot whose turn is after one's. */
export const nextSlot = (slot: Slot): Slot => SLOTS[(SLOTS.indexOf(slot) + 1) % SLOTS.length]

export const slotVariable = (name: string, slot: Slot): string => `${name}_${slot}`
/** What makes a part of a variable's name read as a secret's. */
const SECRET_WORDS = /SECRET|KEY|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL/

/**
 * The variable saying which slot is in use: the secret's name without the
 * parts that read as a secret's, and `_ROTATION`. It is readable — a letter
 * — so it is named for no secret: Vercel flags a readable variable whose name
 * looks like one. `FG_MEMBERS_SECRET` → `FG_MEMBERS_ROTATION`.
 */
export const pointerVariable = (name: string): string =>
  [...name.split('_').filter((part) => part && !SECRET_WORDS.test(part)), 'ROTATION'].join('_')

const values = (value: string | undefined): string[] =>
  (value ?? '').split(/[\s,]+/).filter(Boolean)

export interface Secrets {
  /** The one to seal, sign and send with; undefined when there is none. */
  current: string | undefined
  /**
   * The ones before it, the latest first: accepted until a rotation takes
   * their place, so what they sealed and is kept is to be sealed again.
   */
  retired: string[]
  /**
   * Handed out but not in use yet: accepted, as a deployment ahead of this one
   * may be using it, and what it sealed is to be left as it is.
   */
  upcoming: string[]
}

/** A secret's values, by what each is for. */
export const secretsOf = (name: string, source: Record<string, string | undefined> = process.env): Secrets => {
  const pointer = source[pointerVariable(name)]?.trim()
  const plain = values(source[name])
  const inSlot = (slot: Slot) => source[slotVariable(name, slot)]?.trim() || undefined
  const only = (found: Array<string | undefined>, ...others: string[]) => [
    ...new Set(found.filter((value): value is string => value !== undefined && !others.includes(value))),
  ]

  if (!isSlot(pointer)) {
    // Set by hand, with the first slot handed out beside it or not. A slot
    // with neither is one a setup stopped short of, and no secret at all.
    const [current, ...retired] = plain
    if (current === undefined) return { current, retired, upcoming: [] }
    return { current, retired, upcoming: only(SLOTS.map(inSlot), ...plain) }
  }

  const next = nextSlot(pointer)
  // With two slots set, and the third never, the other is the one before: from
  // when there were only two.
  const two = inSlot('C') === undefined
  const others = only([inSlot(nextSlot(next)), ...(two ? [inSlot(next)] : []), ...plain], inSlot(pointer) ?? '')
  // A pointer at nothing: the one before is better than none.
  const [current, ...retired] = inSlot(pointer) === undefined ? others : [inSlot(pointer), ...others]
  return { current, retired: retired as string[], upcoming: two ? [] : only([inSlot(next)], current ?? '', ...others) }
}

/** Every value of a secret, the one in use first, then every other still accepted. */
export const secretValues = (
  name: string,
  source: Record<string, string | undefined> = process.env
): string[] => {
  const { current, retired, upcoming } = secretsOf(name, source)
  return current === undefined ? [] : [current, ...retired, ...upcoming]
}
