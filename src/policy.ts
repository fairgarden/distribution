import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import semver from 'semver'
import { packageDir } from './packages.ts'

/**
 * A distribution's policy: the organization's rules for every service it
 * ships, kept in `policies/` beside `apps/` and `packages/`, and marked by the
 * `.manifest` that says whose they are.
 *
 * It is built in layers — each module's own `policies/`, then the policy of
 * any distribution this one extends, then its own — into one bundle, named
 * after the distribution's version and what is in it. `policies/` is a
 * workspace package, so turbo builds it once, and every service's build
 * takes a copy (`fg-dist policy use`) to run. Upgrading a module brings its
 * rules; the organization's stay as they were.
 *
 * Compiling is `@fairgarden/policy`'s: this finds the layers and hands them
 * to whichever `fg-policy` the distribution installed.
 */

export const POLICIES = 'policies'
/** Where the bundle is built, inside `policies/`. */
export const BUILT = path.join('dist', 'policies.tar.gz')
/** Where a service has it, inside the service; `@fairgarden/policy` looks there. The whole policy, which any opa reads. */
export const USED = path.join('.policy', 'policies.tar.gz')
/** Beside it, where the service runs a smaller bundle: that one, which decides, and leaves the whole one to be shown. */
export const USED_MINIFIED = path.join('.policy', 'policies.min.tar.br')
/** What marks a project as running the policy, in its build script. */
const USES = 'fg-dist policy use'

export interface DistributionPolicy {
  /** The distribution's root. */
  root: string
  /** Its `policies/`. */
  dir: string
  /** The distribution's version: the release every revision belongs to. */
  version: string | undefined
  /** Each module's own `policies/`. */
  bases: string[]
  /**
   * The `policies/` of each organization this one follows, the furthest
   * first: the published policy of each distribution it extends, and each
   * repository it follows, as a submodule, and whatever those follow.
   */
  parents: string[]
  /** Where the bundle is built. */
  built: string
}

interface PackageJson {
  name?: string
  version?: string
  scripts?: Record<string, string>
  distribution?: { extends?: string; follows?: string[] }
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T

/** A `policies/` with a `.manifest` is an organization's; a module's own has none. */
const isOrganizations = (dir: string) => existsSync(path.join(dir, '.manifest'))

/**
 * The policy of each organization `root` follows, the furthest first, each
 * once: what it extends, as published, and what that extends; then each
 * repository its `distribution.follows` names, relative to it, and what that
 * follows. Something followed always comes before what follows it.
 */
const parentsOf = (root: string, seen = new Set<string>()): string[] => {
  const { extends: parent, follows = [] } = readJson<PackageJson>(path.join(root, 'package.json')).distribution ?? {}
  const found: string[] = []
  if (parent && !seen.has(parent)) {
    seen.add(parent)
    try {
      const parentRoot = path.dirname(createRequire(path.join(root, 'package.json')).resolve(`${parent}/package.json`))
      const dir = path.join(parentRoot, POLICIES)
      found.push(...parentsOf(parentRoot, seen), ...(isOrganizations(dir) ? [dir] : []))
    } catch {
      // Not installed: `fg-dist check` says so; there is nothing to build on.
    }
  }
  for (const follow of follows) {
    const followed = path.resolve(root, follow)
    const dir = path.join(followed, POLICIES)
    if (!isOrganizations(dir)) {
      throw new Error(
        `${path.join(root, 'package.json')} follows ${follow}, which has no ${POLICIES}/.manifest: is its submodule checked out? (git submodule update --init --recursive)`
      )
    }
    const real = realpathSync(dir)
    if (seen.has(real)) continue
    seen.add(real)
    found.push(...(existsSync(path.join(followed, 'package.json')) ? parentsOf(followed, seen) : []), dir)
  }
  return found
}

const describe = (root: string): DistributionPolicy => {
  const bases: string[] = []
  for (const group of ['apps', 'packages']) {
    const entries = existsSync(path.join(root, group)) ? readdirSync(path.join(root, group)).sort() : []
    for (const name of entries) {
      const dir = path.join(root, group, name, POLICIES)
      if (existsSync(dir) && statSync(dir).isDirectory() && !isOrganizations(dir)) bases.push(dir)
    }
  }
  const dir = path.join(root, POLICIES)
  return {
    root,
    dir,
    version: readJson<PackageJson>(path.join(root, 'package.json')).version,
    bases,
    // Its own policies are never a parent of its own, should what it follows lead back to it.
    parents: parentsOf(root, new Set(existsSync(dir) ? [realpathSync(dir)] : [])),
    built: path.join(dir, BUILT),
  }
}

/**
 * The distribution around `from`, if it has a policy: the nearest directory
 * above with an organization's `policies/`. Found on disk rather than by
 * git, which a build host may not have, and which stops at a submodule.
 */
export const findPolicy = (from: string): DistributionPolicy | undefined => {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (path.basename(dir) === POLICIES && isOrganizations(dir)) return describe(path.dirname(dir))
    if (isOrganizations(path.join(dir, POLICIES))) return describe(dir)
    if (path.dirname(dir) === dir) return undefined
  }
}

/** The `fg-policy` the distribution installed, from `from` or its root: where it is, and which version. */
const fgPolicy = (policy: DistributionPolicy, from: string): { cli: string; version?: string } => {
  for (const base of [from, policy.dir, policy.root]) {
    const dir = packageDir(base, '@fairgarden/policy')
    if (!dir) continue
    const { bin, version } = readJson<{ bin: Record<string, string>; version?: string }>(path.join(dir, 'package.json'))
    return { cli: path.join(dir, bin['fg-policy']), version }
  }
  throw new Error('@fairgarden/policy is not installed here; add it to policies/package.json.')
}

const layerArgs = (policy: DistributionPolicy) => {
  const relative = (dir: string) => path.relative(policy.root, dir)
  return [
    '--dir',
    relative(policy.dir),
    ...policy.bases.flatMap((dir) => ['--base', relative(dir)]),
    ...policy.parents.flatMap((dir) => ['--parent', relative(dir)]),
  ]
}

const run = (policy: DistributionPolicy, from: string, args: string[]) => {
  const result = spawnSync(process.execPath, [fgPolicy(policy, from).cli, ...args], { cwd: policy.root, stdio: 'inherit' })
  if (result.error) throw result.error
  return result.status ?? 1
}

/** What a layer's walk never enters: installed packages and built output, which hold no rules of its own. */
const SKIPPED = new Set(['node_modules', 'dist'])

/**
 * Every file under `dir`, relative to it. It never enters `node_modules` or
 * `dist`, and it lists each real folder once, however many links lead to
 * it: a policy beside a workspace's packages has links to them, and one of
 * those that links back (a docs site and the design system it documents)
 * would otherwise be walked until memory ran out.
 */
const filesUnder = (dir: string): string[] => {
  const files: string[] = []
  const seen = new Set<string>()
  const walk = (relative: string): void => {
    const here = path.join(dir, relative)
    const real = realpathSync(here)
    if (seen.has(real)) return
    seen.add(real)
    for (const entry of readdirSync(here, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue
      const child = path.join(relative, entry.name)
      const folder =
        entry.isDirectory() ||
        (entry.isSymbolicLink() && statSync(path.join(here, entry.name), { throwIfNoEntry: false })?.isDirectory())
      if (folder) walk(child)
      else files.push(child)
    }
  }
  walk('')
  return files
}

/**
 * What the bundle is built from, as a digest: every rule, setting and
 * manifest in every layer, and the version it is named after. A bundle built
 * from anything else — a rule since changed, added or deleted — is out of date.
 */
export const inputsDigest = (policy: DistributionPolicy): string => {
  const hash = createHash('sha256').update(`${policy.version ?? ''}\0`)
  for (const dir of [...policy.bases, ...policy.parents, policy.dir]) {
    const files = filesUnder(dir)
      .filter((file) => /(\.rego|data\.json|\.manifest)$/.test(file))
      .sort()
    for (const file of files) {
      hash.update(`${path.relative(policy.root, path.join(dir, file)).split(path.sep).join('/')}\0`)
      hash.update(readFileSync(path.join(dir, file))).update('\0')
    }
  }
  return hash.digest('hex')
}

/**
 * What `fg-policy` can write beside the whole bundle, for a service to run:
 * all of it without what is only for people to read, and each namespace's
 * decisions by themselves. Both are compressed as only the services read.
 */
export interface SmallerBundles {
  minify?: boolean
  split?: boolean
}

const ARCHIVE = '.tar.gz'
const MINIFIED_ARCHIVE = '.tar.br'
/** Where `fg-policy` writes each, beside a bundle at `built`: `policies.min.tar.br`, and a folder, `policies.split`. */
const beside = (built: string) => {
  const name = built.endsWith(ARCHIVE) ? built.slice(0, -ARCHIVE.length) : built
  return { minify: `${name}.min${MINIFIED_ARCHIVE}`, split: `${name}.split` }
}

/** The first `fg-policy` that writes them. */
const WRITES_SMALLER = '0.1.0-alpha.5'

/**
 * Beside each thing built, the whole bundle and each smaller one: the digest
 * of what it was built from. Each has its own, as a later build may write one
 * and not another, which is then out of date.
 */
const inputsFile = (built: string) => `${built}.inputs`

const isBuiltFrom = (built: string, digest: string) =>
  existsSync(built) && existsSync(inputsFile(built)) && readFileSync(inputsFile(built), 'utf8').trim() === digest

/**
 * Build the bundle, named after the distribution's version; and beside it,
 * the smaller ones asked for. One an earlier build wrote there, and this does
 * not, is taken away, as it may hold rules since changed.
 */
export const buildPolicy = (policy: DistributionPolicy, from = policy.root, out = policy.built, smaller: SmallerBundles = {}): number => {
  if (smaller.minify || smaller.split) {
    const { version } = fgPolicy(policy, from)
    if (version && semver.valid(version) && semver.lt(version, WRITES_SMALLER)) {
      throw new Error(`@fairgarden/policy ${version} cannot write smaller bundles: update it to ${WRITES_SMALLER} or later.`)
    }
  }
  const digest = inputsDigest(policy)
  const status = run(policy, from, [
    'build',
    ...layerArgs(policy),
    ...(policy.version ? ['--release', policy.version] : []),
    '--out',
    out,
    ...(smaller.minify ? ['--minify'] : []),
    ...(smaller.split ? ['--split'] : []),
  ])
  if (status !== 0) return status
  writeFileSync(inputsFile(out), `${digest}\n`)
  const written = beside(out)
  for (const kind of ['minify', 'split'] as const) {
    const at = written[kind]
    if (smaller[kind]) writeFileSync(inputsFile(at), `${digest}\n`)
    // Only what says a build here wrote it.
    else if (existsSync(inputsFile(at))) {
      rmSync(at, { recursive: true, force: true })
      rmSync(inputsFile(at))
    }
  }
  return status
}

/** Each module's tests on its own rules, then the organization's on them all. */
export const testPolicy = (policy: DistributionPolicy, from = policy.root): number =>
  run(policy, from, ['test', ...layerArgs(policy)])

/** The organization's rules, compiled on every module's and linted with the repository's Regal configuration. */
export const lintPolicy = (policy: DistributionPolicy, from = policy.root): number =>
  run(policy, from, ['lint', ...layerArgs(policy)])

/** Where Regal reads its configuration, in an editor and in `fg-policy lint` alike: the repository's own. */
export const REGAL_CONFIG = '.regal/config.yaml'

/**
 * What a distribution's Regal configuration starts as: Regal's rules, but for
 * one that an organization's policy cannot keep, and references to what only
 * the build puts beside it or Regal cannot read, which an editor never sees;
 * and with the functions refused that would make a decision depend on more
 * than what it is asked. Long words keep to the line length in METADATA, where
 * YAML wraps them as Markdown would.
 */
export const REGAL_CONFIG_TEXT = `# How Regal checks this repository's Rego, in an editor and in
# \`pnpm dist policy lint\` alike: Regal's rules, but for these.
rules:
  idiomatic:
    directory-package-mismatch:
      # The organization's rules go into the packages its services ask, such
      # as a service's \`withheld\`, wherever they are kept; and a policy is
      # named for what it decides, so a heading can be renumbered or moved
      # without renaming what other policies, the organizations under it and
      # the services refer to.
      level: ignore
  imports:
    # What the build puts beside the organization's rules, which Regal in an
    # editor never sees: each module's own policies, and each standard's
    # package, which the build writes from the documents that fill it.
    unresolved-import:
      except-imports:
        - "data.org.fairgarden.**"
    # The same; the documents, which a module's own policies read whichever
    # organization's they are, and which are not here where procedure keeps
    # them in its database; what Regal's own rules read, in .regal/rules/; and
    # settings, in a folder named settings, which are JSON Regal does not read.
    unresolved-reference:
      except-paths:
        - "data.org.fairgarden.**"
        - "data.handbook"
        - "data.handbook.**"
        - "data.regal.**"
        - "data.**.settings"
        - "data.**.settings.**"
  custom:
    # A decision is made from what it is asked, the rules and their settings,
    # so that each service, and each test, comes to the same one: never from
    # the network, what the machine it runs on holds, or chance.
    forbidden-function-call:
      level: error
      forbidden-functions:
        - http.send
        - net.lookup_ip_addr
        - opa.runtime
        - rand.intn
        - uuid.rfc4122
`

/**
 * Give the repository a Regal configuration if it has none, or with `check`,
 * say whether it needs one. One it has is never changed. Returns whether it
 * was missing.
 */
export const setupRegal = (policy: DistributionPolicy, { check = false } = {}): boolean => {
  const file = path.join(policy.root, REGAL_CONFIG)
  if (existsSync(file) || existsSync(path.join(policy.root, '.regal.yaml'))) return false
  if (!check) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, REGAL_CONFIG_TEXT)
  }
  return true
}

/** Where markdownlint reads its configuration, in an editor and in `fg-policy lint` alike: the repository's own. */
export const MARKDOWNLINT_CONFIG = '.markdownlint.jsonc'

/** The other names markdownlint reads its configuration under, at the repository's root. */
const MARKDOWNLINT_CONFIGS = [
  MARKDOWNLINT_CONFIG,
  '.markdownlint.json',
  '.markdownlint.yaml',
  '.markdownlint.yml',
  '.markdownlint.cjs',
  '.markdownlint.mjs',
  '.markdownlint-cli2.jsonc',
  '.markdownlint-cli2.yaml',
  '.markdownlint-cli2.cjs',
  '.markdownlint-cli2.mjs',
]

/**
 * What a distribution's markdownlint configuration starts as: every rule,
 * but for two the documents' Markdown cannot keep as markdownlint has them.
 */
export const MARKDOWNLINT_CONFIG_TEXT = `// How markdownlint checks this repository's Markdown, in an editor and in
// \`pnpm dist policy lint\` alike: every rule, but for these.
{
  // A policy's comments have the same headings under it as the next one's:
  // Purpose, Text, Notes. Only headings side by side must differ.
  "MD024": { "siblings_only": true },
  // A heading is its words as adopted, on one line: Markdown cannot break
  // one. Every other line keeps to 80, or runs on only by what has no space
  // in it, as an address.
  "MD013": { "headings": false }
}
`

/**
 * Give the repository a markdownlint configuration if it has none, or with
 * `check`, say whether it needs one. One it has is never changed. Returns
 * whether it was missing.
 */
export const setupMarkdownlint = (policy: DistributionPolicy, { check = false } = {}): boolean => {
  if (MARKDOWNLINT_CONFIGS.some((name) => existsSync(path.join(policy.root, name)))) return false
  if (!check) writeFileSync(path.join(policy.root, MARKDOWNLINT_CONFIG), MARKDOWNLINT_CONFIG_TEXT)
  return true
}

/** Where a module keeps Regal rules for the Rego it writes, in its own folder; and where the repository keeps its copy, by module. */
export const MODULE_REGAL_RULES = path.join('regal', 'rules')
export const REGAL_RULES = path.join('.regal', 'rules')

/** Beside each copy of a module's Regal rules: which module's it is, so a copy whose module ships none any more can go. */
export const COPIED_FROM = '.copied-from'

/**
 * Copy the Regal rules each module ships for the Rego it writes, as
 * procedure's for how it names an organization's documents, into the
 * repository's `.regal/rules/<module>/`: where Regal finds them, in an editor
 * and in `fg-policy lint` alike. A module's folder there is its own, kept as
 * the module ships it, and says whose it is in `.copied-from`; a folder that
 * says so of a module that ships none any more, or is gone, goes. Anything
 * else in `.regal/rules/` is the repository's. With `check`, change nothing.
 * Returns the files that differ, relative to the root.
 */
export const setupRegalRules = (policy: DistributionPolicy, { check = false } = {}): string[] => {
  const differ: string[] = []
  const shipping = new Set<string>()
  const put = (at: string, text: string) => {
    if (existsSync(at) && readFileSync(at, 'utf8') === text) return
    differ.push(path.relative(policy.root, at))
    if (!check) {
      mkdirSync(path.dirname(at), { recursive: true })
      writeFileSync(at, text)
    }
  }
  const remove = (at: string) => {
    differ.push(path.relative(policy.root, at))
    if (!check) rmSync(at)
  }
  for (const group of ['apps', 'packages']) {
    const entries = existsSync(path.join(policy.root, group)) ? readdirSync(path.join(policy.root, group)).sort() : []
    for (const name of entries) {
      const shipped = path.join(policy.root, group, name, MODULE_REGAL_RULES)
      if (!existsSync(shipped) || !statSync(shipped).isDirectory()) continue
      shipping.add(name)
      const copy = path.join(policy.root, REGAL_RULES, name)
      const wanted = new Map(
        readdirSync(shipped)
          .filter((file) => file.endsWith('.rego'))
          .sort()
          .map((file) => [file, readFileSync(path.join(shipped, file), 'utf8')])
      )
      const there = existsSync(copy) ? readdirSync(copy).filter((file) => file.endsWith('.rego')) : []
      for (const [file, text] of wanted) put(path.join(copy, file), text)
      put(path.join(copy, COPIED_FROM), `${group}/${name}\n`)
      for (const file of there.filter((file) => !wanted.has(file))) remove(path.join(copy, file))
    }
  }
  // A copy of rules no module ships any more.
  const rules = path.join(policy.root, REGAL_RULES)
  for (const name of existsSync(rules) ? readdirSync(rules).sort() : []) {
    const copy = path.join(rules, name)
    if (shipping.has(name) || !existsSync(path.join(copy, COPIED_FROM))) continue
    for (const file of readdirSync(copy).filter((file) => file.endsWith('.rego')).sort()) remove(path.join(copy, file))
    remove(path.join(copy, COPIED_FROM))
    if (!check && readdirSync(copy).length === 0) rmSync(copy, { recursive: true })
  }
  return differ
}

/** Which bundle a service runs, where not the whole one: it has that beside it, to show. */
export interface UsedBundle {
  /** The whole policy, minified. */
  minify?: boolean
  /** One namespace's decisions, by its name: a standard's domain, as `membership.fairgarden.org`, or a service's package, as `fairgarden.members`. */
  only?: string
}

/**
 * Put the distribution's policy beside the service in `project`, for it to
 * run: the bundle turbo already built, or one built now if there is none, or
 * it was built from anything other than the rules as they are. The whole
 * policy always, for whoever asks to see it; and beside it, the smaller
 * bundle the service runs, where it was told to run one. Outside a
 * distribution, nothing — and no copy left from before: the service's
 * built-in rules decide.
 */
export const usePolicy = (project: string, { minify = false, only }: UsedBundle = {}): { policy?: DistributionPolicy; status: number; bundle?: string } => {
  const used = path.join(project, USED)
  const usedMinified = path.join(project, USED_MINIFIED)
  const policy = findPolicy(project)
  if (!policy) {
    for (const file of [used, usedMinified]) rmSync(file, { force: true })
    return { status: 0 }
  }
  const smaller = beside(policy.built)
  const digest = inputsDigest(policy)
  const wanted = only !== undefined ? smaller.split : minify ? smaller.minify : policy.built
  if (!isBuiltFrom(policy.built, digest) || !isBuiltFrom(wanted, digest)) {
    // The policy's own build ran, and was not asked for this: each service that wants it would build it again.
    if (wanted !== policy.built && isBuiltFrom(policy.built, digest)) {
      process.stderr.write(
        `The policy was built without this, so it is built again here. Have the build script in ${POLICIES}/package.json run \`fg-dist policy build ${only !== undefined ? '--split' : '--minify'}\`, to build it once.\n`
      )
    }
    // Whatever else is there stays, up to date: another service may run it.
    const status = buildPolicy(policy, project, policy.built, {
      minify: (minify && only === undefined) || existsSync(smaller.minify),
      split: only !== undefined || existsSync(smaller.split),
    })
    if (status !== 0) return { policy, status }
  }
  let bundle = wanted
  if (only !== undefined) {
    const names = readdirSync(smaller.split).filter((file) => file.endsWith(MINIFIED_ARCHIVE)).map((file) => file.slice(0, -MINIFIED_ARCHIVE.length)).sort()
    if (!names.includes(only)) throw new Error(`The policy has no decisions in ${only}. It has some in ${names.join(', ') || 'no namespace'}.`)
    bundle = path.join(smaller.split, `${only}${MINIFIED_ARCHIVE}`)
  }
  mkdirSync(path.dirname(used), { recursive: true })
  // Whole or not at all, for a server reading it meanwhile.
  const put = (from: string, to: string) => {
    const partial = `${to}.${process.pid}.partial`
    copyFileSync(from, partial)
    renameSync(partial, to)
  }
  put(policy.built, used)
  if (bundle !== policy.built) put(bundle, usedMinified)
  // One from before would go on deciding, whatever the whole one says now.
  else rmSync(usedMinified, { force: true })
  return { policy, status: 0, bundle }
}

type TurboTask = { dependsOn?: string[]; inputs?: string[]; outputs?: string[]; [key: string]: unknown }

/** `list` with `entry` at the end, unless it has it already. */
const including = (list: string[] | undefined, entry: string): string[] =>
  list?.includes(entry) ? list : [...(list ?? []), entry]

/**
 * What turbo needs, so the policy is built once however many services run
 * it: the policy's own tasks, which read every module's rules as well as its
 * own, and each project whose build uses it waiting for it to be built.
 *
 * A project's task is the generic one plus the policy, unless `existing`
 * already has one for it: that is kept as it is — a monolith's waits for its
 * apps' libraries rather than their builds, say — and only gains the policy.
 */
export const turboTasks = (
  policy: DistributionPolicy,
  generic: TurboTask,
  genericDev: TurboTask = { persistent: true, cache: false },
  existing: Record<string, TurboTask> = {}
): Record<string, TurboTask> => {
  const name = readJson<PackageJson>(path.join(policy.dir, 'package.json')).name
  if (!name) throw new Error(`${path.join(POLICIES, 'package.json')} needs a name.`)
  const inputs = [
    '$TURBO_DEFAULT$',
    '$TURBO_ROOT$/apps/*/policies/**',
    '$TURBO_ROOT$/packages/*/policies/**',
    // The distribution's version names every revision.
    '$TURBO_ROOT$/package.json',
    // What it extends is installed, so its policy changes with the lockfile.
    ...(policy.parents.length > 0 ? ['$TURBO_ROOT$/pnpm-lock.yaml'] : []),
    // What it follows is in the repository, as a submodule.
    ...policy.parents.flatMap((dir) => {
      const relative = path.relative(policy.root, dir).split(path.sep).join('/')
      return relative.startsWith('..') || relative.split('/').includes('node_modules') ? [] : [`$TURBO_ROOT$/${relative}/**`]
    }),
  ]
  // Not hashed: which opa compiles it changes nothing, and the commit is only
  // where a revision was first built — the same rules are the same revision.
  // A signing key is hashed, so adding one does not bring back an unsigned build.
  // Which repository is built, and so whether anybody can read it there, as well as which commit.
  const passThroughEnv = ['OPA', 'VERCEL_GIT_COMMIT_SHA', 'VERCEL_GIT_PROVIDER', 'VERCEL_GIT_REPO_OWNER', 'VERCEL_GIT_REPO_SLUG', 'GITHUB_SHA']
  const tasks: Record<string, TurboTask> = {
    [`${name}#build`]: { dependsOn: ['^build'], inputs, outputs: ['dist/**'], env: ['FG_POLICY_PUBLIC', 'FG_POLICY_SIGNING_KEY'], passThroughEnv },
    [`${name}#test`]: { dependsOn: ['^build'], inputs, passThroughEnv: ['OPA'] },
    // Linted with the repository's Regal configuration, and the rules beside it, and its markdownlint configuration.
    [`${name}#lint`]: { dependsOn: ['^build'], inputs: [...inputs, '$TURBO_ROOT$/.regal/**', '$TURBO_ROOT$/.markdownlint*'], passThroughEnv: ['OPA', 'REGAL'] },
  }
  for (const group of ['apps', 'packages']) {
    const entries = existsSync(path.join(policy.root, group)) ? readdirSync(path.join(policy.root, group)).sort() : []
    for (const entry of entries) {
      const file = path.join(policy.root, group, entry, 'package.json')
      if (!existsSync(file)) continue
      const pkg = readJson<PackageJson>(file)
      if (!pkg.name) continue
      if (pkg.scripts?.build?.includes(USES)) {
        const base = existing[`${pkg.name}#build`] ?? generic
        tasks[`${pkg.name}#build`] = {
          ...base,
          dependsOn: including(base.dependsOn, `${name}#build`),
          // The copy it runs is part of what it built: a cached build brings it back.
          outputs: including(base.outputs, `${path.dirname(USED)}/**`),
        }
      }
      // A fresh checkout has built neither the policy nor the tools that build it.
      if (pkg.scripts?.dev?.includes(USES)) {
        const base = existing[`${pkg.name}#dev`] ?? genericDev
        tasks[`${pkg.name}#dev`] = { ...base, dependsOn: including(base.dependsOn, `${name}#build`) }
      }
    }
  }
  return tasks
}

/**
 * Write the policy's tasks into turbo.json, or with `check`, say which are
 * missing or out of date. Returns what differed.
 */
export const setupTurbo = (policy: DistributionPolicy, { check = false } = {}): string[] => {
  const file = path.join(policy.root, 'turbo.json')
  const turbo = readJson<{ tasks?: Record<string, TurboTask> }>(file)
  const tasks = turbo.tasks ?? {}
  const wanted = turboTasks(policy, tasks.build ?? { dependsOn: ['^build'] }, tasks.dev, tasks)
  const differ = Object.keys(wanted).filter((key) => JSON.stringify(tasks[key]) !== JSON.stringify(wanted[key]))
  if (!check && differ.length > 0) {
    turbo.tasks = { ...tasks, ...wanted }
    writeFileSync(file, `${JSON.stringify(turbo, null, 2)}\n`)
  }
  return differ
}
