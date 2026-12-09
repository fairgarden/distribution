import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { extractModule, workspaceFile } from '../dist/extract.js'
import { submodules } from '../dist/submodules.js'

// extractModule commits, and it must sign when the user has configured signing
// — that is correct for a real extract and wrong for a test run, which would
// wake the GPG agent. These reach the git processes it spawns, unlike a `-c`
// flag on this file's own helper.
process.env.GIT_CONFIG_COUNT = '3'
process.env.GIT_CONFIG_KEY_0 = 'commit.gpgsign'
process.env.GIT_CONFIG_VALUE_0 = 'false'
process.env.GIT_CONFIG_KEY_1 = 'tag.gpgsign'
process.env.GIT_CONFIG_VALUE_1 = 'false'
process.env.GIT_CONFIG_KEY_2 = 'protocol.file.allow'
process.env.GIT_CONFIG_VALUE_2 = 'always'
process.env.GIT_AUTHOR_NAME = 'test'
process.env.GIT_AUTHOR_EMAIL = 'test@example.invalid'
process.env.GIT_COMMITTER_NAME = 'test'
process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid'

const git = (cwd, args) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim()

/** A distribution with a directory that grew inside it. */
const grown = ({ version = '0.3.0', name = '@acme/charts', at = 'packages/charts' } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'grow-'))
  git(root, ['init', '-q', '-b', 'main'])
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@acme/core' }))

  mkdirSync(path.join(root, at, 'src'), { recursive: true })
  writeFileSync(path.join(root, at, 'package.json'), JSON.stringify({ name, version }))
  writeFileSync(path.join(root, at, 'src', 'index.js'), 'export const x = 1\n')

  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'developed in place'])
  return root
}

const URL = 'https://example.com/acme/charts.git'

test('turns a directory into its own repository and a submodule', async () => {
  const root = grown()
  const result = await extractModule(root, 'packages/charts', { url: URL })

  assert.equal(result.relativePath, 'packages/charts')
  assert.equal(result.packageName, '@acme/charts')
  assert.equal(result.initialised, true)

  const [module] = submodules(root)
  assert.equal(module.relativePath, 'packages/charts')
  assert.equal(module.url, URL)
})

test('keeps the files exactly where they were, cloning nothing', async () => {
  const root = grown()
  await extractModule(root, 'packages/charts', { url: URL })
  assert.equal(
    readFileSync(path.join(root, 'packages/charts/src/index.js'), 'utf8'),
    'export const x = 1\n'
  )
  assert.ok(existsSync(path.join(root, 'packages/charts/.git')))
})

test('tags the version its manifest declares, so sync can track it', async () => {
  const root = grown({ version: '1.2.3' })
  const result = await extractModule(root, 'packages/charts', { url: URL })
  assert.equal(result.tagged, 'v1.2.3')
  assert.match(git(path.join(root, 'packages/charts'), ['tag', '--list']), /v1\.2\.3/)
})

test('skips tagging a version that is not semver', async () => {
  const root = grown({ version: 'nightly' })
  const result = await extractModule(root, 'packages/charts', { url: URL })
  assert.equal(result.tagged, undefined)
})

test('rewrites an ssh url, since a submodule is cloned without a key', async () => {
  const root = grown()
  const result = await extractModule(root, 'packages/charts', {
    url: 'git@github.com:acme/charts.git',
  })
  assert.equal(result.url, 'https://github.com/acme/charts.git')
  assert.equal(result.rewritten, true)
})

test('records an ssh url as given when asked', async () => {
  const root = grown()
  const result = await extractModule(root, 'packages/charts', {
    url: 'git@github.com:acme/charts.git',
    ssh: true,
  })
  assert.equal(result.url, 'git@github.com:acme/charts.git')
  assert.equal(result.rewritten, false)
})

test('refuses a directory that is already a submodule', async () => {
  const root = grown()
  await extractModule(root, 'packages/charts', { url: URL })
  await assert.rejects(
    extractModule(root, 'packages/charts', { url: URL }),
    /already a submodule/
  )
})

test('refuses something that is not a directory here', async () => {
  const root = grown()
  await assert.rejects(
    extractModule(root, 'packages/nothing', { url: URL }),
    /is not a directory/
  )
  await assert.rejects(extractModule(root, '../elsewhere', { url: URL }), /outside/)
})

test('keeps an existing repository and its history', async () => {
  const root = grown()
  const full = path.join(root, 'packages/charts')
  git(full, ['init', '-q', '-b', 'main'])
  git(full, ['add', '-A'])
  git(full, ['commit', '-qm', 'its own first commit'])

  const result = await extractModule(root, 'packages/charts', { url: URL })
  assert.equal(result.initialised, false)
  assert.match(git(full, ['log', '--oneline']), /its own first commit/)
})

test('refuses to mount a module that has no package name', async () => {
  // a bare string in the config is read back as a package name, so a path
  // would not resolve
  const { addModule } = await import('../dist/add-module.js')
  const base = mkdtempSync(path.join(tmpdir(), 'nameless-'))

  const remote = path.join(base, 'remote')
  mkdirSync(path.join(remote, 'app'), { recursive: true })
  writeFileSync(path.join(remote, 'app', 'page.tsx'), '')
  git(remote, ['init', '-q', '-b', 'main'])
  git(remote, ['add', '-A'])
  git(remote, ['commit', '-qm', 'init'])

  const root = path.join(base, 'mono')
  mkdirSync(path.join(root, 'apps', 'monolith'), { recursive: true })
  git(root, ['init', '-q', '-b', 'main'])
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root' }))
  writeFileSync(
    path.join(root, 'apps/monolith/package.json'),
    JSON.stringify({ name: 'mono' })
  )
  writeFileSync(
    path.join(root, 'apps/monolith/next.config.ts'),
    `import { withMonolith } from '@fairgarden/monolith'\nexport default withMonolith({}, {})\n`
  )
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'init'])

  const result = await addModule(root, remote, {})
  assert.equal(result.mounted, false)
  assert.match(result.mountError, /no package name/)
})

test("the monolith's build waits for a mounted app's libraries, not the app's build", async () => {
  const { addModule } = await import('../dist/add-module.js')
  const base = mkdtempSync(path.join(tmpdir(), 'build-libs-'))

  const remote = (name, files) => {
    const dir = path.join(base, name)
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      writeFileSync(path.join(dir, file), content)
    }
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'init'])
    return dir
  }
  const widget = remote('widget', {
    'package.json': JSON.stringify({ name: '@acme/widget', version: '1.0.0' }),
    'app/page.tsx': '',
  })
  const charts = remote('charts', {
    'package.json': JSON.stringify({ name: '@acme/charts', version: '1.0.0' }),
    'src/index.ts': '',
  })

  const root = path.join(base, 'mono')
  mkdirSync(path.join(root, 'apps', 'monolith'), { recursive: true })
  git(root, ['init', '-q', '-b', 'main'])
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root' }))
  writeFileSync(
    path.join(root, 'turbo.json'),
    JSON.stringify({ tasks: { build: {}, 'build:libs': { dependsOn: ['^build:libs', 'build'] } } })
  )
  writeFileSync(path.join(root, 'apps/monolith/package.json'), JSON.stringify({ name: 'mono' }))
  writeFileSync(
    path.join(root, 'apps/monolith/next.config.ts'),
    `import { withMonolith } from '@fairgarden/monolith'\nexport default withMonolith({}, {})\n`
  )
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'init'])

  const app = await addModule(root, widget, {})
  assert.equal(app.turbo, true)
  // A package is a library: its build is what the monolith waits for.
  const library = await addModule(root, charts, {})
  assert.equal(library.turbo, false)

  const { tasks } = JSON.parse(readFileSync(path.join(root, 'turbo.json'), 'utf8'))
  assert.deepEqual(tasks['@acme/widget#build:libs'], { dependsOn: ['^build:libs'] })
  assert.equal(tasks['@acme/charts#build:libs'], undefined)
})

test('an extracted module carries a workspace for the packages inside it', async () => {
  const root = grown({ at: 'packages/charts' })
  mkdirSync(path.join(root, 'packages/charts/docs'), { recursive: true })
  writeFileSync(
    path.join(root, 'packages/charts/docs/package.json'),
    '{"name":"@acme/charts-docs","version":"0.0.0","private":true}\n'
  )

  await extractModule(root, 'packages/charts', { url: 'https://example.invalid/charts.git' })

  const file = path.join(root, 'packages/charts/pnpm-workspace.yaml')
  assert.equal(existsSync(file), true)
  const body = readFileSync(file, 'utf8')
  assert.match(body, /^ {2}- docs$/m)
  // pnpm 10 links nothing across a workspace unless told to.
  assert.match(body, /^linkWorkspacePackages: true$/m)
  // Inside a distribution, pnpm 12 would install this second workspace
  // before running any of its scripts.
  assert.match(body, /^verifyDepsBeforeRun: false$/m)
})

test('a module with nothing nested in it gets no workspace file', async () => {
  const root = grown({ at: 'packages/charts' })
  await extractModule(root, 'packages/charts', { url: 'https://example.invalid/charts.git' })

  assert.equal(existsSync(path.join(root, 'packages/charts/pnpm-workspace.yaml')), false)
})

test('node_modules and dot directories are not workspace members', () => {
  // The listing that feeds this skips them; this pins the shape it produces.
  assert.equal(workspaceFile([]).includes('node_modules'), false)
  assert.match(workspaceFile(['docs', 'examples']), /- docs\n  - examples/)
})
