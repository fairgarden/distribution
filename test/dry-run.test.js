import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { firstRelease, npmVersion } from '../dist/calver.js'

/*
 * --dry-run, on every command that changes something: either it is kept to, or
 * the command refuses it. One that passed it over did for real what was only to
 * be rehearsed. What `upgrade --merge` does with it is in upgrade.test.js.
 */

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

const GIT = {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'protocol.file.allow',
  GIT_CONFIG_VALUE_1: 'always',
  // It would write to the repository, and tidy up after itself, while that is being compared.
  GIT_CONFIG_KEY_2: 'maintenance.auto',
  GIT_CONFIG_VALUE_2: 'false',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GIT } }).trim()

const write = (dir, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

/** Every file under `dir`, with what is in it: git's own too, but for its index, which looking alone may write again. */
const everything = (dir) => {
  const found = {}
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath, entry.name)
    if (entry.isFile() && entry.name !== 'index') found[path.relative(dir, file)] = readFileSync(file, 'latin1')
    else if (entry.isDirectory()) found[`${path.relative(dir, file)}/`] = true
  }
  return found
}

/**
 * A distribution with a policy and one module, on a branch with a change to
 * offer; and `gh` and `fg-policy`, which leave a file where they are run, and
 * an `npm` that has nothing published.
 */
const setup = () => {
  const base = mkdtempSync(path.join(tmpdir(), 'dry-run-'))
  const work = path.join(base, 'work')
  mkdirSync(work)
  git(work, 'init', '-q', '-b', 'main')
  write(work, { 'package.json': { name: '@acme/widget', version: '1.0.0' } })
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'Start')
  const origin = path.join(base, 'widget.git')
  git(base, 'clone', '-q', '--bare', work, origin)

  const root = path.join(base, 'dist')
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  write(root, {
    'package.json': { name: '@acme/core', version: firstRelease(), private: true, fairgarden: { deployed: 'deployed.json' } },
    'turbo.json': { tasks: { build: { dependsOn: ['^build'] } } },
    'policies/.manifest': {},
    'policies/package.json': { name: '@acme/core-policies', private: true },
    'node_modules/@fairgarden/policy/package.json': { name: '@fairgarden/policy', type: 'module', bin: { 'fg-policy': 'cli.js' } },
    'node_modules/@fairgarden/policy/cli.js': "import { writeFileSync } from 'node:fs'\nwriteFileSync('built', '')\n",
  })
  git(root, 'submodule', 'add', '-q', origin, 'apps/widget')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'Start')
  const widget = path.join(root, 'apps/widget')
  git(widget, 'switch', '-q', '-c', 'a-change')
  write(widget, { changed: 'yes\n' })
  git(widget, 'add', '-A')
  git(widget, 'commit', '-qm', 'A change')

  const bin = path.join(base, 'bin')
  write(bin, { gh: `#!/bin/sh\necho "gh $*" >> '${base}/ran'\nexit 1\n`, npm: '#!/bin/sh\nexit 1\n' })
  for (const tool of ['gh', 'npm']) chmodSync(path.join(bin, tool), 0o755)

  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...GIT, HOME: base, PATH: `${bin}${path.delimiter}${process.env.PATH}` } })
  return { base, root, run }
}

test('a command that has no dry run refuses one, and does nothing', () => {
  const { base, run } = setup()
  const before = everything(base)
  for (const [asked, ...args] of [
    ['init', 'module', 'new', '--name', '@acme/new'],
    ['add-module', path.join(base, 'widget.git'), '--name', 'again'],
    ['extract', 'policies', '--url', 'https://example.invalid/policies.git'],
    ['fork', 'widget', path.join(base, 'fork.git')],
    ['unfork', 'widget'],
    ['migrate'],
    ['migrate', '--rollback'],
    ['migrate', '--build'],
    ['changelog hold', '--base', 'main'],
    ['policy build'],
    ['policy use'],
    // And one that is not here yet, until it says that it has one.
    ['anything-new'],
  ]) {
    const { status, stdout, stderr } = run(...asked.split(' '), ...args, '--dry-run')
    assert.deepEqual([status, stdout], [1, ''], asked)
    assert.ok(stderr.startsWith(`${asked} has no dry run, so nothing was done.`), `${asked}: ${stderr}`)
    assert.equal(stderr.includes('migrate --status'), asked === 'migrate')
    assert.deepEqual(everything(base), before, asked)
  }
})

test('a command that has one says what it would do, and does none of it', () => {
  const { base, run } = setup()
  const before = everything(base)
  for (const [args, says] of [
    [['contribute', 'widget'], /^Would push a-change and open a pull request into .* main\.\n$/],
    [['policy', 'setup'], /^Would write @acme\/core-policies#build.* into turbo\.json\.\nWould write \.regal\/config\.yaml, for Regal\.\nWould write \.markdownlint\.jsonc, for markdownlint\.\n$/],
    [['release', '--check'], new RegExp(`^@acme/core@${npmVersion(firstRelease())} is not on npm; ready to release as v${firstRelease()}\\.\n$`)],
    [['readme'], /\nWould update:\n {2}Readme\.md\n/],
    [['workflows', '--distribution'], /package\.json\n\nThese would be written\. Nothing changed\.\n$/],
    [['workflows'], /would be written\. Nothing changed\.\n$/],
    [['env', 'check', '--build'], /^Not checking the environment/],
  ]) {
    const { status, stdout, stderr } = run(...args, '--dry-run')
    assert.equal(status, 0, `${args.join(' ')}: ${stderr}`)
    assert.match(stdout, says)
    assert.deepEqual(everything(base), before, args.join(' '))
  }
  // The same, without it: so that what is compared is what they write.
  for (const [args, wrote] of [
    // First, as the readmes the next one writes are changes in the module.
    [['contribute', 'widget'], '../widget.git/refs/heads/a-change'],
    [['policy', 'setup'], '.regal/config.yaml'],
    [['readme'], 'Readme.md'],
    [['workflows', '--distribution'], '.github/workflows/publish.yml'],
    [['env', 'check', '--build'], 'node_modules/.cache/fg-dist/started'],
  ]) {
    const { status, stderr } = run(...args)
    assert.equal(status, 0, `${args.join(' ')}: ${stderr}`)
    assert.ok(existsSync(path.join(base, 'dist', wrote)), args.join(' '))
  }
  run('release', '--check')
  assert.ok(JSON.parse(readFileSync(path.join(base, 'dist/package.json'), 'utf8')).distribution.modules['@acme/widget'])
})
