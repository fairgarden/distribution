import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { releaseNotesUrl } from './changelog.ts'
import { githubRepo } from './forks.ts'
import { describeRemote, toHttps } from './git-url.ts'
import { UPSTREAM, isDistribution } from './submodules.ts'
import { UPGRADE_CHECK } from './workflows.ts'

/**
 * Taking a distribution's releases into a fork of it.
 *
 * An organization that forks a distribution keeps its own policy, brand and
 * apps there, on top of a release. This brings the fork to the newest one: a
 * release, and never whatever main has done since. It is merged, so that git
 * knows afterwards which releases the fork has; squashed, the next one would
 * meet every change of this one again, as a conflict.
 *
 * The newest is merged at once. Where that conflicts and there are others in
 * between, each is merged in turn instead, oldest first: a conflict is then
 * about one release's changes, and those before it are in already.
 *
 * It is a pull request, so that it is checked first, and `mergeUpgrade` puts it
 * in: main moves forward to the very commit that was checked. GitHub's own
 * button would squash it, or add a merge commit beside the one it has. Most
 * repositories let nobody push to main, which is worth keeping, for admins as
 * well: so whoever runs it is let through for as long as that push takes, and
 * the pull request is a draft, which nobody can merge by accident.
 *
 * The merge says the number of that pull request, as a squash of GitHub's own
 * would, so that main's history links to it. There is no number before there is
 * a pull request, and none of those without a commit: so it is opened with an
 * empty one, which nobody signs and no check runs on, and which the merge then
 * takes the place of. Signing the merge first and naming it afterwards would
 * have whoever runs this sign it twice.
 */

interface Ran {
  ok: boolean
  out: string
  err: string
}

const ran = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Ran => {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    return { ok: true, out: out.trim(), err: '' }
  } catch (cause) {
    const said = (key: 'stdout' | 'stderr') => (cause instanceof Error && key in cause ? String((cause as unknown as Record<string, unknown>)[key]).trim() : '')
    return { ok: false, out: said('stdout'), err: said('stderr') }
  }
}

const run = (cwd: string, args: string[]): string => {
  const { ok, out, err } = ran(cwd, args)
  if (!ok) throw new Error(`git ${args[0]} failed in ${cwd}${err || out ? `:\n${err || out}` : ''}`)
  return out
}

/** What a distribution is called, by its address: `fairgarden/core`, however it is fetched. */
export const nameOf = (url: string): string => githubRepo(url) ?? describeRemote(toHttps(url))

const has = (cwd: string, commit: string, within: string): boolean => ran(cwd, ['merge-base', '--is-ancestor', commit, within]).ok

/** Upstream's tags, apart from the fork's own, which may go by the same names. */
const RELEASES = 'refs/fg-dist/upstream'

/** Reads over https first, which asks for no key; then as the remote is set up, for one that is private. Never stops to ask for a password. */
const fetchFrom = (cwd: string, urls: readonly string[], refspecs: readonly string[]): void => {
  let last = ''
  for (const url of [...new Set(urls)]) {
    const { ok, err } = ran(cwd, ['fetch', '--quiet', '--no-tags', url, ...refspecs], { GIT_TERMINAL_PROMPT: '0' })
    if (ok) return
    last = err
  }
  throw new Error(`Could not fetch ${describeRemote(urls[0])}${last ? `:\n${last}` : ''}`)
}

const gh = (cwd: string, args: string[]): string | undefined => {
  try {
    return execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined
  } catch {
    return undefined
  }
}

/** A remote's address as it is recorded, before any rewriting git is told to do of it. */
const addressOf = (root: string, remote: string): string | undefined => ran(root, ['config', '--get', `remote.${remote}.url`]).out || undefined
const originOf = (root: string): string => {
  const origin = addressOf(root, 'origin')
  if (!origin) throw new Error(`${root} has no origin to take it to.`)
  return origin
}

/** Where a fork came from: its `upstream` remote, or what GitHub says it is a fork of. */
export const upstreamOf = (root: string): string | undefined => {
  const remote = addressOf(root, UPSTREAM)
  if (remote) return remote
  const own = githubRepo(addressOf(root, 'origin') ?? '')
  const parent = own && gh(root, ['api', `repos/${own}`, '--jq', '.parent.clone_url // empty'])
  return parent || undefined
}

const versionOf = (tag: string) => semver.parse(tag, { loose: true })

/** The releases upstream has tagged, oldest first. */
const releasesIn = (root: string): string[] =>
  run(root, ['for-each-ref', '--format=%(refname:strip=3)', RELEASES])
    .split('\n')
    .filter((tag) => tag && versionOf(tag))
    .sort((one, other) => semver.compare(versionOf(one)!, versionOf(other)!))

export interface Pending {
  /** The newest release the fork has already. */
  current: string | undefined
  /** Those it has not, oldest first, up to where it is going. */
  tags: string[]
}

/**
 * The releases a fork at `head` has still to take. One on a stable release is
 * not taken to a prerelease unless `to` names it.
 */
export const pendingReleases = (root: string, head: string, to?: string): Pending => {
  const all = releasesIn(root)
  const current = all.findLast((tag) => has(root, `${RELEASES}/${tag}`, head))
  const stable = current !== undefined && versionOf(current)!.prerelease.length === 0
  let last: string | undefined
  if (to) {
    last = all.find((tag) => tag === to || tag === `v${to}`)
    if (!last) throw new Error(`Upstream has no release ${to}.${all.length > 0 ? ` Its newest is ${all.at(-1)}.` : ''}`)
  }
  const tags = all.filter((tag) => {
    if (current && semver.compare(versionOf(tag)!, versionOf(current)!) <= 0) return false
    if (last && semver.compare(versionOf(tag)!, versionOf(last)!) > 0) return false
    return tag === last || !stable || versionOf(tag)!.prerelease.length === 0
  })
  return { current, tags }
}

const conflicted = (cwd: string): string[] => run(cwd, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean)

/**
 * Merge one release. Answers the files that conflict, and leaves them as they
 * are, to be settled. A fork with nothing of its own yet is simply moved to it.
 */
const merge = (root: string, tag: string, upstream: string, number: string | undefined): string[] => {
  const { ok, out, err } = ran(root, ['merge', '--ff', '--quiet', '-m', `Merge ${tag} from ${nameOf(upstream)}${number ? ` (#${number})` : ''}`, `${RELEASES}/${tag}`])
  if (ok) return []
  const files = conflicted(root)
  if (files.length > 0) return files
  // Not about what it merges: a commit that could not be signed, or a hook that refused it.
  ran(root, ['merge', '--abort'])
  throw new Error(`Could not merge ${tag}:\n${err || out}`)
}

export interface UpgradeOptions {
  /** The distribution this is a fork of, where neither its `upstream` remote nor GitHub says. */
  url?: string
  /** The release to go to, in place of the newest. */
  to?: string
  /** Merge onto the default branch itself and push it, with no pull request. */
  direct?: boolean
  push?: boolean
  dryRun?: boolean
}

export interface Upgraded {
  upstream: string
  /** The release the fork was on. */
  from: string | undefined
  /** The releases there were to take, oldest first. None: it is on the newest. */
  releases: string[]
  /** Those merged, each with a commit of its own: only the last of them, where all went in at once. */
  merged: string[]
  /** Where it stopped, for somebody to settle. */
  conflict?: { tag: string; files: string[] }
  /** What it was merged on. */
  branch: string
  /** It was made already, and is made again from where main is now. */
  again?: true
  /** It was made already, and is up to date with main: nothing was done. */
  open?: true
  /** The branch it goes into. */
  base: string
  pushed: boolean
  /** Its address. Where it stopped at a conflict, it is open with nothing in it yet. */
  pullRequest?: string
}

/** The branch an upgrade is made on. */
const branchFor = (tag: string) => `upgrade/${tag}`

const defaultBranchOf = (root: string): string =>
  ran(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).out.replace(/^origin\//, '') || 'main'

/** What the pull request says: which releases it brings, and how it has to be merged. */
export const describeUpgrade = ({ upstream, from, releases }: Pick<Upgraded, 'upstream' | 'from' | 'releases'>): { title: string; body: string } => {
  const name = nameOf(upstream)
  const list = releases.map((tag) => {
    const notes = releaseNotesUrl(upstream, tag)
    return `- ${notes ? `[${tag}](${notes})` : tag}`
  })
  return {
    title: `Upgrade to ${releases.at(-1)} of ${name}`,
    body:
      `Takes ${releases.length === 1 ? 'this release' : 'these releases'} of ${name}${from ? `, from ${from}` : ''}:\n\n${list.join('\n')}\n\n` +
      '**Merge this with `pnpm dist upgrade --merge`,** which moves main forward to it. Squashed, git no longer knows that this repository has the release, and the next upgrade conflicts with this one. It is a draft so that nobody does.\n',
  }
}

/** How many commits a branch has that `base` does not. */
const beyond = (root: string, ref: string, base: string): number => Number(run(root, ['rev-list', '--count', ref, `^${base}`]))

/** Whether a branch is one empty commit beside `base`, and nothing else: a pull request opened for its number, still to be filled. */
const isPlaceholder = (root: string, ref: string, base: string): boolean =>
  beyond(root, ref, base) === 1 && run(root, ['rev-parse', `${ref}^{tree}`]) === ran(root, ['rev-parse', '--verify', '--quiet', `${ref}^1^{tree}`]).out

const numberIn = (pullRequest: string | undefined): string | undefined => /\/pull\/(\d+)/.exec(pullRequest ?? '')?.[1]

const openPullRequest = (root: string, own: string, { branch, base, ...what }: Pick<Upgraded, 'branch' | 'base' | 'upstream' | 'from' | 'releases'>): string | undefined => {
  const { title, body } = describeUpgrade(what)
  const create = ['pr', 'create', '--repo', own, '--base', base, '--head', branch, '--title', title, '--body', body]
  // A draft, that nobody squashes it; but where a repository has none, a pull request.
  return (gh(root, [...create, '--draft']) ?? gh(root, create))?.split('\n').findLast((line) => line.startsWith('https://'))
}

export const upgrade = (root: string, { url, to, direct = false, push = true, dryRun = false }: UpgradeOptions = {}): Upgraded => {
  if (!isDistribution(root)) throw new Error(`${root} is not a distribution. For a module, use \`pnpm dist bump\`.`)
  const upstream = url ?? upstreamOf(root)
  if (!upstream) throw new Error('This is a fork of nothing that is known here. Say of what, with --url <git-url>.')
  if (conflicted(root).length > 0) throw new Error('A merge is under way here. Settle what conflicts and commit it, then run this again: it goes on from there.')
  // A module's own files are its own business; which commit of it is pinned is not.
  if (run(root, ['status', '--porcelain', '--ignore-submodules=dirty', '--untracked-files=no']) !== '') throw new Error('There are changes here that are not committed. Commit them first, or put them aside.')

  fetchFrom(root, [toHttps(upstream), upstream], [`+refs/tags/v*:${RELEASES}/v*`])
  const base = defaultBranchOf(root)
  const origin = originOf(root)
  fetchFrom(root, [toHttps(origin), origin], [`+refs/heads/${base}:refs/remotes/origin/${base}`])

  // One that stopped at a conflict goes on where it was; one that is done, and main has moved on from, is made again.
  const on = ran(root, ['symbolic-ref', '--short', '-q', 'HEAD']).out
  const resuming = !direct && on.startsWith('upgrade/') && (has(root, `origin/${base}`, 'HEAD') || pendingReleases(root, 'HEAD', to).tags.length > 0)
  if (direct) {
    if (on !== base) throw new Error(`--direct merges onto ${base}, and this is on ${on || 'no branch'}. Switch to it first.`)
    if (!has(root, `origin/${base}`, 'HEAD')) throw new Error(`${base} is behind origin. Pull it first.`)
  }
  const start = direct || resuming ? 'HEAD' : `origin/${base}`
  const { current: from } = pendingReleases(root, `origin/${base}`, to)
  const { tags } = pendingReleases(root, start, to)
  // What the whole upgrade brings, whichever of them an earlier run merged.
  const releases = pendingReleases(root, `origin/${base}`, to).tags
  const branch = direct ? base : resuming ? on : branchFor(releases.at(-1) ?? '')
  let result: Upgraded = { upstream, from, releases, merged: [], branch, base, pushed: false }
  if (releases.length === 0) return { ...result, branch: base }

  if (dryRun) {
    const files = (tag: string) => {
      const { ok, out } = ran(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', start, `${RELEASES}/${tag}`])
      return ok ? [] : out.split('\n').slice(1).filter(Boolean)
    }
    const last = tags.at(-1)
    const found = last ? files(last) : []
    return { ...result, merged: tags, ...(last && found.length > 0 ? { conflict: { tag: last, files: found } } : {}) }
  }

  // One that is open already: left as it is, or made again where main has moved on since.
  const theirBranch = `refs/remotes/origin/${branch}`
  const fetched = ran(root, ['fetch', '--quiet', '--no-tags', toHttps(origin), `+refs/heads/${branch}:${theirBranch}`], { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' })
  // Deleted there since it was last seen, as closing its pull request may do.
  if (!fetched.ok && /couldn't find remote ref/.test(fetched.err)) ran(root, ['update-ref', '-d', theirBranch])
  const commitAt = (ref: string) => ran(root, ['rev-parse', '--verify', '--quiet', ref]).out || undefined
  // Only opened, by a run that got no further: there is nothing on it to keep.
  const pushed = commitAt(theirBranch)
  const placeholder = pushed && isPlaceholder(root, pushed, `origin/${base}`) ? pushed : undefined
  const at = (ref: string) => {
    const found = direct || resuming ? undefined : commitAt(ref)
    return found && found !== placeholder && beyond(root, found, `origin/${base}`) > 0 ? found : undefined
  }
  const [here, there] = [at(`refs/heads/${branch}`), at(theirBranch)]
  // Here on it, with nothing left to merge and nothing to push.
  if (resuming && tags.length === 0 && pushed === run(root, ['rev-parse', 'HEAD'])) return { ...result, open: true }
  if (here && there && !has(root, here, there) && !has(root, there, here)) {
    throw new Error(`${branch} is one thing here and another on origin. Settle which it is first.`)
  }
  // Whichever has more of the two.
  const old = here && there ? (has(root, there, here) ? here : there) : (here ?? there)
  if (old && has(root, `origin/${base}`, old)) return { ...result, open: true }
  if (old) result = { ...result, again: true }
  const theirs = old ? run(root, ['rev-list', '--first-parent', '--no-merges', '--reverse', old, `^origin/${base}`, `^${RELEASES}/${releases.at(-1)}`]).split('\n').filter(Boolean) : []
  if (!direct && !resuming) run(root, ['switch', '--quiet', '--no-track', '-C', branch, `origin/${base}`])
  /** Where it cannot be made again by itself, it is as it was. */
  const asItWas = (why: string): never => {
    ran(root, ['merge', '--abort'])
    ran(root, ['cherry-pick', '--abort'])
    run(root, ['switch', '--quiet', '--no-track', '-C', branch, old!])
    throw new Error(`${base} has moved on since ${branch} was made, and it could not be made again by itself: ${why} Merge origin/${base} into it, and push it.`)
  }

  const last = tags.at(-1)
  const own = push && !direct ? githubRepo(origin) : undefined
  /** What is on origin, to be written over and nothing else: a branch made again, or what only opened its pull request. */
  let over = there ?? placeholder
  if (own) {
    result.pullRequest = gh(root, ['pr', 'list', '--repo', own, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty'])
    if (!result.pullRequest && last) {
      if (!pushed) {
        // CI goes by the last commit's message, and leaves one that says this alone. Not signed: it never gets to main.
        const empty = run(root, ['commit-tree', `origin/${base}^{tree}`, '-p', `origin/${base}`, '-m', `Open the pull request for ${last} [skip ci]`, '-m', 'The upgrade takes the place of this commit.'])
        // Refused, as where every branch has to be signed: it is opened with the upgrade in it, which then has no number.
        if (ran(root, ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:`, 'origin', `${empty}:refs/heads/${branch}`]).ok) over = empty
      }
      if (pushed || over) result.pullRequest = openPullRequest(root, own, result)
    }
  }
  const mergeNext = (tag: string): string[] => {
    try {
      return merge(root, tag, upstream, numberIn(result.pullRequest))
    } catch (cause) {
      if (!result.pullRequest || there) throw cause
      throw new Error(`${(cause as Error).message}\n\nIts pull request is open, with nothing in it yet: ${result.pullRequest}\nPut that right, and run this again.`, { cause })
    }
  }
  if (last) {
    let files = mergeNext(last)
    if (files.length === 0) result.merged = [last]
    else if (old) asItWas(`${last} conflicts in ${files.join(', ')}.`)
    else if (tags.length > 1) {
      run(root, ['merge', '--abort'])
      for (const tag of tags) {
        files = mergeNext(tag)
        if (files.length > 0) return { ...result, conflict: { tag, files } }
        result.merged.push(tag)
      }
    } else return { ...result, conflict: { tag: last, files } }
  }
  // And what was done on it beside the merges, as putting right what a check found.
  for (const commit of theirs) if (!ran(root, ['cherry-pick', commit]).ok) asItWas(`${run(root, ['log', '-1', '--format=“%s”', commit])} conflicts.`)
  // The modules that are checked out, at what is pinned now.
  ran(root, ['submodule', 'update', '--quiet'])

  if (!push) return result
  // As `origin` is set up, since that is how whoever runs this pushes.
  run(root, ['push', '--quiet', ...(direct ? [] : ['-u']), ...(over ? [`--force-with-lease=refs/heads/${branch}:${over}`] : []), 'origin', `HEAD:refs/heads/${branch}`])
  result.pushed = true
  if (own) result.pullRequest ??= openPullRequest(root, own, result)
  return result
}

/*
 * Merging it.
 */

interface Actor {
  actor_id: number | null
  actor_type: string
  bypass_mode: string
}

interface Ruleset {
  id: number
  name: string
  target: string
  enforcement: string
  conditions?: unknown
  rules: { type: string; parameters?: { allowed_merge_methods?: string[] } }[]
  /** Only for whoever may change them. */
  bypass_actors?: Actor[]
  source_type: string
  current_user_can_bypass?: string
}

/** The rulesets somebody was let past for one push, as they were before. */
interface Opened {
  repository: string
  rulesets: Ruleset[]
}

const wait = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/** Run gh, throwing with what it said when it fails. */
const ask = (cwd: string, args: string[], input?: unknown): string => {
  try {
    return execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: input === undefined ? '' : JSON.stringify(input) }).trim()
  } catch (cause) {
    const said = cause instanceof Error && 'stderr' in cause ? String(cause.stderr).trim() : ''
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed${said ? `: ${said}` : ''}`, { cause })
  }
}
const asked = <T>(cwd: string, args: string[]): T => JSON.parse(ask(cwd, args)) as T

/** What a ruleset asks, and of what: everything of it but who bypasses it. */
const asksOf = ({ name, target, enforcement, conditions, rules }: Ruleset) => ({ name, target, enforcement, conditions, rules })

const bypassesOf = ({ bypass_actors: actors = [] }: Pick<Ruleset, 'bypass_actors'>) => actors.map(({ actor_id: id, actor_type: type, bypass_mode: mode }) => `${type} ${id} ${mode}`)

/**
 * Who bypasses a ruleset, and nothing else of it: read again afterwards, since
 * a change can take a moment to show, and put back whole if anything else moved.
 */
const setBypass = (root: string, repository: string, ruleset: Ruleset, actors: readonly Actor[]): void => {
  const at = `repos/${repository}/rulesets/${ruleset.id}`
  const put = (body: object) => ask(root, ['api', '-X', 'PUT', at, '--silent', '--input', '-'], body)
  put({ bypass_actors: actors })
  let now: Ruleset
  for (let tries = 1; ; tries += 1) {
    now = asked<Ruleset>(root, ['api', at])
    if (JSON.stringify(asksOf(now)) !== JSON.stringify(asksOf(ruleset))) break
    if (JSON.stringify(bypassesOf(now)) === JSON.stringify(bypassesOf({ bypass_actors: [...actors] }))) return
    if (tries === 6) break
    wait(500 * tries)
  }
  put({ ...asksOf(ruleset), bypass_actors: ruleset.bypass_actors ?? [] })
  throw new Error(`The ruleset “${ruleset.name}” did not change as it was asked to, and was put back.`)
}

/** Kept while the settings are changed, so that a run that was cut short is put right by the next. */
const openedFile = (root: string): string => path.resolve(root, run(root, ['rev-parse', '--git-path', 'fg-dist-upgrade.json']))

/** What a run that was cut short had open, where there was one. */
const cutShort = (root: string): Opened | undefined => {
  const file = openedFile(root)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Opened) : undefined
}

const settingsOf = (repository: string, { id }: Ruleset): string => `https://github.com/${repository}/settings/rules/${id}`

/**
 * The rulesets a run that was cut short still lets somebody past, and where to
 * see each. For a dry run, which says so and leaves them; any other puts them
 * back before it does anything else.
 */
export const leftOpen = (root: string): { name: string; url: string }[] => {
  const before = cutShort(root)
  if (!before) return []
  const { repository, rulesets } = before
  return rulesets
    .filter((ruleset) => {
      const now = asked<Ruleset>(root, ['api', `repos/${repository}/rulesets/${ruleset.id}`])
      // Not shown to whoever may not change it, who cannot tell that it is as it was.
      return now.bypass_actors === undefined || JSON.stringify(bypassesOf(now)) !== JSON.stringify(bypassesOf(ruleset))
    })
    .map((ruleset) => ({ name: ruleset.name, url: settingsOf(repository, ruleset) }))
}

/** Every setting back as it was: each is tried, whatever becomes of the others. */
const close = (root: string, opened: Opened): void => {
  const { repository, rulesets } = opened
  const failed: string[] = []
  const back = (what: string, how: () => void) => {
    for (let tries = 1; ; tries += 1) {
      try {
        return how()
      } catch (cause) {
        if (tries === 3) return void failed.push(`${what}\n      ${(cause as Error).message}`)
        wait(1000 * tries)
      }
    }
  }
  for (const ruleset of rulesets) back(`the bypass list of the ruleset “${ruleset.name}”: ${settingsOf(repository, ruleset)}`, () => setBypass(root, repository, ruleset, ruleset.bypass_actors ?? []))
  if (failed.length > 0) throw new Error(`Could not put these settings of ${repository} back. Run this again, or change them there:\n${failed.map((each) => `  - ${each}`).join('\n')}`)
  rmSync(openedFile(root), { force: true })
}

/**
 * The rulesets on `base` that whoever runs this may not push past, but for
 * what a run that was cut short, `before`, has left them able to.
 */
const inTheWay = (root: string, repository: string, base: string, before?: Opened): Opened => {
  const rules = asked<{ ruleset_id: number; ruleset_source_type?: string; ruleset_source?: string }[]>(root, ['api', `repos/${repository}/rules/branches/${base}`])
  const theirs = rules.find(({ ruleset_source_type: source }) => source !== undefined && source !== 'Repository')
  if (theirs) throw new Error(`A ruleset of ${theirs.ruleset_source} holds for ${base} here, and it is not this repository's to change.`)
  const rulesets = [...new Set(rules.map(({ ruleset_id: id }) => id))]
    .map((id) => asked<Ruleset>(root, ['api', `repos/${repository}/rulesets/${id}`]))
    .filter(({ id, current_user_can_bypass: can }) => can !== 'always' || before?.rulesets.some((ruleset) => ruleset.id === id))
  if (rulesets.length > 0 && !asked<{ permissions?: { admin?: boolean } }>(root, ['api', `repos/${repository}`]).permissions?.admin) {
    throw new Error(`Only an admin of ${repository} can merge an upgrade: whoever gh is signed in as is not one.`)
  }
  return { repository, rulesets }
}

interface Check {
  name?: string
  context?: string
  status?: string
  conclusion?: string
  state?: string
  startedAt?: string
}

/** The checks that have not passed, each by its latest run. A skipped one has; and the one that keeps an upgrade from being squashed waits for this. */
export const unpassed = (checks: readonly Check[]): { failed: string[]; pending: string[] } => {
  const latest = new Map<string, Check>()
  for (const check of checks) {
    const name = check.name ?? check.context ?? ''
    if (name === UPGRADE_CHECK) continue
    const known = latest.get(name)
    if (!known || (check.startedAt ?? '') >= (known.startedAt ?? '')) latest.set(name, check)
  }
  const of = (is: (check: Check) => boolean) => [...latest].flatMap(([name, check]) => (is(check) ? [name] : []))
  const pending = (check: Check) => (check.state ? ['PENDING', 'EXPECTED'].includes(check.state) : check.status !== 'COMPLETED')
  const passed = (check: Check) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.state ?? check.conclusion ?? '')
  return { failed: of((check) => !pending(check) && !passed(check)), pending: of(pending) }
}

export interface Merged {
  repository: string
  number: number
  tag: string
  base: string
  /** The branch it was made on, and the commit of it that was checked, which `base` moves to. */
  branch: string
  head: string
  /** It was a draft, and is marked ready first. */
  draft: boolean
  /** The rulesets whoever runs it is let past, for that one push. */
  past: string[]
  /** Settings a run that was cut short had left changed, and this one put back. */
  repaired: boolean
  /** Whether GitHub then deletes the branch, as the repository is set to. Asked on a dry run only. */
  deletes?: boolean
  /** Whether the check that had it wait says that it is merged, or on a dry run would. Not there where none waits. */
  settles?: boolean
}

/**
 * Merge the upgrade's pull request, by moving `base` forward to it: only an
 * upgrade, a branch of this repository's own that has a release `base` has not,
 * whatever it is called, with every check passed on it as it is now, and only
 * from where `base` is. Whoever runs it is let past the rules on `base` for that
 * one push, and no longer, whether or not it went through. GitHub sees the pull
 * request as merged by itself, and the check that had it wait is told that it is.
 *
 * A dry run makes all the same checks, and stops there: it answers what would
 * be done, and what a run that was cut short left open is left so (`leftOpen`
 * says what). It fetches, as the checks need what is there now.
 */
export const mergeUpgrade = (root: string, { url, dryRun = false }: Pick<UpgradeOptions, 'url' | 'dryRun'> = {}): Merged => {
  const origin = originOf(root)
  const repository = githubRepo(origin)
  if (!repository) throw new Error(`${describeRemote(origin)} is not on GitHub, so there is no pull request to merge.`)
  const before = cutShort(root)
  if (before && !dryRun) close(root, before)

  const base = defaultBranchOf(root)
  const fields = 'number,headRefName,headRefOid,isDraft,isCrossRepository,statusCheckRollup'
  type Found = { number: number; headRefName: string; headRefOid: string; isDraft: boolean; isCrossRepository: boolean; statusCheckRollup: Check[] | null }
  const open = asked<Found[]>(root, ['pr', 'list', '--repo', repository, '--base', base, '--state', 'open', '--limit', '100', '--json', fields]).filter(({ isCrossRepository: other }) => !other)

  // An upgrade by what it brings: a release of upstream's that is not on `base`.
  const upstream = url ?? upstreamOf(root)
  if (!upstream) throw new Error('This is a fork of nothing that is known here. Say of what, with --url <git-url>.')
  fetchFrom(root, [toHttps(upstream), upstream], [`+refs/tags/v*:${RELEASES}/v*`])
  fetchFrom(root, [toHttps(origin), origin], [...new Set([base, ...open.map(({ headRefName: head }) => head)])].map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`))
  const releases = releasesIn(root).filter((tag) => !has(root, `${RELEASES}/${tag}`, `origin/${base}`))
  const upgrades = open.flatMap((pull) => {
    const tag = releases.findLast((release) => has(root, `${RELEASES}/${release}`, pull.headRefOid))
    return tag ? [{ ...pull, tag }] : []
  })
  const byName = ({ headRefName: head }: Found) => head.startsWith('upgrade/')
  if (upgrades.length === 0) {
    const named = open.find(byName)
    if (named) throw new Error(`#${named.number} does not have ${named.headRefName.slice('upgrade/'.length)} of ${nameOf(upstream)}, whatever its branch is called. Nothing was merged.`)
    throw new Error(`There is no upgrade to merge into ${base} of ${repository}: no pull request there brings a release of ${nameOf(upstream)}. \`pnpm dist upgrade\` opens one.`)
  }
  // Work that was started on top of an upgrade brings the release as well.
  const [found, ...others] = upgrades.filter(byName).length === 1 ? upgrades.filter(byName) : upgrades
  if (others.length > 0) throw new Error(`There is more than one upgrade open. Close those that are not wanted:\n${[found, ...others].map(({ number, headRefName: head }) => `  #${number}  ${head}`).join('\n')}`)
  const { number, headRefName: branch, headRefOid: head, tag } = found

  const { failed, pending } = unpassed(found.statusCheckRollup ?? [])
  if (failed.length > 0) throw new Error(`These checks failed on #${number}. Nothing was merged:\n${failed.map((name) => `  ${name}`).join('\n')}`)
  if (pending.length > 0) throw new Error(`These checks are still running on #${number}. Nothing was merged:\n${pending.map((name) => `  ${name}`).join('\n')}`)
  if ((found.statusCheckRollup ?? []).length === 0 && run(root, ['ls-tree', '--name-only', head, '.github/workflows/']) !== '') throw new Error(`No check has started on #${number} yet. Nothing was merged.`)
  if (!has(root, `origin/${base}`, head)) throw new Error(`${base} has moved on since #${number} was made. \`pnpm dist upgrade\` makes it again from there, and its checks run again. Nothing was merged.`)

  const opened = inTheWay(root, repository, base, dryRun ? before : undefined)
  const merged: Merged = { repository, number, tag, base, branch, head, draft: found.isDraft, past: opened.rulesets.map(({ name }) => name), repaired: before !== undefined && !dryRun }
  // One that failed instead, as those written before 0.1.0-alpha.14 do, cannot be told anything.
  const waits = (found.statusCheckRollup ?? []).some(({ context }) => context === UPGRADE_CHECK)
  if (dryRun) return { ...merged, ...(waits ? { settles: true } : {}), deletes: asked<{ delete_branch_on_merge?: boolean }>(root, ['api', `repos/${repository}`]).delete_branch_on_merge === true }

  // Whatever interrupts it, what was changed is put back first.
  const hold = () => {}
  process.on('SIGINT', hold)
  process.on('SIGTERM', hold)
  try {
    writeFileSync(openedFile(root), JSON.stringify(opened))
    if (opened.rulesets.length > 0) {
      const me: Actor = { actor_id: asked<{ id: number }>(root, ['api', 'user']).id, actor_type: 'User', bypass_mode: 'always' }
      for (const ruleset of opened.rulesets) setBypass(root, repository, ruleset, [...(ruleset.bypass_actors ?? []), me])
    }
    if (found.isDraft) ask(root, ['pr', 'ready', String(number), '--repo', repository])
    try {
      for (let tries = 1; ; tries += 1) {
        // The commit that was checked, and never by force: refused, had it moved since.
        const { ok, out, err } = ran(root, ['push', '--quiet', 'origin', `${head}:refs/heads/${base}`])
        if (ok) break
        // Being let through can take a moment to count. Anything else it says is so.
        if (tries === 4 || !/GH013|rule violation|protected branch|not allowed|declined/i.test(err || out)) throw new Error(`Could not move ${base} to #${number}:\n${err || out}`)
        wait(1500 * tries)
      }
    } catch (cause) {
      if (found.isDraft) gh(root, ['pr', 'ready', String(number), '--repo', repository, '--undo'])
      throw cause
    }
  } finally {
    try {
      close(root, opened)
    } finally {
      process.off('SIGINT', hold)
      process.off('SIGTERM', hold)
    }
  }
  fetchFrom(root, [toHttps(origin), origin], [`+refs/heads/${base}:refs/remotes/origin/${base}`])
  if (!has(root, head, `origin/${base}`)) throw new Error(`${base} is not at #${number}, though the push went through. Look at ${repository} before running this again.`)
  if (!waits) return merged
  // The commit is on `base` for good, and would say there that it waits.
  const says = ['state=success', `context=${UPGRADE_CHECK}`, `description=Merged #${number}, as it was checked`, `target_url=https://github.com/${repository}/pull/${number}`]
  return { ...merged, settles: gh(root, ['api', '-X', 'POST', `repos/${repository}/statuses/${head}`, ...says.flatMap((field) => ['-f', field])]) !== undefined }
}
