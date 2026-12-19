import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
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
/** Where a service runs it from, inside the service; `@fairgarden/policy` looks there. */
export const USED = path.join('.policy', 'policies.tar.gz')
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

/** The `fg-policy` the distribution installed, from `from` or its root. */
const fgPolicy = (policy: DistributionPolicy, from: string): string => {
  for (const base of [from, policy.dir, policy.root]) {
    const dir = packageDir(base, '@fairgarden/policy')
    if (!dir) continue
    const { bin } = readJson<{ bin: Record<string, string> }>(path.join(dir, 'package.json'))
    return path.join(dir, bin['fg-policy'])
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
  const result = spawnSync(process.execPath, [fgPolicy(policy, from), ...args], { cwd: policy.root, stdio: 'inherit' })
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

/** Beside the bundle: the digest of what it was built from. */
const inputsFile = (built: string) => `${built}.inputs`

/** Build the bundle, named after the distribution's version. */
export const buildPolicy = (policy: DistributionPolicy, from = policy.root, out = policy.built): number => {
  const digest = inputsDigest(policy)
  const status = run(policy, from, [
    'build',
    ...layerArgs(policy),
    ...(policy.version ? ['--release', policy.version] : []),
    '--out',
    out,
  ])
  if (status === 0) writeFileSync(inputsFile(out), `${digest}\n`)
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

/**
 * Put the distribution's policy beside the service in `project`, for it to
 * run: the bundle turbo already built, or one built now if there is none, or
 * it was built from anything other than the rules as they are. Outside a
 * distribution, nothing — and no copy left from before: the service's
 * built-in rules decide.
 */
export const usePolicy = (project: string): { policy?: DistributionPolicy; status: number } => {
  const used = path.join(project, USED)
  const policy = findPolicy(project)
  if (!policy) {
    rmSync(used, { force: true })
    return { status: 0 }
  }
  const built = existsSync(inputsFile(policy.built)) ? readFileSync(inputsFile(policy.built), 'utf8').trim() : undefined
  if (!existsSync(policy.built) || built !== inputsDigest(policy)) {
    const status = buildPolicy(policy, project)
    if (status !== 0) return { policy, status }
  }
  mkdirSync(path.dirname(used), { recursive: true })
  // Whole or not at all, for a server reading it meanwhile.
  const partial = `${used}.${process.pid}.partial`
  copyFileSync(policy.built, partial)
  renameSync(partial, used)
  return { policy, status: 0 }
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
  const passThroughEnv = ['OPA', 'VERCEL_GIT_COMMIT_SHA', 'GITHUB_SHA']
  const tasks: Record<string, TurboTask> = {
    [`${name}#build`]: { dependsOn: ['^build'], inputs, outputs: ['dist/**'], env: ['FG_POLICY_SIGNING_KEY'], passThroughEnv },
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
