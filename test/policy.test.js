import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { findPolicy, inputsDigest, MARKDOWNLINT_CONFIG_TEXT, REGAL_CONFIG_TEXT, setupMarkdownlint, setupRegal, setupRegalRules, setupTurbo, turboTasks, usePolicy } from '../dist/policy.js'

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
      mkdirSync(path.dirname(out), { recursive: true })
      writeFileSync(out, JSON.stringify({ cwd: process.cwd(), args }))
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
  usePolicy(project)
  rmSync(path.join(root, 'policies/.manifest'))
  assert.deepEqual(usePolicy(project), { status: 0 })
  assert.equal(existsSync(path.join(project, '.policy/policies.tar.gz')), false)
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
  assert.deepEqual(build.env, ['FG_POLICY_SIGNING_KEY'])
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
