import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildPolicy, findPolicy, inputsDigest, MARKDOWNLINT_CONFIG_TEXT, REGAL_CONFIG_TEXT, setupMarkdownlint, setupRegal, setupRegalRules, setupTurbo, turboTasks, usePolicy } from '../dist/policy.js'

const write = (root, files) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    writeFileSync(path.join(root, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

/**
 * A distribution with an organization's policy, two modules with their own,
 * one without, a parent it extends, and a stand-in fg-policy that records
 * what it was asked.
 */
const distribution = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dist-policy-'))
  write(root, {
    'package.json': { name: '@acme/core', version: '26.10.01', distribution: { extends: '@fair/core' } },
    'turbo.json': { tasks: { build: { dependsOn: ['^build'], outputs: ['.next/**'] } } },
    'policies/.manifest': { metadata: { organization: 'Acme' } },
    'policies/package.json': { name: '@acme/core-policies', private: true },
    'policies/acme/id.rego': 'package fairgarden.id',
    'apps/id/package.json': {
      name: '@acme/id',
      scripts: { build: 'fg-dist policy use && next build', dev: 'fg-dist policy use && next dev' },
    },
    'apps/id/policies/id.rego': 'package fairgarden.id',
    'apps/members/package.json': { name: '@acme/members', scripts: { build: 'next build' } },
    'apps/members/policies/members.rego': 'package fairgarden.members',
    'apps/web/package.json': { name: '@acme/web', scripts: { build: 'next build' } },
    'node_modules/@fair/core/package.json': { name: '@fair/core', version: '2026.09.01' },
    'node_modules/@fair/core/policies/.manifest': { metadata: { organization: 'Fair' } },
    'node_modules/@fairgarden/policy/package.json': { name: '@fairgarden/policy', type: 'module', bin: { 'fg-policy': 'cli.js' } },
    'node_modules/@fairgarden/policy/cli.js': `
      import { mkdirSync, writeFileSync } from 'node:fs'
      import path from 'node:path'
      const args = process.argv.slice(2)
      const out = args[args.indexOf('--out') + 1]
      const beside = out.slice(0, -'.tar.gz'.length)
      const write = (file, bundle) => {
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, JSON.stringify({ bundle, cwd: process.cwd(), args }))
      }
      write(out, 'whole')
      if (args.includes('--minify')) write(beside + '.min.tar.br', 'minified')
      if (args.includes('--split')) for (const name of ['fairgarden.id', 'membership.fairgarden.org']) write(beside + '.split/' + name + '.tar.br', name)
    `,
  })
  return root
}

test('a policy is found from anywhere in its distribution, and nowhere else', () => {
  const root = distribution()
  for (const from of [root, path.join(root, 'apps/id'), path.join(root, 'policies')]) {
    assert.equal(findPolicy(from)?.root, root)
  }
  assert.equal(findPolicy(mkdtempSync(path.join(tmpdir(), 'not-a-distribution-'))), undefined)
})

test("it is built on every module's own rules, and on what it extends", () => {
  const root = distribution()
  const policy = findPolicy(path.join(root, 'apps/id'))
  assert.deepEqual(policy.bases, [path.join(root, 'apps/id/policies'), path.join(root, 'apps/members/policies')])
  assert.deepEqual(policy.parents, [path.join(root, 'node_modules/@fair/core/policies')])
  assert.equal(policy.version, '26.10.01')
})

test('it is built on each organization it follows, and what those follow, the furthest first, each once', () => {
  const root = distribution()
  write(root, {
    'package.json': { name: '@acme/core', version: '26.10.01', distribution: { follows: ['parents/trust', 'parents/state'] } },
    // A land trust the garden follows, which follows the state's law in turn.
    'parents/trust/package.json': { name: '@trust/org', distribution: { follows: ['parents/state'] } },
    'parents/trust/policies/.manifest': { roots: ['handbook/trust'] },
    'parents/trust/parents/state/policies/.manifest': { roots: ['handbook/state'] },
  })
  // The garden follows the same state directly too: it is still built on once.
  symlinkSync(path.join(root, 'parents/trust/parents/state'), path.join(root, 'parents/state'))
  const policy = findPolicy(root)
  assert.deepEqual(policy.parents, [path.join(root, 'parents/trust/parents/state/policies'), path.join(root, 'parents/trust/policies')])
  // What it follows is part of what the policy is built from.
  const tasks = turboTasks(policy, { dependsOn: ['^build'] })
  assert.ok(tasks['@acme/core-policies#build'].inputs.includes('$TURBO_ROOT$/parents/trust/policies/**'))

  // A submodule not checked out says so.
  write(root, { 'package.json': { name: '@acme/core', version: '26.10.01', distribution: { follows: ['parents/missing'] } } })
  assert.throws(() => findPolicy(root), /follows parents\/missing, which has no policies\/\.manifest: is its submodule checked out\?/)
})

test('what it follows leading back to it never makes it its own parent', () => {
  const root = distribution()
  write(root, {
    'package.json': { name: '@acme/core', version: '26.10.01', distribution: { follows: ['parents/trust'] } },
    'parents/trust/package.json': { name: '@trust/org', distribution: { follows: ['parents/garden'] } },
    'parents/trust/policies/.manifest': { roots: ['handbook/trust'] },
  })
  // The trust follows the garden back, as a submodule of its own.
  mkdirSync(path.join(root, 'parents/trust/parents'), { recursive: true })
  symlinkSync(root, path.join(root, 'parents/trust/parents/garden'))
  assert.deepEqual(findPolicy(root).parents, [path.join(root, 'parents/trust/policies')])
})

test('a service takes a copy to run, built when there is none or it is out of date', () => {
  const root = distribution()
  const project = path.join(root, 'apps/id')
  const used = () => readFileSync(path.join(project, '.policy/policies.tar.gz'), 'utf8')
  const { status } = usePolicy(project)
  assert.equal(status, 0)
  const built = JSON.parse(used())
  assert.equal(built.cwd, root)
  assert.deepEqual(built.args, [
    'build',
    '--dir', 'policies',
    '--base', 'apps/id/policies',
    '--base', 'apps/members/policies',
    '--parent', 'node_modules/@fair/core/policies',
    '--release', '26.10.01',
    '--out', path.join(root, 'policies/dist/policies.tar.gz'),
  ])

  // Built from the rules as they are — by turbo, say: copied as it is.
  const bundle = path.join(root, 'policies/dist/policies.tar.gz')
  writeFileSync(bundle, 'built by turbo')
  usePolicy(project)
  assert.equal(used(), 'built by turbo')

  // A rule changed since: built again.
  writeFileSync(path.join(root, 'apps/members/policies/members.rego'), 'package fairgarden.members\n# changed')
  usePolicy(project)
  assert.notEqual(used(), 'built by turbo')

  // And a rule deleted, which leaves nothing newer behind to notice.
  writeFileSync(bundle, 'built by turbo')
  usePolicy(project)
  assert.equal(used(), 'built by turbo')
  rmSync(path.join(root, 'policies/acme/id.rego'))
  usePolicy(project)
  assert.notEqual(used(), 'built by turbo')
})

/** What a service runs, and what is built: which bundle each is, and what was asked of the build that wrote it. */
const bundleAt = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined)
const shows = (root, app = 'id') => bundleAt(path.join(root, 'apps', app, '.policy/policies.tar.gz'))
// As the service finds it: a smaller one beside the whole one, or else that.
const runs = (root, app = 'id') => bundleAt(path.join(root, 'apps', app, '.policy/policies.min.tar.br')) ?? shows(root, app)
const at = (root, name) => path.join(root, 'policies/dist', name)
const change = (root, text) => writeFileSync(path.join(root, 'policies/acme/id.rego'), `package fairgarden.id\n# ${text}`)

test('a service can run it minified, or one namespace of it, with the whole beside it to show', () => {
  const root = distribution()
  const policy = findPolicy(root)
  assert.equal(buildPolicy(policy, root, policy.built, { minify: true, split: true }), 0)
  assert.deepEqual(bundleAt(policy.built).args.slice(-2), ['--minify', '--split'])
  // As turbo's build left them: taken as they are, none built again.
  for (const name of ['policies.tar.gz', 'policies.min.tar.br', 'policies.split/fairgarden.id.tar.br']) {
    writeFileSync(at(root, name), JSON.stringify({ ...bundleAt(at(root, name)), by: 'turbo' }))
  }
  const project = path.join(root, 'apps/id')
  for (const [use, bundle, file] of [
    [{}, 'whole', 'policies.tar.gz'],
    [{ minify: true }, 'minified', 'policies.min.tar.br'],
    [{ only: 'fairgarden.id' }, 'fairgarden.id', 'policies.split/fairgarden.id.tar.br'],
    // One namespace's is minified already.
    [{ only: 'fairgarden.id', minify: true }, 'fairgarden.id', 'policies.split/fairgarden.id.tar.br'],
    // Told to run the whole one again, it has no smaller one left to run.
    [{}, 'whole', 'policies.tar.gz'],
  ]) {
    assert.equal(usePolicy(project, use).bundle, at(root, file))
    assert.partialDeepStrictEqual(runs(root), { bundle, by: 'turbo' })
    assert.partialDeepStrictEqual(shows(root), { bundle: 'whole', by: 'turbo' })
  }
})

test('a smaller bundle is never one of rules since changed', () => {
  const root = distribution()
  const policy = findPolicy(root)
  buildPolicy(policy, root, policy.built, { minify: true, split: true })
  const before = findPolicy(root)

  // Changed, and built again without them, as by a build script that does not ask: what is left of them goes.
  change(root, 'changed')
  assert.equal(buildPolicy(before, root), 0)
  assert.equal(existsSync(at(root, 'policies.min.tar.br')), false)
  assert.equal(existsSync(at(root, 'policies.split')), false)

  // Built where they are wanted, and each of the others kept up to date, for whichever service runs it.
  assert.equal(usePolicy(path.join(root, 'apps/id'), { only: 'fairgarden.id' }).status, 0)
  assert.equal(runs(root).bundle, 'fairgarden.id')
  assert.equal(usePolicy(path.join(root, 'apps/members'), { minify: true }).status, 0)
  assert.equal(runs(root, 'members').bundle, 'minified')
  assert.deepEqual(runs(root, 'members').args.slice(-2), ['--minify', '--split'])
  change(root, 'changed again')
  usePolicy(path.join(root, 'apps/id'))
  assert.deepEqual(runs(root).args.slice(-2), ['--minify', '--split'])
  for (const name of ['policies.min.tar.br', 'policies.split/fairgarden.id.tar.br']) assert.deepEqual(bundleAt(at(root, name)).args, runs(root).args)

  // One whose digest is of other rules is out of date, though the whole one is not.
  writeFileSync(at(root, 'policies.min.tar.br.inputs'), 'other\n')
  writeFileSync(at(root, 'policies.min.tar.br'), JSON.stringify({ bundle: 'old' }))
  usePolicy(path.join(root, 'apps/id'), { minify: true })
  assert.equal(runs(root).bundle, 'minified')

  // Nor is what is shown other than what is run, where only the whole one is out of date.
  writeFileSync(`${policy.built}.inputs`, 'other\n')
  writeFileSync(policy.built, JSON.stringify({ bundle: 'old' }))
  usePolicy(path.join(root, 'apps/id'), { minify: true })
  assert.equal(shows(root).bundle, 'whole')
})

test('what it did not write beside a bundle stays', () => {
  const root = distribution()
  const policy = findPolicy(root)
  write(root, { 'out/policies.min.tar.br': 'mine', 'out/policies.split/notes.txt': 'mine' })
  assert.equal(buildPolicy(policy, root, path.join(root, 'out/policies.tar.gz')), 0)
  assert.equal(readFileSync(path.join(root, 'out/policies.min.tar.br'), 'utf8'), 'mine')
  assert.equal(existsSync(path.join(root, 'out/policies.split/notes.txt')), true)
})

test('a namespace the policy has no decisions in is refused, with those it has', () => {
  const root = distribution()
  for (const only of ['fairgarden.members', '../policies.min', '']) {
    assert.throws(() => usePolicy(path.join(root, 'apps/id'), { only }), /has no decisions in .*\. It has some in fairgarden\.id, membership\.fairgarden\.org\.$/)
  }
  assert.equal(runs(root), undefined)
})

test('a fg-policy that cannot write smaller bundles says which can', () => {
  const root = distribution()
  const installed = (version) => write(root, { 'node_modules/@fairgarden/policy/package.json': { name: '@fairgarden/policy', version, type: 'module', bin: { 'fg-policy': 'cli.js' } } })
  installed('0.1.0-alpha.4')
  assert.throws(() => usePolicy(path.join(root, 'apps/id'), { minify: true }), /@fairgarden\/policy 0\.1\.0-alpha\.4 cannot write smaller bundles: update it to 0\.1\.0-alpha\.5/)
  assert.equal(usePolicy(path.join(root, 'apps/id')).status, 0)
  installed('0.1.0-alpha.5')
  assert.equal(usePolicy(path.join(root, 'apps/id'), { minify: true }).status, 0)
})

test('the command takes each option where it means something', () => {
  const root = distribution()
  const run = (cwd, ...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'), 'policy', ...args], { cwd: path.join(root, cwd), encoding: 'utf8' })
    return { status, stdout, stderr }
  }
  assert.equal(run('policies', 'build', '--split').status, 0)
  assert.deepEqual(bundleAt(at(root, 'policies.tar.gz')).args.slice(-1), ['--split'])
  assert.deepEqual(run('apps/id', 'use', '--only', 'fairgarden.id'), { status: 0, stdout: 'Using ../../policies/dist/policies.split/fairgarden.id.tar.br.\n', stderr: '' })
  // Not built with the rest: built here, and said, as every service that wants it would.
  const minified = run('apps/id', 'use', '--minify')
  assert.equal(minified.stdout, 'Using ../../policies/dist/policies.min.tar.br.\n')
  assert.match(minified.stderr, /built without this.*policies\/package\.json run `fg-dist policy build --minify`/)
  for (const [args, said] of [
    [['use', '--split'], /say which namespace it asks, with --only/],
    [['build', '--only', 'fairgarden.id'], /--only is for policy use/],
    [['use', '--only'], /--only needs a value/],
    [['use', '--only', 'nowhere'], /no decisions in nowhere/],
  ]) {
    const refused = run('apps/id', ...args)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, said)
  }
})

test("what it is built from is the layers' own files: never installed packages, and each folder once", () => {
  const root = distribution()
  const policy = findPolicy(root)
  const before = inputsDigest(policy)

  // The policy's installed packages hold rules of their own, and link to a docs
  // site whose design system links back to it: a loop a walk would never leave.
  write(root, {
    'policies/node_modules/@acme/stray/stray.rego': 'package stray',
    'packages/design/docs/page.mdx': '',
  })
  symlinkSync(path.join(root, 'packages/design'), path.join(root, 'packages/design/docs/design'))
  symlinkSync(path.join(root, 'packages/design/docs'), path.join(root, 'policies/node_modules/@acme/docs'))
  // A layer's folder linked back into itself.
  symlinkSync(path.join(root, 'policies/acme'), path.join(root, 'policies/acme/again'))
  assert.equal(inputsDigest(policy), before)

  // A folder of rules linked in from elsewhere is still part of it.
  write(root, { 'shared/shared.rego': 'package fairgarden.shared' })
  symlinkSync(path.join(root, 'shared'), path.join(root, 'policies/shared'))
  assert.notEqual(inputsDigest(policy), before)
})

test('a service that leaves a distribution runs no copy from before', () => {
  const root = distribution()
  const project = path.join(root, 'apps/id')
  usePolicy(project, { minify: true })
  rmSync(path.join(root, 'policies/.manifest'))
  assert.deepEqual(usePolicy(project), { status: 0 })
  assert.equal(runs(root), undefined)
})

test('outside a distribution, a service is left to its built-in rules', () => {
  const project = mkdtempSync(path.join(tmpdir(), 'alone-'))
  assert.deepEqual(usePolicy(project), { status: 0 })
  assert.equal(existsSync(path.join(project, '.policy')), false)
})

test('turbo builds it once, before each service whose build uses it', () => {
  const root = distribution()
  const policy = findPolicy(root)
  const tasks = turboTasks(policy, { dependsOn: ['^build'], outputs: ['.next/**'] })
  assert.deepEqual(Object.keys(tasks), [
    '@acme/core-policies#build',
    '@acme/core-policies#test',
    '@acme/core-policies#lint',
    '@acme/id#build',
    '@acme/id#dev',
  ])
  assert.deepEqual(tasks['@acme/id#build'], {
    dependsOn: ['^build', '@acme/core-policies#build'],
    outputs: ['.next/**', '.policy/**'],
  })
  const build = tasks['@acme/core-policies#build']
  assert.ok(build.inputs.includes('$TURBO_ROOT$/apps/*/policies/**'))
  // The version names each revision, and the parent comes from the lockfile.
  assert.ok(build.inputs.includes('$TURBO_ROOT$/package.json'))
  assert.ok(build.inputs.includes('$TURBO_ROOT$/pnpm-lock.yaml'))
  assert.deepEqual(build.env, ['FG_POLICY_PUBLIC', 'FG_POLICY_SIGNING_KEY'])
  // Linted as the repository's Regal configuration says, so a change to it is a change to what lint finds.
  assert.deepEqual(tasks['@acme/core-policies#lint'].inputs, [...build.inputs, '$TURBO_ROOT$/.regal/**', '$TURBO_ROOT$/.markdownlint*'])
  // A fresh checkout builds the policy before serving anything that runs it.
  assert.deepEqual(tasks['@acme/id#dev'], { persistent: true, cache: false, dependsOn: ['@acme/core-policies#build'] })

  assert.deepEqual(setupTurbo(policy, { check: true }), Object.keys(tasks))
  setupTurbo(policy)
  assert.deepEqual(setupTurbo(policy, { check: true }), [])
  const turbo = JSON.parse(readFileSync(path.join(root, 'turbo.json'), 'utf8'))
  assert.deepEqual(turbo.tasks.build, { dependsOn: ['^build'], outputs: ['.next/**'] })
})

test('a service whose tasks are already tuned keeps them, and only gains the policy', () => {
  const root = distribution()
  // A monolith, which waits for its apps' libraries rather than their builds.
  const tuned = { dependsOn: ['^build:libs'], outputs: ['.next/**'] }
  const tunedDev = { dependsOn: ['^build:libs'], persistent: true, cache: false }
  write(root, {
    'turbo.json': {
      tasks: {
        build: { dependsOn: ['^build'], outputs: ['.next/**'] },
        '@acme/id#build': tuned,
        '@acme/id#dev': tunedDev,
      },
    },
  })
  const policy = findPolicy(root)

  assert.deepEqual(setupTurbo(policy, { check: true }), [
    '@acme/core-policies#build',
    '@acme/core-policies#test',
    '@acme/core-policies#lint',
    '@acme/id#build',
    '@acme/id#dev',
  ])
  setupTurbo(policy)
  assert.deepEqual(setupTurbo(policy, { check: true }), [])
  const { tasks } = JSON.parse(readFileSync(path.join(root, 'turbo.json'), 'utf8'))
  assert.deepEqual(tasks['@acme/id#build'], {
    dependsOn: ['^build:libs', '@acme/core-policies#build'],
    outputs: ['.next/**', '.policy/**'],
  })
  assert.deepEqual(tasks['@acme/id#dev'], {
    dependsOn: ['^build:libs', '@acme/core-policies#build'],
    persistent: true,
    cache: false,
  })
})

test('Regal is given a configuration where the repository has none, and one it has is kept', () => {
  const root = distribution()
  const policy = findPolicy(root)
  assert.equal(setupRegal(policy, { check: true }), true)
  assert.equal(existsSync(path.join(root, '.regal/config.yaml')), false)
  assert.equal(setupRegal(policy), true)
  assert.equal(readFileSync(path.join(root, '.regal/config.yaml'), 'utf8'), REGAL_CONFIG_TEXT)
  assert.equal(setupRegal(policy, { check: true }), false)

  writeFileSync(path.join(root, '.regal/config.yaml'), 'rules: {}\n')
  assert.equal(setupRegal(policy), false)
  assert.equal(readFileSync(path.join(root, '.regal/config.yaml'), 'utf8'), 'rules: {}\n')
})

test('markdownlint is given a configuration where the repository has none, and one it has, under any name it reads, is kept', () => {
  const root = distribution()
  const policy = findPolicy(root)
  assert.equal(setupMarkdownlint(policy, { check: true }), true)
  assert.equal(existsSync(path.join(root, '.markdownlint.jsonc')), false)
  assert.equal(setupMarkdownlint(policy), true)
  assert.equal(readFileSync(path.join(root, '.markdownlint.jsonc'), 'utf8'), MARKDOWNLINT_CONFIG_TEXT)
  assert.equal(setupMarkdownlint(policy, { check: true }), false)

  rmSync(path.join(root, '.markdownlint.jsonc'))
  writeFileSync(path.join(root, '.markdownlint-cli2.jsonc'), '{}\n')
  assert.equal(setupMarkdownlint(policy), false)
  assert.equal(existsSync(path.join(root, '.markdownlint.jsonc')), false)
})

test('the Regal rules each module ships are copied where Regal finds them, and kept as the module ships them', () => {
  const root = distribution()
  write(root, {
    'apps/procedure/package.json': { name: '@acme/procedure' },
    'apps/procedure/regal/rules/handbook.rego': 'package custom.regal.rules.naming["handbook"]\n',
    '.regal/rules/ours.rego': 'package custom.regal.rules.style["ours"]\n',
  })
  const policy = findPolicy(root)
  assert.deepEqual(setupRegalRules(policy, { check: true }), ['.regal/rules/procedure/handbook.rego', '.regal/rules/procedure/.copied-from'])
  assert.equal(existsSync(path.join(root, '.regal/rules/procedure/handbook.rego')), false)
  setupRegalRules(policy)
  assert.equal(readFileSync(path.join(root, '.regal/rules/procedure/handbook.rego'), 'utf8'), 'package custom.regal.rules.naming["handbook"]\n')
  assert.deepEqual(setupRegalRules(policy, { check: true }), [])

  // A rule the module no longer ships goes; the repository's own stay.
  writeFileSync(path.join(root, '.regal/rules/procedure/old.rego'), 'package custom.regal.rules.naming["old"]\n')
  assert.deepEqual(setupRegalRules(policy), ['.regal/rules/procedure/old.rego'])
  assert.equal(existsSync(path.join(root, '.regal/rules/procedure/old.rego')), false)
  assert.equal(existsSync(path.join(root, '.regal/rules/ours.rego')), true)

  // And all of a module's go once it ships none, or is gone; a folder of the repository's own stays.
  write(root, { '.regal/rules/style/mine.rego': 'package custom.regal.rules.style["mine"]\n' })
  rmSync(path.join(root, 'apps/procedure/regal'), { recursive: true })
  assert.deepEqual(setupRegalRules(policy), ['.regal/rules/procedure/handbook.rego', '.regal/rules/procedure/.copied-from'])
  assert.equal(existsSync(path.join(root, '.regal/rules/procedure')), false)
  assert.equal(existsSync(path.join(root, '.regal/rules/style/mine.rego')), true)
  assert.deepEqual(setupRegalRules(policy, { check: true }), [])
})
