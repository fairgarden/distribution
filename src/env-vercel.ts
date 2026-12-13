import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  distributionDeployments,
  missing,
  requirementsFor,
  type Deployment,
  type EnvApp,
  type EnvDeclaration,
  type Requirement,
  assertAgree,
  UNREADABLE,
} from './env.ts'
import {
  listVariables,
  productionDeployment,
  type LiveDeployment,
  redeploy,
  removeVariable,
  setVariable,
  type VercelProject,
  type VercelVariable,
} from './vercel.ts'
import { isSlot, nextSlot, pointerVariable, SLOTS, slotVariable, type Slot } from './secrets.ts'

/**
 * Setting up and rotating a distribution's variables on Vercel.
 *
 * Which Vercel project each deployment is lives in the distribution's
 * package.json, under `distribution.vercel`, so a scheduled rotation in CI
 * finds them without a `vercel link`:
 *
 * ```json
 * "distribution": { "vercel": { "scope": "acme", "projects": { "apps/monolith": "acme-core" } } }
 * ```
 */

export interface VercelConfig {
  scope?: string
  /** Deployment, as its path in the distribution, to Vercel project. */
  projects: Record<string, string>
}

const manifestPath = (distribution: string) => path.join(distribution, 'package.json')

export const readVercelConfig = (distribution: string): VercelConfig => {
  const manifest = JSON.parse(readFileSync(manifestPath(distribution), 'utf8')) as {
    distribution?: { vercel?: Partial<VercelConfig> }
  }
  const vercel = manifest.distribution?.vercel ?? {}
  return { scope: vercel.scope, projects: { ...vercel.projects } }
}

export const saveVercelConfig = (distribution: string, config: VercelConfig): void => {
  const manifest = JSON.parse(readFileSync(manifestPath(distribution), 'utf8')) as Record<string, unknown>
  const current = (manifest.distribution ?? {}) as Record<string, unknown>
  manifest.distribution = {
    ...current,
    vercel: { ...(config.scope ? { scope: config.scope } : {}), projects: config.projects },
  }
  writeFileSync(manifestPath(distribution), `${JSON.stringify(manifest, null, 2)}\n`)
}

export const newSecret = (): string => randomBytes(32).toString('base64url')

/** Variables tied by `sameAs`, each mapped to every variable in its group. */
const groupsOf = (apps: EnvApp[]): Map<string, string[]> => {
  const parent = new Map<string, string>()
  const find = (variable: string): string => {
    const up = parent.get(variable) ?? variable
    if (up === variable) return variable
    const root = find(up)
    parent.set(variable, root)
    return root
  }
  for (const app of apps) {
    for (const [variable, declaration] of Object.entries(app.env)) {
      if (declaration.sameAs) parent.set(find(variable), find(declaration.sameAs))
    }
  }
  const members = new Map<string, string[]>()
  for (const variable of new Set([...parent.keys(), ...parent.values()])) {
    const root = find(variable)
    members.set(root, [...(members.get(root) ?? []), variable])
  }
  const groups = new Map<string, string[]>()
  for (const group of members.values()) for (const variable of group) groups.set(variable, group)
  return groups
}

/** Every rotated secret the apps declare, by name. */
const rotatedOf = (apps: EnvApp[]): Map<string, EnvDeclaration> =>
  new Map(apps.flatMap((app) => Object.entries(app.env).filter(([, declaration]) => declaration.rotate)))

/**
 * Ties have to hold before anything is set by them: `sameAs` names a rotated
 * secret some app declares — a typo would set one side and not the other —
 * and every tied group says which of it checks the secret (`verifies`), which
 * is rotated first.
 */
export const assertTies = (apps: EnvApp[]): void => {
  const rotated = rotatedOf(apps)
  const declared = new Set(apps.flatMap((app) => Object.keys(app.env)))
  for (const app of apps) {
    for (const [variable, { sameAs }] of Object.entries(app.env)) {
      if (!sameAs) continue
      if (!declared.has(sameAs)) throw new Error(`${app.name} ties ${variable} to ${sameAs}, which no app declares.`)
      if (!rotated.has(sameAs)) {
        throw new Error(`${app.name} ties ${variable} to ${sameAs}, which is not a rotated secret: one value cannot be kept alike.`)
      }
    }
  }
  for (const group of new Set(groupsOf(apps).values())) {
    if (group.length > 1 && !group.some((variable) => rotated.get(variable)?.verifies)) {
      throw new Error(
        `${group.join(', ')} are one secret, but nothing says which of them checks it. Mark that one ` +
          '"verifies": true, so it is rotated first.'
      )
    }
  }
}

/** Whether any of `apps` declares `name` for this project's deployment — its own, or another's, as members does for id. */
const declares = (apps: EnvApp[], remote: Remote, name: string): boolean => {
  const here = new Set(remote.deployment.apps.map((app) => app.name))
  return apps.some((app) => app.env[name] !== undefined && here.has(app.env[name].deployment ?? app.name))
}

/**
 * Vercel keeps a variable set for several environments as one record, and the
 * CLI changes or removes the whole of it. Rotating production would change
 * preview too, or remove it there, so such a variable is refused.
 */
const assertOwnRecord = (remote: Remote, variable: string): void => {
  const targets = remote.existing.get(variable)?.targets ?? []
  if (targets.length > 1) {
    throw new Error(
      `${variable} in ${remote.target.project} is one variable for ${targets.join(', ')}: changing it for one ` +
        'would change it for all. In the project\'s settings, keep it for one environment and remove the others; ' +
        'then `pnpm dist env setup --environment <each>` gives each its own.'
    )
  }
}

/**
 * The groups `sameAs` ties, for these projects. A group is of names, so each
 * of its names has to be one project's: were two projects to declare one, the
 * tie would take in both, and hand one project's secret to the other.
 */
const tiesIn = (remotes: Remote[]): Map<string, string[]> => {
  const apps = everyApp(remotes)
  assertTies(apps)
  const groups = groupsOf(apps)
  for (const [name, group] of groups) {
    if (group.length < 2) continue
    const projects = remotes.filter((remote) => declares(apps, remote, name))
    if (projects.length > 1) {
      throw new Error(
        `${name} is tied to ${group.filter((tied) => tied !== name).join(', ')}, and ` +
          `${projects.map((remote) => remote.target.project).join(' and ')} both declare it, so which of them the ` +
          'tie is for cannot be told. Give the variable a name of its own in each.'
      )
    }
  }
  return groups
}

interface Member {
  remote: Remote
  name: string
  verifies: boolean
}

/**
 * What shares one value: a tied group, wherever it is set, and an untied
 * secret only with itself in its own project. Two apps deployed apart that
 * name a secret alike have not said it is one.
 */
const shareKey = (groups: Map<string, string[]>, remote: Remote, name: string): string => {
  const group = groups.get(name) ?? [name]
  return group.length > 1 ? group[0] : `${remote.at}\0${name}`
}

/** Whether a group can move to a slot with nothing written: each has its value there, and some have yet to use it. */
const isWaiting = (members: Member[], slot: Slot): boolean => {
  const states = members.map((member) => slotsIn(member.remote.existing, member.name))
  return states.every(({ current, next }) => current === slot || next === slot) && states.some(({ next }) => next === slot)
}

/** The first slot a secret is put in. What it is followed by goes into C, so C being set says there are three. */
const FIRST: Slot = 'B'

/**
 * The slot a group moves to: the one after what its senders use, so nothing
 * that sends the secret has its value overwritten while what checks it could
 * still be accepting only that. After a rotation that stopped between them,
 * that is the slot it was finishing, so long as it waits in the rest of them.
 * Senders on different slots otherwise leave none safe for them all.
 */
const targetSlot = (members: Member[]): Slot => {
  const using = (list: Member[]) =>
    [...new Set(list.map((member) => slotsIn(member.remote.existing, member.name).current).filter(isSlot))]
  const senders = members.filter((member) => !member.verifies)
  const sending = using(senders)
  if (sending.length > 1) {
    const reached = sending.find((slot) => isWaiting(members, slot))
    if (reached) return reached
    throw new Error(
      `${senders.map((member) => `${member.name} in ${member.remote.target.project}`).join(' and ')} send one secret ` +
        'from different slots, so no slot is free in all of them: a rotation stopped between them. Point every ' +
        "*_ROTATION at the same slot, or remove the group's slots and run setup, which starts it afresh."
    )
  }
  const current = sending[0] ?? using(members)[0]
  return current ? nextSlot(current) : FIRST
}

export interface Remote {
  deployment: Deployment
  /** Where it is, relative to the distribution. */
  at: string
  target: VercelProject
  existing: Map<string, VercelVariable>
}

/**
 * Each deployment and what its Vercel project has set. `project` is asked for
 * a deployment with no project yet, and what it answers is kept.
 */
export const remotesOf = async (
  distribution: string,
  environment: string,
  {
    project,
    save = true,
  }: {
    project?: (at: string, deployment: Deployment) => Promise<string | undefined>
    /** Keep a project it was told about in package.json: not on a dry run. */
    save?: boolean
  } = {}
): Promise<Remote[]> => {
  const config = readVercelConfig(distribution)
  const remotes: Remote[] = []
  let changed = false
  for (const deployment of distributionDeployments(distribution)) {
    // Kept in package.json and read on any platform: always `/`.
    const at = path.relative(distribution, deployment.root).split(path.sep).join('/') || '.'
    let name: string | undefined = config.projects[at]
    if (!name && project) {
      name = await project(at, deployment)
      if (name) {
        config.projects[at] = name
        changed = true
      }
    }
    if (!name) {
      throw new Error(
        `Which Vercel project deploys ${at}? Add it to package.json:\n` +
          `  "distribution": { "vercel": { "projects": { "${at}": "<project>" } } }`
      )
    }
    const target = { project: name, scope: config.scope }
    remotes.push({ deployment, at, target, existing: await listVariables(target, environment) })
  }
  if (changed && save) saveVercelConfig(distribution, config)
  return remotes
}

/** What is set, as an environment: a sensitive variable is set without a value to read. */
const asEnv = (existing: Map<string, VercelVariable>): Record<string, string> =>
  Object.fromEntries([...existing].map(([key, variable]) => [key, variable.value ?? UNREADABLE]))

const everyApp = (remotes: Remote[]): EnvApp[] => remotes.flatMap((remote) => remote.deployment.apps)

/** What each deployment's project is missing for `environment`. */
export const missingRemotely = (remotes: Remote[], environment: string) =>
  remotes.map((remote) => ({
    remote,
    absent: missing(requirementsFor(remote.deployment, environment, everyApp(remotes)), asEnv(remote.existing)),
  }))

/** A secret — declared so, or generated — is sensitive: once set, only the app can read it. */
const isSensitive = (declaration: EnvDeclaration): boolean =>
  Boolean(declaration.sensitive || declaration.generate)

/** One variable set in one project. */
export interface Write {
  remote: Remote
  variable: string
  value: string
  sensitive: boolean
  /** Whether it is set already, so is updated rather than added. */
  exists: boolean
}

/** Where a rotated secret has got to in a project. */
export interface SlotState {
  /** The slot in use: undefined for one set by hand, or not at all. */
  current: Slot | undefined
  /** The slot handed out to be used after it, if that has been done. */
  next: Slot | undefined
}

/**
 * Which slot a rotated secret uses in a project, and whether the next has been
 * handed out. The pointer says, where it can be read; the API lists it
 * encrypted, or not at all where a team policy made it sensitive, so it is
 * told from when each was set, which Vercel says of any variable, sensitive or
 * not. The pointer moves to a slot, and then the next is handed out: a slot
 * newer than the pointer is the next, and what it is after is in use. With
 * none newer, the newest is in use and nothing has been handed out since.
 *
 * With no pointer no slot is in use, whatever is in one: the secret is set by
 * hand with the first slot handed out beside it, or a setup stopped short of
 * pointing at it and nothing ever read it.
 */
export const slotsIn = (existing: Map<string, VercelVariable>, name: string): SlotState => {
  const setAt = (slot: Slot) => existing.get(slotVariable(name, slot))?.updatedAt
  const set = SLOTS.filter((slot) => setAt(slot) !== undefined)
  const newest = set.reduce<Slot | undefined>(
    (latest, slot) => (latest === undefined || setAt(slot)! > setAt(latest)! ? slot : latest),
    undefined
  )
  const variable = existing.get(pointerVariable(name))
  if (!variable) {
    return { current: undefined, next: existing.has(name) && newest === FIRST ? FIRST : undefined }
  }
  const handedOut = newest !== undefined && setAt(newest)! > variable.updatedAt ? newest : undefined
  const pointer = variable.value?.trim()
  if (variable.value !== undefined) {
    // Readable, if it names a slot at all.
    const current = isSlot(pointer) ? pointer : undefined
    return { current, next: current && handedOut === nextSlot(current) ? handedOut : undefined }
  }
  if (handedOut === undefined) return { current: newest, next: undefined }
  // The one it is after, skipping a slot that was never set.
  const before = [nextSlot(nextSlot(handedOut)), nextSlot(handedOut)].find((slot) => set.includes(slot))
  return { current: before, next: before && nextSlot(before) === handedOut ? handedOut : undefined }
}

/** Whether a secret is set in a project, by hand or in a slot. */
const isPresent = (existing: Map<string, VercelVariable>, name: string): boolean =>
  existing.has(name) || SLOTS.some((slot) => existing.has(slotVariable(name, slot)))

/** A value into a slot: nothing read, and nothing using it until the pointer is at it. */
const handOut = (remote: Remote, name: string, slot: Slot, value: string): Write => ({
  remote,
  variable: slotVariable(name, slot),
  value,
  sensitive: true,
  exists: remote.existing.has(slotVariable(name, slot)),
})

/** The pointer at a slot, which is then in use. A letter, not a secret: it can stay readable. */
const pointAt = (remote: Remote, name: string, slot: Slot): Write => ({
  remote,
  variable: pointerVariable(name),
  value: slot,
  sensitive: false,
  exists: remote.existing.has(pointerVariable(name)),
})

/** The new values of a group, alike wherever it is set: where it moves to, and what comes after that. */
interface Chosen {
  slot: Slot
  value: string
  following: string
}

const choose = (slot: Slot): Chosen => ({ slot, value: newSecret(), following: newSecret() })

/**
 * Have a secret use a slot, putting its value there unless one is waiting, and
 * hand out the one to follow it. In this order, which is what says which slot
 * is which where none of them can be read: see `slotsIn`.
 */
const into = (remote: Remote, name: string, { slot, value, following }: Chosen, waiting = false): Write[] => [
  ...(waiting ? [] : [handOut(remote, name, slot, value)]),
  pointAt(remote, name, slot),
  handOut(remote, name, nextSlot(slot), following),
]

/** The two changes made to a project's variables: Vercel's, unless told otherwise. */
export interface Changes {
  set: typeof setVariable
  remove: typeof removeVariable
}
const VERCEL: Changes = { set: setVariable, remove: removeVariable }

/** Make one write, as things are by then: what was removed since the listing is added again. */
const apply = async ({ remote, variable, value, sensitive }: Write, environment: string, vercel: Changes): Promise<void> =>
  vercel.set(remote.target, variable, environment, value, { sensitive, existing: remote.existing.get(variable) })

/** A variable to remove from a project. */
interface Removal {
  remote: Remote
  variable: string
}

/** Remove one, if it is there, from the project and from what is known of it. */
const clear = async ({ remote, variable }: Removal, vercel: Changes): Promise<void> => {
  const existing = remote.existing.get(variable)
  if (!existing) return
  await vercel.remove(remote.target, existing)
  remote.existing.delete(variable)
}

/**
 * What to take out of a group's projects before putting a new value in any:
 * one handed out to some of them already, in the slot it is to go in. Written
 * over a project at a time, a run that stopped part way would leave each with
 * a value there, which is all that can be told of them, and the next rotation
 * would put them to use though they differ. Gone from all of them first, it is
 * only there in all of them again once it is alike. One in use is left: it says
 * where its project has got to. One that nothing shares has nothing to differ
 * from.
 */
const clearing = (members: Member[], slot: Slot): Removal[] =>
  (members.length > 1 ? members : [])
    .filter(({ remote, name }) => slotsIn(remote.existing, name).current !== slot)
    .map(({ remote, name }) => ({ remote, variable: slotVariable(name, slot) }))
    .filter(({ remote, variable }) => remote.existing.has(variable))

export interface SetupPlan {
  /** Done before any of the writes: see `clearing`. */
  clears: Removal[]
  writes: Write[]
  /** What each write is, in words, by variable and project. */
  notes: Array<{ remote: Remote; variable: string; source: string }>
  /** What could not be set from here, and why. */
  unresolved: Array<{ remote: Remote; requirement: Requirement; why: string }>
}

/**
 * What setting up `environment` adds: every variable a deployment has to have
 * and its project does not. A generated secret goes into its first slot, one
 * value for every variable `sameAs` ties to it, and the one to follow it is
 * handed out beside it. None of it is read: where some of a tied group is set
 * already, the whole group moves to a new value in its next slot — which each
 * side still accepts the old one beside — rather than match a value nobody can
 * see. A fixed value is set as it is; anything else
 * is asked for, or left unresolved.
 */
export const planSetup = async (
  remotes: Remote[],
  environment: string,
  { ask }: { ask?: (requirement: Requirement, remote: Remote) => Promise<string | undefined> } = {}
): Promise<SetupPlan> => {
  const groups = tiesIn(remotes)
  const rotated = rotatedOf(everyApp(remotes))
  const decided = new Map<string, Chosen>()
  const plan: SetupPlan = { clears: [], writes: [], notes: [], unresolved: [] }
  // A tied secret moved with its group is not written again as missing.
  const repaired = new Set<string>()
  const key = (remote: Remote, name: string) => `${remote.at}\0${name}`

  for (const { remote, absent } of missingRemotely(remotes, environment)) {
    for (const requirement of absent) {
      const { declaration, variable } = requirement
      if (requirement.database) {
        plan.unresolved.push({ remote, requirement, why: 'connect Neon to the project, which sets DATABASE_URL' })
        continue
      }

      if (declaration.rotate) {
        const group = groups.get(variable) ?? [variable]
        const shared = shareKey(groups, remote, variable)
        let chosen = decided.get(shared)
        if (!chosen) {
          // Each tied name where it is declared: a slot of that name anywhere else is not this secret.
          const already = (group.length > 1 ? remotes : [remote]).flatMap((each) =>
            group
              .filter((tied) => declares(everyApp(remotes), each, tied) && isPresent(each.existing, tied))
              .map((tied): Member => ({ remote: each, name: tied, verifies: Boolean(rotated.get(tied)?.verifies) }))
          )
          chosen = choose(targetSlot(already))
          decided.set(shared, chosen)
          plan.clears.push(...clearing(already, chosen.slot))
          for (const { remote: where, name } of already) {
            // This one is written below, as what was missing.
            if (where === remote && name === variable) continue
            repaired.add(key(where, name))
            plan.writes.push(...into(where, name, chosen))
            plan.notes.push({ remote: where, variable: name, source: `moved to a new value, to match ${variable}` })
          }
        }
        if (repaired.has(key(remote, variable))) continue
        plan.writes.push(...into(remote, variable, chosen))
        plan.notes.push({ remote, variable, source: group.length > 1 ? 'generated, alike wherever it is shared' : 'generated' })
        continue
      }

      let value = declaration.value ?? (declaration.generate ? newSecret() : undefined)
      let source = declaration.value !== undefined ? 'as declared' : 'generated'
      if (value === undefined && ask) {
        value = (await ask(requirement, remote))?.trim() || undefined
        source = 'as given'
      }
      if (value === undefined) {
        plan.unresolved.push({ remote, requirement, why: 'nothing to set it to' })
        continue
      }
      // Set but empty is still set: it is updated, not added again.
      plan.writes.push({ remote, variable, value, sensitive: isSensitive(declaration), exists: remote.existing.has(variable) })
      plan.notes.push({ remote, variable, source })
    }
  }
  for (const write of plan.writes) if (write.exists) assertOwnRecord(write.remote, write.variable)
  return plan
}

export const applySetup = async (plan: SetupPlan, environment: string, vercel = VERCEL): Promise<void> => {
  for (const removal of plan.clears) await clear(removal, vercel)
  for (const write of plan.writes) await apply(write, environment, vercel)
}

export interface Rotation {
  remote: Remote
  /** The secret, by its name. */
  variable: string
  /** Done before any of the writes, in every phase: see `clearing`. */
  clears: Removal[]
  writes: Write[]
  /** A value set by hand before rotating began, now a rotation old; or one in a slot that nothing ever used. */
  removes: string[]
  /** Shared with nothing else, or accepted wherever it is shared, so its order does not matter. */
  alone: boolean
}

/**
 * Every rotated secret set in each project, once, however many of its apps
 * declare it — and they have to mean the same by it.
 */
const rotatedIn = (remotes: Remote[]): Member[] => {
  const apps = everyApp(remotes)
  const found: Member[] = []
  for (const remote of remotes) {
    const here = new Set(remote.deployment.apps.map((app) => app.name))
    const seen = new Map<string, Requirement>()
    for (const app of apps) {
      for (const [variable, declaration] of Object.entries(app.env)) {
        if (!declaration.rotate || !here.has(declaration.deployment ?? app.name)) continue
        if (!isPresent(remote.existing, variable)) continue
        const already = seen.get(variable)
        if (already) {
          assertAgree(variable, already, app.name, declaration)
          continue
        }
        seen.set(variable, { variable, anyOf: [variable], apps: [app.name], excusedBy: [], declaration })
        found.push({ remote, name: variable, verifies: Boolean(declaration.verifies) })
      }
    }
  }
  return found
}

/** When any of a secret's variables last changed in a project. */
const changedAt = (existing: Map<string, VercelVariable>, name: string): number =>
  Math.max(
    0,
    ...[name, ...SLOTS.map((slot) => slotVariable(name, slot)), pointerVariable(name)].map(
      (variable) => existing.get(variable)?.updatedAt ?? 0
    )
  )

export interface CatchUp {
  remote: Remote
  live: LiveDeployment
  /** The secrets changed since it was made. */
  secrets: string[]
}

/**
 * The projects whose production was made before one of its rotated secrets
 * last changed — a rotation that stopped before redeploying it, or an instant
 * rollback to before one — in the order to redeploy them: where a shared
 * secret is checked before where it is sent.
 *
 * A slot is chosen from a project's settings, which are only what production
 * runs once it is made again. Until then it may not have the value handed out
 * to it, and a new one could go over the one it still sends, so these are
 * redeployed before anything is rotated.
 */
export const planCatchUp = (
  remotes: Remote[],
  live: Map<Remote, LiveDeployment | undefined>,
  only: string[] = []
): CatchUp[] => {
  const groups = tiesIn(remotes)
  const behind = rotatedIn(remotes).filter(({ remote, name }) => {
    const deployed = live.get(remote)
    if (only.length > 0 && !(groups.get(name) ?? [name]).some((tied) => only.includes(tied))) return false
    return deployed !== undefined && changedAt(remote.existing, name) > deployed.createdAt
  })
  // A project sending a secret waits for every other that checks it.
  const waitsFor = new Map<Remote, Set<Remote>>()
  for (const sender of behind.filter((member) => !member.verifies)) {
    const key = shareKey(groups, sender.remote, sender.name)
    for (const checker of behind) {
      if (!checker.verifies || checker.remote === sender.remote) continue
      if (shareKey(groups, checker.remote, checker.name) !== key) continue
      waitsFor.set(sender.remote, (waitsFor.get(sender.remote) ?? new Set()).add(checker.remote))
    }
  }
  const order: Remote[] = []
  let left = [...new Set(behind.map((member) => member.remote))]
  while (left.length > 0) {
    const ready = left.filter((remote) => [...(waitsFor.get(remote) ?? [])].every((before) => order.includes(before)))
    if (ready.length === 0) {
      throw new Error(
        `${left.map((remote) => remote.target.project).join(' and ')} each check a secret another of them sends, ` +
          'and none has production made since it changed: whichever is redeployed first turns the other away until ' +
          'it is redeployed too. Redeploy them yourself, then rotate.'
      )
    }
    order.push(...ready)
    left = left.filter((remote) => !ready.includes(remote))
  }
  return order.map((remote) => ({
    remote,
    live: live.get(remote)!,
    secrets: behind.filter((member) => member.remote === remote).map((member) => member.name),
  }))
}

/** Redeploy production where it is behind its settings, in order, each before the next. */
export const applyCatchUp = async (
  behind: CatchUp[],
  { onProgress }: { onProgress?: (line: string) => void } = {}
): Promise<void> => {
  for (const { remote, live } of behind) {
    onProgress?.(`${remote.target.project}  redeploying production, made before its secrets last changed…`)
    const url = await redeploy(remote.target, live.id)
    onProgress?.(`${remote.target.project}  ${url || 'redeployed'}`)
  }
}

/**
 * The order rotating goes in, a phase at a time, each redeployed before the
 * next. Each rotation points at the value the one before handed out, and hands
 * out the next; nothing is read. Every variable a group ties together moves to
 * the same slot, with the same values.
 *
 * Every deployment made since the last rotation accepts that value already, so
 * one redeploy does, in any order, and a deployment rolled back to can still
 * read what the new one sealed. A secret with none waiting — set by hand, from
 * when there were two slots, or whose last rotation stopped short — is given
 * one there and then. Vercel moves all of production to a deployment at once,
 * so that is no trouble within a project; between two, what checks a shared
 * secret goes first — it takes the new value and still accepts the old — then
 * what sends it.
 */
export const planRotation = (remotes: Remote[], only: string[] = []): Rotation[][] => {
  const groups = tiesIn(remotes)
  const rotated = rotatedOf(everyApp(remotes))
  // Naming a secret that is not one would rotate nothing, and say it had.
  const unknown = only.filter((name) => !rotated.has(name))
  if (unknown.length > 0) {
    throw new Error(
      `Nothing declares ${unknown.join(', ')} as a rotated secret. What is: ${[...rotated.keys()].join(', ') || 'nothing'}.`
    )
  }
  const groupOf = (name: string): string[] => groups.get(name) ?? [name]
  const found = rotatedIn(remotes).filter(
    ({ name }) => only.length === 0 || groupOf(name).some((tied) => only.includes(tied))
  )

  // One slot, and one set of values, for each group, chosen from all of it.
  const chosen = new Map<string, Chosen & { waiting: boolean; clears: Removal[] }>()
  for (const { remote, name } of found) {
    const key = shareKey(groups, remote, name)
    if (chosen.has(key)) continue
    const members = found.filter((each) => shareKey(groups, each.remote, each.name) === key)
    const target = targetSlot(members)
    // Alike in all of them, as it is only ever handed out to all at once.
    const waiting = isWaiting(members, target)
    chosen.set(key, { ...choose(target), waiting, clears: waiting ? [] : clearing(members, target) })
  }

  for (const { remote, name } of found) {
    for (const variable of [name, ...SLOTS.map((slot) => slotVariable(name, slot)), pointerVariable(name)]) {
      assertOwnRecord(remote, variable)
    }
  }

  const phases: Rotation[][] = [[], []]
  for (const { remote, name, verifies } of found) {
    const { waiting, clears: ofGroup, ...values } = chosen.get(shareKey(groups, remote, name))!
    const clears = ofGroup.filter((removal) => removal.remote === remote && removal.variable === slotVariable(name, values.slot))
    const { slot } = values
    // Set by hand before the slots, it was kept alongside them for one
    // rotation; this is the next. Only once something points at a slot: until
    // then the value by hand is the one in use, and what is in a slot this
    // leaves alone is from a setup that stopped, and was never used.
    const removes = (
      remote.existing.has(pointerVariable(name))
        ? [name]
        : SLOTS.filter((other) => other !== slot && other !== nextSlot(slot)).map((other) => slotVariable(name, other))
    ).filter((variable) => remote.existing.has(variable))
    const alone = waiting || groupOf(name).length === 1
    // What checks a shared secret goes first; every other side of it after.
    phases[alone || verifies ? 0 : 1].push({ remote, variable: name, clears, writes: into(remote, name, values, waiting), removes, alone })
  }
  // A secret nothing else shares can wait for its deployment's last step:
  // one redeploy then, rather than one for it and another after.
  const last = new Set(phases[1].map((rotation) => rotation.remote))
  const moved = phases[0].filter((rotation) => rotation.alone && last.has(rotation.remote))
  phases[0] = phases[0].filter((rotation) => !moved.includes(rotation))
  phases[1].push(...moved)
  return phases.filter((phase) => phase.length > 0)
}

/** Rotate phase by phase, redeploying production after each so the next can rely on it. */
export const applyRotation = async (
  phases: Rotation[][],
  environment: string,
  {
    redeploy: shouldRedeploy = true,
    onProgress,
    vercel = VERCEL,
  }: { redeploy?: boolean; onProgress?: (line: string) => void; vercel?: Changes } = {}
): Promise<void> => {
  for (const { clears } of phases.flat()) for (const removal of clears) await clear(removal, vercel)
  for (const phase of phases) {
    for (const { remote, variable, writes, removes } of phase) {
      // In order: the app never points at a slot not yet written, and which came last says where it has got to.
      for (const write of writes) await apply(write, environment, vercel)
      for (const name of removes) await clear({ remote, variable: name }, vercel)
      onProgress?.(`${remote.target.project}  ${variable}  rotated`)
    }
    if (environment !== 'production' || !shouldRedeploy) continue
    for (const remote of new Set(phase.map((rotation) => rotation.remote))) {
      const live = await productionDeployment(remote.target)
      if (!live) {
        onProgress?.(`${remote.target.project}  nothing in production to redeploy`)
        continue
      }
      onProgress?.(`${remote.target.project}  redeploying production…`)
      const url = await redeploy(remote.target, live.id)
      onProgress?.(`${remote.target.project}  ${url || 'redeployed'}`)
    }
  }
}

/**
 * The variable whose value has a running app do one thing, once, for whoever
 * could set it: replace its keys after a leak, say. Each app declares it, and
 * takes it as a bearer token.
 */
export const OPERATOR_VARIABLE = 'FG_OPERATOR_TOKEN'

/** The projects running an app that takes an operator's token. */
export const planOperatorToken = (remotes: Remote[]): Remote[] => {
  const taking = remotes.filter((remote) => remote.deployment.apps.some((app) => app.env[OPERATOR_VARIABLE]))
  for (const remote of taking) assertOwnRecord(remote, OPERATOR_VARIABLE)
  return taking
}

/**
 * Set a new operator's token, alike in each project, as a variable nobody can
 * read back: only the deployments made with it, and whoever is handed what
 * this returns. Made afresh rather than changed where the one before was
 * readable, and looked at once set: rather none than one anybody with the
 * project's settings could use.
 */
export const applyOperatorToken = async (taking: Remote[], environment: string): Promise<string> => {
  const token = newSecret()
  for (const { target, existing: before } of taking) {
    let existing = before.get(OPERATOR_VARIABLE)
    if (existing && existing.type !== 'sensitive') {
      await removeVariable(target, existing)
      existing = undefined
    }
    await setVariable(target, OPERATOR_VARIABLE, environment, token, { sensitive: true, existing })
    const set = (await listVariables(target, environment)).get(OPERATOR_VARIABLE)
    if (set?.type !== 'sensitive') {
      if (set) await removeVariable(target, set)
      throw new Error(`Vercel did not keep ${OPERATOR_VARIABLE} in ${target.project} as a sensitive variable, so it was removed.`)
    }
  }
  return token
}

/** The variable that has a preview build migrate its database. */
export const MIGRATE_VARIABLE = 'FG_MIGRATE'

export interface PreviewMigrations {
  remote: Remote
  /** Whether Preview has FG_MIGRATE set now, to whatever. */
  exists: boolean
  /**
   * The database variables its apps read that are one record for Preview and
   * Production: unless an integration gives each preview its own as it
   * deploys, which the project's settings do not show, previews use
   * production's database.
   */
  shared: string[]
}

/**
 * What turning migrations in preview builds on or off changes: each project
 * deploying an app with migrations, as its Preview environment is (`remotes`
 * listed for `preview`).
 */
export const planPreviewMigrations = (remotes: Remote[]): PreviewMigrations[] =>
  remotes
    .filter((remote) => remote.deployment.apps.some((app) => app.migrations))
    .map((remote) => {
      const exists = remote.existing.has(MIGRATE_VARIABLE)
      if (exists) assertOwnRecord(remote, MIGRATE_VARIABLE)
      const shared = new Set<string>()
      for (const app of remote.deployment.apps) {
        // The variable the app would read: the first of its own that is set.
        const used = app.migrations?.database.find((variable) => remote.existing.has(variable))
        if (used && remote.existing.get(used)!.targets.includes('production')) shared.add(used)
      }
      return { remote, exists, shared: [...shared] }
    })

export const applyPreviewMigrations = async (plan: PreviewMigrations[], on: boolean): Promise<void> => {
  for (const { remote } of plan) {
    const existing = remote.existing.get(MIGRATE_VARIABLE)
    if (on) await setVariable(remote.target, MIGRATE_VARIABLE, 'preview', 'build', { sensitive: false, existing })
    else if (existing) await removeVariable(remote.target, existing)
  }
}
