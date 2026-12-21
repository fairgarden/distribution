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
 * It goes in by a pull request, which `mergeUpgrade` merges. Most repositories
 * allow squashes only, and that is worth keeping: nobody, whoever they are,
 * should merge anything else in another way by accident, nor squash this. So
 * the pull request is a draft, which nobody can merge; and a merge commit is
 * let through for as long as it takes to merge this one, and no longer.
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
const merge = (root: string, tag: string, upstream: string): string[] => {
  const { ok, out, err } = ran(root, ['merge', '--ff', '--quiet', '-m', `Merge ${tag} from ${nameOf(upstream)}`, `${RELEASES}/${tag}`])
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
  /** The branch it goes into. */
  base: string
  pushed: boolean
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
      '**Merge this with `pnpm dist upgrade --merge`.** It has to be a merge commit: squashed, git no longer knows that this repository has the release, and the next upgrade conflicts with this one. It is a draft so that nobody does.\n',
  }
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

  // One that stopped at a conflict goes on where it was.
  const on = ran(root, ['symbolic-ref', '--short', '-q', 'HEAD']).out
  const resuming = !direct && on.startsWith('upgrade/')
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
  const result: Upgraded = { upstream, from, releases, merged: [], branch, base, pushed: false }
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

  if (!direct && !resuming) {
    if (ran(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok) {
      throw new Error(`There is a branch ${branch} already. Switch to it to go on with it, or delete it to start over.`)
    }
    run(root, ['switch', '--quiet', '--no-track', '-c', branch, `origin/${base}`])
  }

  const last = tags.at(-1)
  if (last) {
    let files = merge(root, last, upstream)
    if (files.length === 0) result.merged = [last]
    else if (tags.length > 1) {
      run(root, ['merge', '--abort'])
      for (const tag of tags) {
        files = merge(root, tag, upstream)
        if (files.length > 0) return { ...result, conflict: { tag, files } }
        result.merged.push(tag)
      }
    } else return { ...result, conflict: { tag: last, files } }
  }
  // The modules that are checked out, at what is pinned now.
  ran(root, ['submodule', 'update', '--quiet'])

  if (!push) return result
  // As `origin` is set up, since that is how whoever runs this pushes.
  run(root, ['push', '--quiet', ...(direct ? [] : ['-u']), 'origin', `HEAD:refs/heads/${branch}`])
  result.pushed = true
  if (direct) return result
  const own = githubRepo(origin)
  if (!own) return result
  const { title, body } = describeUpgrade(result)
  const open = gh(root, ['pr', 'list', '--repo', own, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty'])
  const create = ['pr', 'create', '--repo', own, '--base', base, '--head', branch, '--title', title, '--body', body]
  // A draft, that nobody squashes it; but where a repository has none, a pull request.
  result.pullRequest = open ?? (gh(root, [...create, '--draft']) ?? gh(root, create))?.split('\n').findLast((line) => line.startsWith('https://'))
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

/** What was changed for one merge, as it was before. */
interface Opened {
  repository: string
  /** Merge commits were off. */
  setting: boolean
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

const setMergeCommits = (root: string, repository: string, allowed: boolean): void => {
  ask(root, ['api', '-X', 'PATCH', `repos/${repository}`, '-F', `allow_merge_commit=${allowed}`, '--silent'])
}

/** What a ruleset asks, and of what: everything of it but who bypasses it. */
const asksOf = ({ name, target, enforcement, conditions, rules }: Ruleset) => ({ name, target, enforcement, conditions, rules })

/** Who bypasses a ruleset, and nothing else of it: read again afterwards, and put back whole if anything else moved. */
const setBypass = (root: string, repository: string, ruleset: Ruleset, actors: readonly Actor[]): void => {
  const at = `repos/${repository}/rulesets/${ruleset.id}`
  const put = (body: object) => ask(root, ['api', '-X', 'PUT', at, '--silent', '--input', '-'], body)
  put({ bypass_actors: actors })
  const now = asked<Ruleset>(root, ['api', at])
  if (JSON.stringify(asksOf(now)) === JSON.stringify(asksOf(ruleset)) && (now.bypass_actors ?? []).length === actors.length) return
  put({ ...asksOf(ruleset), bypass_actors: ruleset.bypass_actors ?? [] })
  throw new Error(`The ruleset “${ruleset.name}” did not change as it was asked to, and was put back.`)
}

/** Kept while the settings are changed, so that a run that was cut short is put right by the next. */
const openedFile = (root: string): string => path.resolve(root, run(root, ['rev-parse', '--git-path', 'fg-dist-upgrade.json']))

/** Every setting back as it was: each is tried, whatever becomes of the others. */
const close = (root: string, opened: Opened): void => {
  const { repository, setting, rulesets } = opened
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
  for (const ruleset of rulesets) back(`the bypass list of the ruleset “${ruleset.name}”: https://github.com/${repository}/settings/rules/${ruleset.id}`, () => setBypass(root, repository, ruleset, ruleset.bypass_actors ?? []))
  if (setting) back(`merge commits, to be off again: https://github.com/${repository}/settings`, () => setMergeCommits(root, repository, false))
  if (failed.length > 0) throw new Error(`Could not put these settings of ${repository} back. Run this again, or change them there:\n${failed.map((each) => `  - ${each}`).join('\n')}`)
  rmSync(openedFile(root), { force: true })
}

/** What stands in the way of a merge commit into `base`, as it is now. */
const inTheWay = (root: string, repository: string, base: string): Opened => {
  const { allow_merge_commit: allowed, permissions } = asked<{ allow_merge_commit?: boolean; permissions?: { admin?: boolean } }>(root, ['api', `repos/${repository}`])
  if (!permissions?.admin) throw new Error(`Only an admin of ${repository} can merge an upgrade: whoever gh is signed in as is not one.`)
  const rules = asked<{ type: string; ruleset_id: number; ruleset_source_type?: string; ruleset_source?: string; parameters?: { allowed_merge_methods?: string[] } }[]>(root, ['api', `repos/${repository}/rules/branches/${base}`])
  const against = rules.filter(({ type, parameters }) => type === 'required_linear_history' || (type === 'pull_request' && parameters?.allowed_merge_methods?.includes('merge') === false))
  const theirs = against.find(({ ruleset_source_type: source }) => source !== undefined && source !== 'Repository')
  if (theirs) throw new Error(`A ruleset of ${theirs.ruleset_source} forbids merge commits here, and it is not this repository's to change.`)
  const rulesets = [...new Set(against.map(({ ruleset_id: id }) => id))]
    .map((id) => asked<Ruleset>(root, ['api', `repos/${repository}/rulesets/${id}`]))
    .filter(({ current_user_can_bypass: can }) => can === undefined || can === 'never')
  return { repository, setting: allowed === false, rulesets }
}

interface Check {
  name?: string
  context?: string
  status?: string
  conclusion?: string
  state?: string
  startedAt?: string
}

/** The checks that have not passed, each by its latest run. A skipped one has; and the one that keeps an upgrade from being squashed never does. */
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
  /** Settings a run that was cut short had left changed, and this one put back. */
  repaired: boolean
}

/**
 * Merge the upgrade's pull request, with a merge commit. Only an upgrade: a
 * branch this made, that has the release it is named for, with every check
 * passed on it as it is now. What the repository's settings have against a
 * merge commit is lifted for this one merge, and is as it was afterwards,
 * whether or not it went through.
 */
export const mergeUpgrade = (root: string, { url }: Pick<UpgradeOptions, 'url'> = {}): Merged => {
  const origin = originOf(root)
  const repository = githubRepo(origin)
  if (!repository) throw new Error(`${describeRemote(origin)} is not on GitHub, so there is no pull request to merge.`)
  const file = openedFile(root)
  const repaired = existsSync(file)
  if (repaired) close(root, JSON.parse(readFileSync(file, 'utf8')) as Opened)

  const base = defaultBranchOf(root)
  const fields = 'number,headRefName,headRefOid,isDraft,isCrossRepository,mergeable,statusCheckRollup'
  type Found = { number: number; headRefName: string; headRefOid: string; isDraft: boolean; isCrossRepository: boolean; mergeable: string; statusCheckRollup: Check[] | null }
  const open = asked<Found[]>(root, ['pr', 'list', '--repo', repository, '--base', base, '--state', 'open', '--limit', '100', '--json', fields]).filter(({ headRefName: head, isCrossRepository: other }) => head.startsWith('upgrade/') && !other)
  if (open.length === 0) throw new Error(`There is no upgrade to merge into ${base} of ${repository}. \`pnpm dist upgrade\` opens one.`)
  if (open.length > 1) throw new Error(`There is more than one upgrade open. Close those that are not wanted:\n${open.map(({ number, headRefName: head }) => `  #${number}  ${head}`).join('\n')}`)
  let [found] = open
  const { number, headRefName: branch, headRefOid: head } = found
  const tag = branch.slice('upgrade/'.length)

  // That it is what its name says: it has upstream's release.
  const upstream = url ?? upstreamOf(root)
  if (!upstream) throw new Error('This is a fork of nothing that is known here. Say of what, with --url <git-url>.')
  fetchFrom(root, [toHttps(upstream), upstream], [`+refs/tags/v*:${RELEASES}/v*`])
  fetchFrom(root, [toHttps(origin), origin], [`+refs/heads/${branch}:refs/remotes/origin/${branch}`])
  if (!releasesIn(root).includes(tag) || !has(root, `${RELEASES}/${tag}`, head)) throw new Error(`#${number} does not have ${tag} of ${nameOf(upstream)}, whatever its branch is called. Nothing was merged.`)

  const { failed, pending } = unpassed(found.statusCheckRollup ?? [])
  if (failed.length > 0) throw new Error(`These checks failed on #${number}. Nothing was merged:\n${failed.map((name) => `  ${name}`).join('\n')}`)
  if (pending.length > 0) throw new Error(`These checks are still running on #${number}. Nothing was merged:\n${pending.map((name) => `  ${name}`).join('\n')}`)
  if ((found.statusCheckRollup ?? []).length === 0 && run(root, ['ls-tree', '--name-only', head, '.github/workflows/']) !== '') throw new Error(`No check has started on #${number} yet. Nothing was merged.`)
  // GitHub works it out when first asked.
  for (let tries = 0; found.mergeable === 'UNKNOWN' && tries < 5; tries += 1) {
    wait(2000)
    found = { ...found, ...asked<Pick<Found, 'mergeable'>>(root, ['pr', 'view', String(number), '--repo', repository, '--json', 'mergeable']) }
  }
  if (found.mergeable === 'CONFLICTING') throw new Error(`#${number} conflicts with what ${base} has now. Merge origin/${base} into ${branch}, and push it.`)

  const opened = inTheWay(root, repository, base)
  // Whatever interrupts it, what was changed is put back first.
  const hold = () => {}
  process.on('SIGINT', hold)
  process.on('SIGTERM', hold)
  try {
    writeFileSync(file, JSON.stringify(opened))
    if (opened.setting) setMergeCommits(root, repository, true)
    // Only whoever runs this, and only by a pull request: never a push.
    const me: Actor = { actor_id: asked<{ id: number }>(root, ['api', 'user']).id, actor_type: 'User', bypass_mode: 'pull_request' }
    for (const ruleset of opened.rulesets) setBypass(root, repository, ruleset, [...(ruleset.bypass_actors ?? []), me])
    if (found.isDraft) ask(root, ['pr', 'ready', String(number), '--repo', repository])
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          ask(root, ['pr', 'merge', String(number), '--repo', repository, '--merge', '--admin', '--match-head-commit', head])
          break
        } catch (cause) {
          // The settings can take a moment to count. Anything else it says is so.
          if (tries === 4 || !/not allowed|rule violation|not mergeable/i.test((cause as Error).message)) throw cause
          wait(1500 * tries)
        }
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
  if (!has(root, `${RELEASES}/${tag}`, `origin/${base}`)) throw new Error(`#${number} is merged, and ${base} does not have ${tag} in its history: it was not merged with a merge commit.`)
  return { repository, number, tag, base, repaired }
}
