import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeUpgrade, mergeUpgrade, pendingReleases, unpassed, upgrade } from '../dist/upgrade.js'
import { UPGRADE_CHECK, verifyWorkflow } from '../dist/workflows.js'

// Reach the git processes the code under test spawns.
process.env.GIT_CONFIG_COUNT = '2'
process.env.GIT_CONFIG_KEY_0 = 'commit.gpgsign'
process.env.GIT_CONFIG_VALUE_0 = 'false'
process.env.GIT_CONFIG_KEY_1 = 'protocol.file.allow'
process.env.GIT_CONFIG_VALUE_1 = 'always'
process.env.GIT_AUTHOR_NAME = 'test'
process.env.GIT_AUTHOR_EMAIL = 'test@example.invalid'
process.env.GIT_COMMITTER_NAME = 'test'
process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = (cwd, file) => readFileSync(path.join(cwd, file), 'utf8')
const commit = (cwd, files, message) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
    writeFileSync(path.join(cwd, file), content)
  }
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-qm', message)
}

const GITMODULES = '[submodule "apps/widget"]\n\tpath = apps/widget\n\turl = https://example.invalid/widget.git\n'

/** A distribution with one release out, and a fork of it: `core` is where its people work, `fork` where the fork's do. */
const setup = () => {
  const base = mkdtempSync(path.join(tmpdir(), 'upgrade-'))
  const core = path.join(base, 'core')
  mkdirSync(core)
  git(core, 'init', '-q', '-b', 'main')
  commit(core, { '.gitmodules': GITMODULES, version: '1\n', settings: 'one\n', 'package.json': '{"name":"@acme/core"}' }, 'Start')
  git(core, 'tag', 'v26.09.01-alpha.0')
  const origin = path.join(base, 'fork.git')
  git(base, 'clone', '-q', '--bare', core, origin)
  git(origin, 'tag', '-d', 'v26.09.01-alpha.0')
  const fork = path.join(base, 'fork')
  git(base, 'clone', '-q', origin, fork)
  git(fork, 'remote', 'add', 'upstream', core)
  const release = (tag, files) => {
    commit(core, files, `Release ${tag}`)
    git(core, 'tag', tag)
  }
  /** What the fork has of its own, on its main. */
  const own = (files, message = 'Our own') => {
    git(fork, 'switch', '-q', 'main')
    commit(fork, files, message)
    git(fork, 'push', '-q', 'origin', 'main')
  }
  return { base, core, origin, fork, release, own }
}
const messages = (cwd, range) => git(cwd, 'log', '--first-parent', '--reverse', '--format=%s', range).split('\n')

test('a fork takes the newest release, and never what came after it', () => {
  const { core, origin, fork, release, own } = setup()
  own({ policies: 'ours\n' })
  release('v26.09.01-alpha.1', { version: '2\n' })
  release('v26.09.01-alpha.2', { version: '3\n' })
  commit(core, { version: 'unreleased\n' }, 'Work since')

  const result = upgrade(fork)
  assert.deepEqual([result.from, result.releases, result.merged], ['v26.09.01-alpha.0', ['v26.09.01-alpha.1', 'v26.09.01-alpha.2'], ['v26.09.01-alpha.2']])
  assert.equal(git(fork, 'branch', '--show-current'), 'upgrade/v26.09.01-alpha.2')
  assert.equal(git(origin, 'show', 'upgrade/v26.09.01-alpha.2:version'), '3')
  assert.equal(git(origin, 'show', 'upgrade/v26.09.01-alpha.2:policies'), 'ours')
  // One commit for all of it, with both histories in it; and main is where it was.
  assert.equal(git(fork, 'log', '-1', '--format=%p').split(' ').length, 2)
  assert.equal(git(origin, 'show', 'main:version'), '1')
  // Its tags stay out of the fork's own.
  assert.equal(git(fork, 'tag'), '')
})

test('a fork on the newest release is left alone', () => {
  const { core, fork, own } = setup()
  own({ policies: 'ours\n' })
  commit(core, { version: 'unreleased\n' }, 'Work since')
  const before = git(fork, 'rev-parse', 'HEAD')
  const result = upgrade(fork)
  assert.deepEqual([result.from, result.releases, result.merged, result.pushed], ['v26.09.01-alpha.0', [], [], false])
  assert.deepEqual([git(fork, 'rev-parse', 'HEAD'), git(fork, 'branch', '--show-current')], [before, 'main'])
})

test('where the newest conflicts, each release is merged in turn, and stops at the one that does', () => {
  const { origin, fork, release, own } = setup()
  own({ settings: 'ours\n' })
  release('v26.09.01-alpha.1', { version: '2\n' })
  release('v26.09.01-alpha.2', { settings: 'two\n' })
  release('v26.09.01-alpha.3', { version: '4\n' })

  const stopped = upgrade(fork)
  assert.deepEqual(stopped.merged, ['v26.09.01-alpha.1'])
  assert.deepEqual(stopped.conflict, { tag: 'v26.09.01-alpha.2', files: ['settings'] })
  assert.equal(stopped.pushed, false)
  // Left for somebody to settle, and nothing else is done until they have.
  assert.match(read(fork, 'settings'), /<<<<<<< /)
  assert.throws(() => upgrade(fork), /merge is under way/)

  writeFileSync(path.join(fork, 'settings'), 'ours, and two\n')
  git(fork, 'add', 'settings')
  git(fork, 'commit', '-q', '--no-edit')
  const rest = upgrade(fork)
  assert.deepEqual([rest.from, rest.merged, rest.conflict, rest.pushed], ['v26.09.01-alpha.0', ['v26.09.01-alpha.3'], undefined, true])
  assert.deepEqual(rest.releases, ['v26.09.01-alpha.1', 'v26.09.01-alpha.2', 'v26.09.01-alpha.3'])
  assert.equal(git(origin, 'show', `${rest.branch}:version`), '4')
  assert.equal(git(origin, 'show', `${rest.branch}:settings`), 'ours, and two')
  assert.deepEqual(messages(fork, 'origin/main..HEAD').map((message) => /v[\d.a-z-]+/.exec(message)[0]), ['v26.09.01-alpha.1', 'v26.09.01-alpha.2', 'v26.09.01-alpha.3'])
})

test('one release at a time gets past what the newest alone would conflict with', () => {
  const { fork, release, own } = setup()
  // The fork took this change early, as the first release has it; the second then changes it again.
  own({ settings: 'two\n' })
  release('v26.09.01-alpha.1', { settings: 'two\n' })
  release('v26.09.01-alpha.2', { settings: 'three\n' })
  const result = upgrade(fork, { push: false })
  assert.deepEqual([result.merged, result.conflict], [['v26.09.01-alpha.1', 'v26.09.01-alpha.2'], undefined])
  assert.equal(read(fork, 'settings'), 'three\n')
})

test('a dry run says what would conflict, and writes nothing', () => {
  const { origin, fork, release, own } = setup()
  own({ settings: 'ours\n' })
  release('v26.09.01-alpha.1', { settings: 'two\n' })
  const before = git(fork, 'rev-parse', 'HEAD')
  assert.deepEqual(upgrade(fork, { dryRun: true }).conflict, { tag: 'v26.09.01-alpha.1', files: ['settings'] })
  assert.deepEqual([git(fork, 'rev-parse', 'HEAD'), git(fork, 'status', '--porcelain'), git(origin, 'branch', '--format=%(refname:short)')], [before, '', 'main'])
})

test('a fork with nothing of its own is moved to the release, with no commit beside it', () => {
  const { core, fork, origin, release } = setup()
  release('v26.09.01-alpha.1', { version: '2\n' })
  const result = upgrade(fork, { direct: true })
  assert.deepEqual([result.branch, result.pushed], ['main', true])
  assert.equal(git(origin, 'rev-parse', 'main'), git(core, 'rev-parse', 'v26.09.01-alpha.1'))
})

test('--direct pushes the merge to main, from an up-to-date main only', () => {
  const { base, origin, fork, release, own } = setup()
  own({ policies: 'ours\n' })
  release('v26.09.01-alpha.1', { version: '2\n' })
  git(fork, 'switch', '-q', '-c', 'elsewhere')
  assert.throws(() => upgrade(fork, { direct: true }), /Switch to it first/)
  git(fork, 'switch', '-q', 'main')
  const other = path.join(base, 'other')
  git(base, 'clone', '-q', origin, other)
  commit(other, { more: 'ours\n' }, 'More')
  git(other, 'push', '-q')
  assert.throws(() => upgrade(fork, { direct: true }), /behind origin/)
  git(fork, 'pull', '-q')
  assert.equal(upgrade(fork, { direct: true }).pushed, true)
  assert.deepEqual([git(origin, 'show', 'main:version'), git(origin, 'show', 'main:more')], ['2', 'ours'])
})

test('releases go by their version, and a stable fork stays off prereleases unless told', () => {
  const { fork, release, own } = setup()
  own({ policies: 'ours\n' })
  for (let n = 1; n <= 10; n += 1) release(`v26.09.01-alpha.${n}`, { version: `alpha ${n}\n` })
  assert.equal(upgrade(fork, { dryRun: true }).releases.at(-1), 'v26.09.01-alpha.10')
  release('v26.09.01', { version: 'stable\n' })
  assert.deepEqual(upgrade(fork, { direct: true }).releases.at(-1), 'v26.09.01')
  release('v26.10.01-alpha.0', { version: 'next\n' })
  assert.deepEqual(upgrade(fork, { dryRun: true }).releases, [])
  assert.deepEqual(upgrade(fork, { dryRun: true, to: '26.10.01-alpha.0' }).releases, ['v26.10.01-alpha.0'])
  assert.throws(() => upgrade(fork, { dryRun: true, to: 'v27.01.01' }), /no release v27.01.01/)
  assert.equal(pendingReleases(fork, 'HEAD').current, 'v26.09.01')
})

test('a tag of the fork’s own with a release’s name is neither taken for it nor written over', () => {
  const { fork, release, own } = setup()
  own({ policies: 'ours\n' })
  git(fork, 'tag', 'v26.09.01-alpha.1')
  const ours = git(fork, 'rev-parse', 'v26.09.01-alpha.1')
  release('v26.09.01-alpha.1', { version: '2\n' })
  assert.deepEqual(upgrade(fork, { push: false }).merged, ['v26.09.01-alpha.1'])
  assert.deepEqual([read(fork, 'version'), git(fork, 'rev-parse', 'v26.09.01-alpha.1')], ['2\n', ours])
})

test('changes that are not committed stop it before anything is merged', () => {
  const { fork, release, own } = setup()
  own({ policies: 'ours\n' })
  release('v26.09.01-alpha.1', { version: '2\n' })
  writeFileSync(path.join(fork, 'policies'), 'half written\n')
  assert.throws(() => upgrade(fork), /not committed/)
  assert.equal(read(fork, 'version'), '1\n')
})

test('a merge that could not be committed is undone, and is no conflict', () => {
  const { fork, release, own } = setup()
  own({ policies: 'ours\n' })
  release('v26.09.01-alpha.1', { version: '2\n' })
  git(fork, 'config', 'commit.gpgsign', 'true')
  git(fork, 'config', 'gpg.program', '/bin/false')
  const [count, value] = [process.env.GIT_CONFIG_COUNT, process.env.GIT_CONFIG_VALUE_0]
  process.env.GIT_CONFIG_VALUE_0 = 'true'
  try {
    assert.throws(() => upgrade(fork, { push: false }), /Could not merge v26.09.01-alpha.1/)
  } finally {
    Object.assign(process.env, { GIT_CONFIG_COUNT: count, GIT_CONFIG_VALUE_0: value })
  }
  assert.equal(git(fork, 'status', '--porcelain'), '')
})

test('the pull request says which releases it brings, and how it has to be merged', () => {
  const { title, body } = describeUpgrade({ upstream: 'git@github.com:acme/core.git', from: 'v26.09.01-alpha.0', releases: ['v26.09.01-alpha.1', 'v26.09.01-alpha.2'] })
  assert.equal(title, 'Upgrade to v26.09.01-alpha.2 of acme/core')
  assert.match(body, /\[v26\.09\.01-alpha\.1\]\(https:\/\/github\.com\/acme\/core\/releases\/tag\/v26\.09\.01-alpha\.1\)/)
  assert.match(body, /pnpm dist upgrade --merge/)
})

test('the command says where it stopped, and fails; and says so when there is nothing to do', () => {
  const { fork, release, own } = setup()
  const cli = (...args) => spawnSync('node', [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'upgrade', '--no-push', ...args], { cwd: fork, encoding: 'utf8' })
  assert.match(cli().stdout, /is the newest release of .*: nothing to do/)
  own({ settings: 'ours\n' })
  release('v26.09.01-alpha.1', { settings: 'two\n' })
  const stopped = cli()
  assert.equal(stopped.status, 1)
  assert.match(stopped.stdout, /v26\.09\.01-alpha\.1 conflicts in:\n {2}settings/)
  assert.match(stopped.stdout, /run this again/)
})

/*
 * Merging it, on a stand-in for GitHub that refuses what GitHub does.
 */

const PASSED = [{ name: 'Lint and test the policies', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'Changelog entry', status: 'COMPLETED', conclusion: 'SKIPPED' }, { name: UPGRADE_CHECK, status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: UPGRADE_CHECK, state: 'PENDING' }]
/** As a fork has it whose workflows were written before the check waited. */
const FAILS = [...PASSED.slice(0, 2), { name: UPGRADE_CHECK, status: 'COMPLETED', conclusion: 'FAILURE' }]
const RULES = [{ type: 'required_linear_history' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['squash'] } }, { type: 'required_signatures' }]

/** A fork on GitHub that allows squashes only, with its upgrade open and every check passed; `change` is made to what GitHub has. */
const opened = (t, change = () => {}, { open = true, before: before_ = () => {} } = {}) => {
  const made = setup()
  made.own({ policies: 'ours\n' })
  made.release('v26.09.01-alpha.1', { version: '2\n' })
  const bin = path.join(made.base, 'bin')
  mkdirSync(bin)
  symlinkSync(fileURLToPath(new URL('./fake-gh.js', import.meta.url)), path.join(bin, 'gh'))
  const file = path.join(made.base, 'github.json')
  const github = () => JSON.parse(readFileSync(file, 'utf8'))
  const settings = { admin: true, ruleset: { id: 9, name: 'Main', target: 'branch', enforcement: 'active', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: RULES, bypass_actors: [], source_type: 'Repository' } }
  writeFileSync(file, JSON.stringify({ origin: made.origin, pulls: [], log: [], ...settings }))

  const before = { ...process.env }
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${before.PATH}`, FAKE_GH: file, GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_2: `url.${made.origin}.insteadOf`, GIT_CONFIG_VALUE_2: 'https://github.com/acme/org.git' })
  t.after(() => {
    for (const key of ['PATH', 'FAKE_GH', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2']) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  })
  git(made.fork, 'remote', 'set-url', 'origin', 'https://github.com/acme/org.git')
  before_(made, (more) => writeFileSync(file, JSON.stringify({ ...github(), ...more })))
  // It refuses a push to main, as the ruleset does, to anybody who is not let past.
  const hook = path.join(made.origin, 'hooks/update')
  symlinkSync(fileURLToPath(new URL('./fake-gh.js', import.meta.url)), hook)
  chmodSync(hook, 0o755)
  if (!open) return { ...made, github, set: (more) => writeFileSync(file, JSON.stringify({ ...github(), ...more })) }
  const result = upgrade(made.fork)
  const state = github()
  state.pulls[0].statusCheckRollup = PASSED
  change(state, made)
  writeFileSync(file, JSON.stringify(state))
  /** What the repository allows, as it was from the start. */
  const asBefore = () => {
    assert.deepEqual(github().ruleset, settings.ruleset)
    assert.equal(existsSync(path.join(made.fork, '.git/fg-dist-upgrade.json')), false)
  }
  return { ...made, result, github, asBefore, untouched: () => { asBefore(); assert.deepEqual(github().log, []); assert.equal(git(made.origin, 'show', 'main:version'), '1') } }
}

/** What somebody else's pull request put on main meanwhile, as GitHub merges one: past the ruleset. */
const others = (base, origin, files) => {
  const other = path.join(base, 'other')
  git(base, 'clone', '-q', origin, other)
  commit(other, files, 'Somebody else')
  git(origin, 'fetch', '-q', other, 'main:main')
}

/** Signing, as git asks gpg for it: it keeps count, and refuses while `refuses` is there. */
const signing = ({ base, fork }) => {
  const [program, count, refuses] = ['gpg', 'signed', 'refuses'].map((name) => path.join(base, name))
  writeFileSync(program, `#!/bin/sh\ncat > /dev/null\n[ -e '${refuses}' ] && exit 1\necho one >> '${count}'\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'\nprintf '\\n[GNUPG:] SIG_CREATED \\n' >&2\n`)
  chmodSync(program, 0o755)
  git(fork, 'config', 'gpg.program', program)
  return { signed: () => (existsSync(count) ? readFileSync(count, 'utf8').split('\n').length - 1 : 0), refuse: () => writeFileSync(refuses, ''), allow: () => rmSync(refuses) }
}
const signs = (t) => {
  const value = process.env.GIT_CONFIG_VALUE_0
  process.env.GIT_CONFIG_VALUE_0 = 'true'
  t.after(() => { process.env.GIT_CONFIG_VALUE_0 = value })
}

test('the merge says the number of its pull request, and is signed once', (t) => {
  const made = opened(t, undefined, { open: false })
  const { signed } = signing(made)
  signs(t)
  const result = upgrade(made.fork)
  const { origin, fork, github } = made
  assert.deepEqual([result.pullRequest, result.pushed, signed()], ['https://github.com/acme/org/pull/12', true, 1])
  assert.match(git(fork, 'log', '-1', '--format=%s'), /^Merge v26\.09\.01-alpha\.1 from .+ \(#12\)$/)
  // It was opened with a commit no check runs on, and nothing is left of that: neither on the branch nor in what is merged.
  assert.match(github().pulls[0].openedWith, / \[skip ci\]$/)
  assert.deepEqual([github().pulls.length, git(origin, 'rev-parse', result.branch)], [1, git(fork, 'rev-parse', 'HEAD')])
  assert.doesNotMatch(git(origin, 'log', '--format=%B', result.branch), /skip ci/)
  assert.equal(git(origin, 'rev-list', '--count', '--first-parent', `main..${result.branch}`), '1')
})

test('a run that could not sign leaves the pull request open, and the next goes on in it', (t) => {
  for (const from of ['the branch', 'main']) {
    const made = opened(t, undefined, { open: false })
    const { refuse, allow } = signing(made)
    const { origin, fork, github } = made
    process.env.GIT_CONFIG_VALUE_0 = 'true'
    try {
      refuse()
      assert.throws(() => upgrade(fork), /Could not merge v26\.09\.01-alpha\.1:[^]*Its pull request is open, with nothing in it yet: https:\/\/github\.com\/acme\/org\/pull\/12/)
      assert.equal(git(fork, 'status', '--porcelain'), '')
      // Nothing in it is an upgrade yet.
      assert.throws(() => mergeUpgrade(fork), /#12 does not have v26\.09\.01-alpha\.1/)
      allow()
      if (from === 'main') git(fork, 'switch', '-q', 'main')
      const result = upgrade(fork)
      assert.deepEqual([result.merged, result.pushed, result.again, result.open, result.pullRequest], [['v26.09.01-alpha.1'], true, undefined, undefined, 'https://github.com/acme/org/pull/12'])
      assert.deepEqual([github().pulls.length, git(origin, 'rev-parse', result.branch)], [1, git(fork, 'rev-parse', 'HEAD')])
      assert.match(git(fork, 'log', '-1', '--format=%s'), /\(#12\)$/)
    } finally {
      process.env.GIT_CONFIG_VALUE_0 = 'false'
    }
  }
})

test('one that stops at a conflict has its pull request open, and is committed with its number', (t) => {
  const { origin, fork, github } = opened(t, undefined, { open: false, before: ({ own }) => own({ version: 'ours\n' }) })
  const stopped = upgrade(fork)
  assert.deepEqual([stopped.conflict, stopped.pushed, stopped.pullRequest], [{ tag: 'v26.09.01-alpha.1', files: ['version'] }, false, 'https://github.com/acme/org/pull/12'])
  assert.equal(git(origin, 'diff', '--name-only', 'main', stopped.branch), '')
  commit(fork, { version: 'ours, and 2\n' }, readFileSync(path.join(fork, '.git/MERGE_MSG'), 'utf8').split('\n')[0])
  const rest = upgrade(fork)
  assert.deepEqual([rest.pushed, rest.pullRequest, github().pulls.length], [true, 'https://github.com/acme/org/pull/12', 1])
  assert.equal(git(origin, 'show', `${rest.branch}:version`), 'ours, and 2')
  assert.match(git(origin, 'log', '-1', '--format=%s', rest.branch), /^Merge v26\.09\.01-alpha\.1 from .+ \(#12\)$/)
})

test('where it cannot be opened first, it is opened with the upgrade in it, which has no number', (t) => {
  for (const refuses of ['refuseUnsigned', 'refuseCreate']) {
    const made = opened(t, undefined, { open: false, before: (_, set) => set({ [refuses]: true }) })
    if (refuses === 'refuseCreate') {
      const result = upgrade(made.fork)
      assert.deepEqual([result.pushed, result.pullRequest], [true, undefined])
      assert.match(git(made.origin, 'log', '-1', '--format=%s', result.branch), /^Merge v26\.09\.01-alpha\.1 from [^#]+$/)
      continue
    }
    const result = upgrade(made.fork)
    assert.deepEqual([result.pushed, result.pullRequest], [true, 'https://github.com/acme/org/pull/12'])
    assert.match(made.github().pulls[0].openedWith, /^Merge v26\.09\.01-alpha\.1 from [^#]+$/)
  }
})

test('a pull request that was closed, and its branch deleted, is opened again as another', (t) => {
  const { origin, fork, result, github } = opened(t)
  git(origin, 'branch', '-D', result.branch)
  git(fork, 'switch', '-q', 'main')
  git(fork, 'branch', '-D', result.branch)
  writeFileSync(process.env.FAKE_GH, JSON.stringify({ ...github(), pulls: [{ ...github().pulls[0], headRefName: 'gone' }] }))
  const next = upgrade(fork)
  assert.deepEqual([next.pushed, next.pullRequest], [true, 'https://github.com/acme/org/pull/13'])
  assert.match(git(origin, 'log', '-1', '--format=%s', next.branch), /\(#13\)$/)
})

test('the pull request is a draft, which nobody can squash', (t) => {
  const { result, github } = opened(t)
  assert.equal(result.pullRequest, 'https://github.com/acme/org/pull/12')
  assert.equal(github().pulls[0].isDraft, true)
})

test('an upgrade is merged by moving main forward to what was checked, and nothing is left let through', (t) => {
  const { core, origin, fork, result, github, asBefore } = opened(t)
  const head = git(origin, 'rev-parse', result.branch)
  const merged = mergeUpgrade(fork)
  assert.deepEqual([merged.number, merged.tag, merged.base, merged.repaired], [12, 'v26.09.01-alpha.1', 'main', false])
  // Main is that commit: no merge commit of GitHub's beside its own.
  assert.equal(git(origin, 'rev-parse', 'main'), head)
  git(origin, 'merge-base', '--is-ancestor', git(core, 'rev-parse', 'v26.09.01-alpha.1'), 'main')
  assert.deepEqual(github().log, ['bypass ["User 77 always"]', 'ready', 'pushed', 'bypass []', 'status success'])
  asBefore()
  // And the fork is on the newest from then on.
  assert.deepEqual(upgrade(fork).releases, [])
})

test('main is not moved from anywhere but where it was checked', (t) => {
  const moved = opened(t, (state, { base, origin }) => {
    others(base, origin, { more: 'ours\n' })
  })
  assert.throws(() => mergeUpgrade(moved.fork), /main has moved on since #12 was made/)
  moved.asBefore()
  assert.equal(git(moved.origin, 'show', 'main:version'), '1')
})

test('one that main has moved on from is made again from there, with what was done on it since', (t) => {
  const { base, origin, fork, result } = opened(t)
  // Something a check found was put right on it.
  commit(fork, { fixed: 'yes\n' }, 'Put right')
  git(fork, 'push', '-q')
  const log = git(origin, 'reflog', '--format=%H', result.branch)
  assert.deepEqual([upgrade(fork).open, upgrade(fork).merged], [true, []])
  git(fork, 'switch', '-q', 'main')
  assert.equal(upgrade(fork).open, true)
  git(fork, 'switch', '-q', result.branch)
  assert.equal(git(origin, 'reflog', '--format=%H', result.branch), log)
  others(base, origin, { more: 'ours\n' })

  // From the branch itself, where the first run left it.
  const again = upgrade(fork)
  assert.deepEqual([again.again, again.branch, again.merged, again.pushed], [true, result.branch, ['v26.09.01-alpha.1'], true])
  assert.deepEqual(['version', 'more', 'fixed'].map((file) => git(origin, 'show', `${result.branch}:${file}`)), ['2', 'ours', 'yes'])
  // Straight on top of main, with no merge of main in it.
  git(origin, 'merge-base', '--is-ancestor', 'main', result.branch)
  const [merge, ...rest] = messages(origin, `main..${result.branch}`)
  assert.match(merge, /^Merge v26\.09\.01-alpha\.1 from .+ \(#12\)$/)
  assert.deepEqual(rest, ['Put right'])
})

test('one that cannot be made again by itself is left as it was', (t) => {
  const { base, origin, fork, result } = opened(t)
  const before = git(origin, 'rev-parse', result.branch)
  others(base, origin, { version: 'ours\n' })
  assert.throws(() => upgrade(fork), /could not be made again by itself: v26.09.01-alpha.1 conflicts in version/)
  assert.deepEqual([git(fork, 'rev-parse', 'HEAD'), git(fork, 'branch', '--show-current'), git(fork, 'status', '--porcelain'), git(origin, 'rev-parse', result.branch)], [before, result.branch, '', before])
})

test('nothing else is merged this way, nor an upgrade before its checks pass', (t) => {
  const none = opened(t, (state, { fork }) => {
    git(fork, 'push', '-q', 'origin', 'origin/main:refs/heads/a-feature')
    state.pulls[0].headRefName = 'a-feature'
  })
  assert.throws(() => mergeUpgrade(none.fork), /no upgrade to merge/)
  none.untouched()
  // A branch that only calls itself one.
  const false_ = opened(t, (state, { fork, release }) => {
    release('v26.09.01-alpha.2', { version: '3\n' })
    git(fork, 'switch', '-q', '-c', 'false', 'origin/main')
    commit(fork, { false: 'yes\n' }, 'Not it')
    git(fork, 'push', '-q', 'origin', 'HEAD:refs/heads/upgrade/v26.09.01-alpha.2')
    state.pulls[0].headRefName = 'upgrade/v26.09.01-alpha.2'
  })
  assert.throws(() => mergeUpgrade(false_.fork), /does not have v26.09.01-alpha.2/)
  false_.untouched()
  const other = opened(t, (state) => { state.pulls[0].isCrossRepository = true })
  assert.throws(() => mergeUpgrade(other.fork), /no upgrade to merge/)
  for (const [checks, says] of [
    [[...PASSED, { name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE' }], /checks failed on #12.*\n {2}Verify/],
    [[...PASSED, { name: 'Verify', status: 'IN_PROGRESS', conclusion: '' }], /still running on #12.*\n {2}Verify/],
  ]) {
    const waiting = opened(t, (state) => { state.pulls[0].statusCheckRollup = checks })
    assert.throws(() => mergeUpgrade(waiting.fork), says)
    waiting.untouched()
  }
  const guest = opened(t, (state) => { state.admin = false })
  assert.throws(() => mergeUpgrade(guest.fork), /Only an admin/)
  guest.untouched()
})

test('who was let through is not, whatever becomes of the push', (t) => {
  const refused = opened(t, (state) => { state.refusePush = true })
  assert.throws(() => mergeUpgrade(refused.fork), /GitHub is away/)
  refused.asBefore()
  // Still nobody's to squash.
  assert.equal(refused.github().pulls[0].isDraft, true)
  assert.equal(git(refused.origin, 'show', 'main:version'), '1')
  // GitHub was away for a moment.
  const away = opened(t, (state) => { state.refusePut = [false, true] })
  mergeUpgrade(away.fork)
  away.asBefore()
  // What it answers is a moment behind.
  const slow = opened(t, (state) => { state.slow = 2 })
  mergeUpgrade(slow.fork)
  slow.asBefore()
  // Something else of the ruleset moved with it: put back whole, and nothing merged.
  const clobbered = opened(t, (state) => { state.clobbers = true })
  assert.throws(() => mergeUpgrade(clobbered.fork), /did not change as it was asked to/)
  clobbered.asBefore()
  assert.equal(git(clobbered.origin, 'show', 'main:version'), '1')
})

test('a run that was cut short is put right by the next', (t) => {
  const { fork, github, asBefore } = opened(t, (state, { fork: at }) => {
    writeFileSync(path.join(at, '.git/fg-dist-upgrade.json'), JSON.stringify({ repository: 'acme/org', rulesets: [structuredClone(state.ruleset)] }))
    state.ruleset.bypass_actors = [{ actor_id: 77, actor_type: 'User', bypass_mode: 'always' }]
  })
  assert.equal(mergeUpgrade(fork).repaired, true)
  assert.equal(github().log[0], 'bypass []')
  asBefore()
})

/*
 * Rehearsing that. Through the command, as it was the command that passed
 * --dry-run over, and merged.
 */

const rehearse = (fork) => spawnSync('node', [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'upgrade', '--merge', '--dry-run'], { cwd: fork, encoding: 'utf8' })

/** All that merging an upgrade changes, and more: what GitHub has and was asked, every branch there and here, and what is kept between runs. */
const everything = ({ origin, fork, github }) => {
  const kept = path.join(fork, '.git/fg-dist-upgrade.json')
  return {
    github: github(),
    there: git(origin, 'for-each-ref'),
    here: git(fork, 'for-each-ref', 'refs/heads', 'refs/tags'),
    on: git(fork, 'symbolic-ref', 'HEAD'),
    status: git(fork, 'status', '--porcelain'),
    kept: existsSync(kept) ? readFileSync(kept, 'utf8') : undefined,
  }
}

test('a dry run of merging it says what it would do, and does none of it', (t) => {
  const made = opened(t)
  const before = everything(made)
  const { status, stdout, stderr } = rehearse(made.fork)
  assert.deepEqual([status, stderr], [0, ''])
  assert.equal(
    stdout,
    `#12 takes main of acme/org to v26.09.01-alpha.1. Every check on it has passed, and main can move forward to it.

This would:
  - let you, an admin, past the ruleset “Main”, for this one push
  - mark #12 ready, as it is a draft
  - push ${git(made.origin, 'rev-parse', '--short=7', made.result.branch)} to main, which merges #12; GitHub then deletes upgrade/v26.09.01-alpha.1
  - put the ruleset “Main” back as it was
  - have “Upgrade (do not squash)”, which waits for this, say that it is merged

Nothing changed. Drop --dry-run to do it.
`
  )
  assert.deepEqual(everything(made), before)
  made.untouched()
  // And what it said it would do is what is done, without it.
  mergeUpgrade(made.fork)
  assert.deepEqual(made.github().log, ['bypass ["User 77 always"]', 'ready', 'pushed', 'bypass []', 'status success'])
})

test('a dry run says when no ruleset is in the way', (t) => {
  const made = opened(t, (state) => {
    state.ruleset.bypass_actors = [{ actor_id: 77, actor_type: 'User', bypass_mode: 'always' }]
    state.pulls[0].isDraft = false
  })
  const before = everything(made)
  const { status, stdout } = rehearse(made.fork)
  assert.equal(status, 0)
  assert.match(stdout, /No ruleset keeps you from pushing to main, so none would be changed\.\n\nThis would:\n {2}- push \w{7} to main, which merges #12; .*\n {2}- have “Upgrade \(do not squash\)”, .*\n\nNothing changed/)
  assert.deepEqual(everything(made), before)
})

test('a dry run is refused wherever merging it is, and changes nothing then either', (t) => {
  for (const [change, says] of [
    [(state) => { state.pulls[0].headRefName = 'main' }, /no upgrade to merge/],
    [(state) => { state.pulls[0].statusCheckRollup = [...PASSED, { name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE' }] }, /checks failed on #12.*\n {2}Verify/],
    [(state) => { state.pulls[0].statusCheckRollup = [...PASSED, { name: 'Verify', status: 'IN_PROGRESS', conclusion: '' }] }, /still running on #12.*\n {2}Verify/],
    [(state, { base, origin }) => others(base, origin, { more: 'ours\n' }), /main has moved on since #12 was made/],
    [(state) => { state.admin = false }, /Only an admin/],
  ]) {
    const made = opened(t, change)
    const before = everything(made)
    const { status, stdout, stderr } = rehearse(made.fork)
    assert.deepEqual([status, stdout], [1, ''])
    assert.match(stderr, says)
    assert.deepEqual(everything(made), before)
  }
})

test('a dry run says what a run that was cut short left open, and leaves it', (t) => {
  const interrupted = (state, { fork }) => {
    writeFileSync(path.join(fork, '.git/fg-dist-upgrade.json'), JSON.stringify({ repository: 'acme/org', rulesets: [structuredClone(state.ruleset)] }))
    state.ruleset.bypass_actors = [{ actor_id: 77, actor_type: 'User', bypass_mode: 'always' }]
  }
  const says = /^An earlier run was cut short, and these rulesets still let past whoever ran it\. A dry run leaves them so; .*\n {2}“Main”: https:\/\/github\.com\/acme\/org\/settings\/rules\/9\n/
  const before_ = opened(t, interrupted)
  const before = everything(before_)
  const { status, stdout } = rehearse(before_.fork)
  assert.equal(status, 0)
  assert.match(stdout, says)
  // Once put back it is in the way again, whatever GitHub says of it now.
  assert.match(stdout, /let you, an admin, past the ruleset “Main”/)
  assert.deepEqual(everything(before_), before)

  // Cut short once it had pushed: there is nothing left to merge, and that is no reason to say nothing.
  const after = opened(t, (state, made) => {
    interrupted(state, made)
    git(made.origin, 'update-ref', 'refs/heads/main', state.pulls[0].headRefName)
  })
  const left = everything(after)
  const said = rehearse(after.fork)
  assert.equal(said.status, 1)
  assert.match(said.stdout, says)
  assert.match(said.stderr, /no upgrade to merge/)
  assert.deepEqual(everything(after), left)

  // Cut short before it had changed anything: nothing is open.
  const nothing = opened(t, (state, made) => {
    interrupted(state, made)
    state.ruleset.bypass_actors = []
  })
  const unchanged = everything(nothing)
  assert.doesNotMatch(rehearse(nothing.fork).stdout, /cut short/)
  assert.deepEqual(everything(nothing), unchanged)
})

test('the check that waited says on the commit that it is merged, and links to where', (t) => {
  const made = opened(t)
  const head = git(made.origin, 'rev-parse', made.result.branch)
  assert.equal(mergeUpgrade(made.fork).settles, true)
  assert.deepEqual(made.github().statuses, { [head]: { state: 'success', context: UPGRADE_CHECK, description: 'Merged #12, as it was checked', target_url: 'https://github.com/acme/org/pull/12' } })
  assert.equal(git(made.origin, 'rev-parse', 'main'), head)

  // It is merged whether or not that can be said.
  const refused = opened(t, (state) => { state.refuseStatus = true })
  const said = spawnSync('node', [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'upgrade', '--merge'], { cwd: refused.fork, encoding: 'utf8' })
  assert.deepEqual([said.status, said.stderr], [0, ''])
  assert.match(said.stdout, /^Merged #12: main of acme\/org is on v26\.09\.01-alpha\.1\.\n[^]*could not be told/)
  refused.asBefore()

  // One that failed cannot be told anything, and is not.
  const old = opened(t, (state) => { state.pulls[0].statusCheckRollup = FAILS })
  assert.equal(mergeUpgrade(old.fork).settles, undefined)
  assert.equal(old.github().statuses, undefined)
})

test('an upgrade is told by what it brings, whatever its branch is called', (t) => {
  const renamed = opened(t, (state, { origin }) => {
    git(origin, 'branch', '-m', state.pulls[0].headRefName, 'take-core')
    state.pulls[0].headRefName = 'take-core'
  })
  const { number, tag, branch } = mergeUpgrade(renamed.fork)
  assert.deepEqual([number, tag, branch], [12, 'v26.09.01-alpha.1', 'take-core'])
  renamed.asBefore()

  // Others are open besides: one of the fork's own, and work that was started on top of the upgrade.
  const among = opened(t, (state, { fork, origin }) => {
    git(fork, 'switch', '-q', '-c', 'on-top')
    commit(fork, { more: 'yes\n' }, 'More')
    git(fork, 'push', '-q', 'origin', 'on-top')
    git(origin, 'branch', 'a-feature', 'main')
    state.pulls.push({ ...state.pulls[0], number: 13, headRefName: 'on-top' }, { ...state.pulls[0], number: 14, headRefName: 'a-feature' })
  })
  assert.equal(mergeUpgrade(among.fork, { dryRun: true }).number, 12)
  // With no name to go by, it is not for this to choose.
  writeFileSync(process.env.FAKE_GH, JSON.stringify({ ...among.github(), pulls: among.github().pulls.map((pull) => (pull.number === 12 ? { ...pull, headRefName: 'on-top' } : pull)) }))
  assert.throws(() => mergeUpgrade(among.fork, { dryRun: true }), /more than one upgrade open[^]*#12 {2}on-top\n {2}#13 {2}on-top/)
})

test('every commit main gets says that it is merged, and not only the last', (t) => {
  let first
  const made = opened(t, (state, { fork, origin }) => {
    const branch = state.pulls[0].headRefName
    first = git(fork, 'rev-parse', branch)
    commit(fork, { more: 'yes\n' }, 'And this, on top of it')
    git(fork, 'push', '-q', 'origin', branch)
    // The upgrade was checked before that was there, and a commit of upstream's by nobody here.
    state.statuses = { [first]: { state: 'pending', context: UPGRADE_CHECK }, [git(origin, 'rev-parse', `${first}^2`)]: { state: 'pending', context: UPGRADE_CHECK } }
  })
  assert.equal(mergeUpgrade(made.fork).settles, true)
  const { statuses } = made.github()
  assert.deepEqual([statuses[first].state, statuses[git(made.origin, 'rev-parse', 'main')].state], ['success', 'success'])
  assert.equal(statuses[git(made.origin, 'rev-parse', `${first}^2`)].state, 'pending')
  assert.equal(made.github().log.filter((line) => line === 'status success').length, 2)
})

test('auto-merge is turned off before anybody is let past the rules', (t) => {
  const on = (state) => { state.pulls[0].autoMergeRequest = { mergeMethod: 'SQUASH' } }
  const made = opened(t, on)
  const before = everything(made)
  assert.match(rehearse(made.fork).stdout, /This would:\n {2}- turn off the auto-merge of #12, which would squash it\n {2}- let you/)
  assert.deepEqual(everything(made), before)
  mergeUpgrade(made.fork)
  assert.deepEqual(made.github().log, ['auto-merge off', 'bypass ["User 77 always"]', 'ready', 'pushed', 'bypass []', 'status success'])

  // Where it cannot be, nobody is.
  const stuck = opened(t, (state) => { on(state); state.refuseAuto = true })
  assert.throws(() => mergeUpgrade(stuck.fork))
  stuck.untouched()
})

/*
 * What it follows: another fork of the same distribution, whose policy it
 * builds on.
 */

/** The land trust, with rules of its own, pinned in the fork as what it follows; and what the trust does from then on. */
const following = ({ base, core, fork, own }, files = {}) => {
  const trust = path.join(base, 'trust')
  git(base, 'clone', '-q', core, trust)
  git(trust, 'switch', '-q', '-C', 'main', 'v26.09.01-alpha.0')
  commit(trust, { 'policies/rules.md': 'Be kind.\n', ...files }, 'Our rules')
  const pin = git(trust, 'rev-parse', 'HEAD')
  mkdirSync(path.join(fork, 'parents/trust'), { recursive: true })
  git(fork, 'update-index', '--add', '--cacheinfo', `160000,${pin},parents/trust`)
  own({
    '.gitmodules': `${GITMODULES}[submodule "parents/trust"]\n\tpath = parents/trust\n\turl = ${trust}\n`,
    'package.json': '{"name":"@acme/core","distribution":{"follows":["parents/trust"]}}',
  }, 'Follow the trust')
  return {
    trust,
    pin,
    takes: (tag) => { git(trust, 'fetch', '-q', '--tags', 'origin'); git(trust, 'merge', '-q', '--no-ff', '-m', `Merge ${tag}`, tag); return git(trust, 'rev-parse', 'HEAD') },
    pinned: (cwd, ref) => git(cwd, 'rev-parse', `${ref}:parents/trust`),
  }
}
const [FIRST, NEXT] = ['v26.09.01-alpha.0', 'v26.09.01-alpha.1']

test('the pin of what it follows goes along, in a commit of its own', (t) => {
  let trust
  const made = opened(t, undefined, { open: false, before: (repositories) => { trust = following(repositories) } })
  const { origin, fork, github } = made
  const main = trust.takes(NEXT)
  const result = upgrade(fork)
  assert.deepEqual(result.follows.map(({ path: at, on, moves, main: to, changed }) => [at, on, moves, to, changed]), [['parents/trust', NEXT, true, main, []]])
  const [merge, follow, ...rest] = messages(origin, `main..${result.branch}`)
  assert.match(merge, /^Merge v26\.09\.01-alpha\.1 from .+ \(#12\)$/)
  assert.match(follow, /^Follow .*trust on v26\.09\.01-alpha\.1 \(#12\)$/)
  assert.deepEqual(rest, [])
  assert.deepEqual([trust.pinned(origin, result.branch), trust.pinned(origin, `${result.branch}^`)], [main, trust.pin])
  assert.equal(git(origin, 'diff', '--name-only', `${result.branch}^`, result.branch), 'parents/trust')
  assert.match(github().pulls[0].body, /Follows .*trust on it too/)
  assert.equal(git(fork, 'status', '--porcelain', '--ignore-submodules=all'), '')
  // There is nothing more to do, until there is.
  assert.equal(upgrade(fork).open, true)
  git(fork, 'switch', '-q', 'main')
  assert.deepEqual([upgrade(fork).open, git(fork, 'branch', '--show-current')], [true, 'main'])
})

test('it does not go ahead of what it follows, unless it is told where to', (t) => {
  let trust
  const made = opened(t, undefined, { open: false, before: (repositories) => { trust = following(repositories) } })
  const { origin, fork, github } = made
  commit(trust.trust, { 'apps/page.txt': 'Hello\n' }, 'Our site')
  const before = everything(made)
  for (const dryRun of [true, false]) {
    assert.throws(() => upgrade(fork, { dryRun }), /This follows .*trust, which is on v26\.09\.01-alpha\.0\. Upgrade it to v26\.09\.01-alpha\.1 first[^]*pnpm dist upgrade --to v26\.09\.01-alpha\.1$/)
    assert.deepEqual(everything(made), before)
  }
  const ahead = upgrade(fork, { to: NEXT })
  assert.equal(ahead.pushed, true)
  assert.deepEqual(ahead.follows.map(({ on, moves }) => [on, moves]), [[FIRST, false]])
  assert.equal(trust.pinned(origin, ahead.branch), trust.pin)

  // Once that has it, its pin goes in the same pull request: from the branch, or from anywhere.
  const main = trust.takes(NEXT)
  git(fork, 'switch', '-q', 'main')
  const rest = upgrade(fork)
  assert.deepEqual([rest.open, rest.again, rest.merged, rest.pushed, rest.pullRequest], [undefined, undefined, [], true, 'https://github.com/acme/org/pull/12'])
  assert.deepEqual([trust.pinned(origin, rest.branch), messages(origin, `main..${rest.branch}`).length, github().pulls.length], [main, 2, 1])
})

test('what changed in its policies is not brought in under the name of an upgrade', () => {
  const made = setup()
  const { base, fork, origin, release } = made
  const law = path.join(base, 'law')
  git(base, 'init', '-q', '-b', 'main', law)
  commit(law, { 'policies/law.md': 'One.\n' }, 'The law')
  const trust = following(made, { 'package.json': '{"name":"@acme/core","distribution":{"follows":["parents/law"]}}' })
  // What the release changes there is the release's.
  release(NEXT, { version: '2\n', 'policies/readme.md': 'As the distribution has it\n' })
  trust.takes(NEXT)
  assert.deepEqual(upgrade(fork, { dryRun: true }).follows.map(({ moves, changed }) => [moves, changed]), [[true, []]])
  // Nor is anything but its rules of any account here.
  commit(trust.trust, { 'apps/page.txt': 'Hello\n' }, 'Our site')
  assert.equal(upgrade(fork, { dryRun: true }).follows[0].moves, true)

  commit(trust.trust, { 'policies/rules.md': 'Be kind, and on time.\n' }, 'On time')
  mkdirSync(path.join(trust.trust, 'parents/law'), { recursive: true })
  git(trust.trust, 'update-index', '--add', '--cacheinfo', `160000,${git(law, 'rev-parse', 'HEAD')},parents/law`)
  git(trust.trust, 'commit', '-qm', 'Follow the law')
  const { status, stdout } = spawnSync('node', [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'upgrade'], { cwd: fork, encoding: 'utf8' })
  assert.equal(status, 0)
  assert.match(stdout, /trust has changed its policies since this last followed it:\n {2}parents\/law\n {2}policies\/rules\.md\nparents\/trust is left where it is\.[^]*\n {2}git submodule update --init --remote parents\/trust\n/)
  assert.equal(trust.pinned(origin, `upgrade/${NEXT}`), trust.pin)
  assert.equal(messages(origin, `main..upgrade/${NEXT}`).length, 1)
})

test('one that is no fork of the distribution has nothing to do with its releases', () => {
  const made = setup()
  const { base, fork, origin, own, release } = made
  const law = path.join(base, 'law')
  git(base, 'init', '-q', '-b', 'main', law)
  commit(law, { 'policies/law.md': 'One.\n' }, 'The law')
  const pin = git(law, 'rev-parse', 'HEAD')
  commit(law, { 'policies/law.md': 'Two.\n' }, 'Amended')
  mkdirSync(path.join(fork, 'parents/law'), { recursive: true })
  git(fork, 'update-index', '--add', '--cacheinfo', `160000,${pin},parents/law`)
  own({ '.gitmodules': `${GITMODULES}[submodule "law"]\n\tpath = parents/law\n\turl = ${law}\n`, 'package.json': '{"name":"@acme/core","distribution":{"follows":["parents/law/"]}}' })
  release(NEXT, { version: '2\n' })
  const result = upgrade(fork)
  assert.deepEqual([result.pushed, result.follows], [true, []])
  assert.equal(git(origin, 'rev-parse', `${result.branch}:parents/law`), pin)
})

test('made again from where main is now, it follows what is there now, and keeps the rest', (t) => {
  let trust
  const made = opened(t, undefined, { open: false, before: (repositories) => { trust = following(repositories) } })
  const { base, origin, fork } = made
  trust.takes(NEXT)
  const { branch } = upgrade(fork)
  commit(fork, { fixed: 'yes\n' }, 'Put right')
  git(fork, 'push', '-q', 'origin', branch)
  others(base, origin, { more: 'ours\n' })
  commit(trust.trust, { 'apps/page.txt': 'Hello\n' }, 'Our site')
  const again = upgrade(fork)
  assert.equal(again.again, true)
  assert.equal(trust.pinned(origin, branch), git(trust.trust, 'rev-parse', 'HEAD'))
  assert.deepEqual(messages(origin, `main..${branch}`).map((message) => message.split(' ')[0]), ['Merge', 'Put', 'Follow'])
  git(origin, 'merge-base', '--is-ancestor', 'main', branch)
})

test('stopped at signing that it follows, it goes on from there', (t) => {
  let trust
  const made = opened(t, undefined, { open: false, before: (repositories) => { trust = following(repositories) } })
  const { base, origin, fork, github } = made
  const main = trust.takes(NEXT)
  // The first is signed, and the second is not.
  const program = path.join(base, 'gpg')
  const count = path.join(base, 'signed')
  writeFileSync(program, `#!/bin/sh\ncat > /dev/null\n[ "$(wc -l < '${count}' 2> /dev/null || echo 0)" -eq 1 ] && { echo again >> '${count}'; exit 1; }\necho one >> '${count}'\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n'\nprintf '\\n[GNUPG:] SIG_CREATED \\n' >&2\n`)
  chmodSync(program, 0o755)
  git(fork, 'config', 'gpg.program', program)
  signs(t)
  assert.throws(() => upgrade(fork), /Could not commit that this follows .*trust on v26\.09\.01-alpha\.1:[^]*run this again/)
  assert.equal(git(fork, 'status', '--porcelain', '--ignore-submodules=all'), '')
  const result = upgrade(fork)
  assert.deepEqual([result.pushed, result.merged, trust.pinned(origin, result.branch), github().pulls.length], [true, [], main, 1])
  assert.deepEqual(messages(origin, `main..${result.branch}`).map((message) => message.split(' ')[0]), ['Merge', 'Follow'])
})

/*
 * The check itself: the script of the job, as a runner runs it.
 */

/** What the job does with a pull request of `head`, called `name`, in the fork that `opened` made. */
const checked = ({ base, core, origin, fork, github, set }, head, { name = 'a-branch', readable = true } = {}) => {
  const [, job] = verifyWorkflow({ submodules: true })['.github/workflows/verify.yml'].split('\n  upgrade:\n')
  const [, script] = job.split('\n        run: |\n')
  const lines = script.split('\n')
  const end = lines.findIndex((line) => line !== '' && !line.startsWith('          '))
  const runner = mkdtempSync(path.join(base, 'runner-'))
  git(origin, 'config', 'uploadpack.allowFilter', 'true')
  git(core, 'config', 'uploadpack.allowFilter', 'true')
  git(base, 'clone', '-q', '--filter=blob:none', `file://${origin}`, runner)
  const sha = git(fork, 'rev-parse', head)
  // As actions/checkout has it, wherever that commit came from.
  git(runner, 'fetch', '-q', `file://${fork}`, sha)
  set({ parent: 'acme/core' })
  const { status, stdout, stderr } = spawnSync('bash', ['-e', '-c', (end < 0 ? lines : lines.slice(0, end)).map((line) => line.slice(10)).join('\n')], {
    cwd: runner,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: 'acme/org', GITHUB_BASE_REF: 'main', GITHUB_HEAD_REF: name, HEAD: sha, GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_3: `url.file://${readable ? core : path.join(base, 'nowhere')}.insteadOf`, GIT_CONFIG_VALUE_3: 'https://github.com/acme/core.git',
    },
  })
  return { status, says: stdout, stderr, posted: github().statuses?.[sha] }
}

test('the check has an upgrade wait, and passes anything else, by what it brings', (t) => {
  const made = opened(t, undefined, { open: false })
  const { core, fork } = made
  git(fork, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  const waits = { state: 'pending', context: UPGRADE_CHECK, description: 'Merge it with: pnpm dist upgrade --merge' }

  // The fork's own, even by the name of an upgrade.
  git(fork, 'switch', '-q', '-c', 'own')
  commit(fork, { more: 'yes\n' }, 'More of our own')
  const ordinary = checked(made, 'own', { name: 'upgrade/not-one' })
  assert.deepEqual([ordinary.status, ordinary.posted, ordinary.stderr], [0, undefined, ''])
  assert.match(ordinary.says, /can be merged like any other/)

  // An upgrade, by any name.
  git(fork, 'switch', '-q', 'main')
  const { branch } = upgrade(fork)
  const one = checked(made, branch)
  assert.deepEqual([one.status, one.posted, one.stderr], [0, waits, ''])

  // What upstream has not released yet, as GitHub's own “Sync fork” would bring it; with something of the fork's own on top.
  commit(core, { version: 'unreleased\n' }, 'Work since')
  git(fork, 'switch', '-q', '-c', 'sync', 'main')
  git(fork, 'fetch', '-q', 'upstream')
  git(fork, 'merge', '-q', '-m', 'Sync', 'upstream/main')
  commit(fork, { more: 'yes\n' }, 'And this')
  assert.deepEqual(checked(made, 'sync').posted, waits)

  // Once main has it, what is made from there is the fork's own again.
  git(fork, 'switch', '-q', '-c', 'later', branch)
  commit(fork, { more: 'later\n' }, 'Later')
  git(made.origin, 'fetch', '-q', fork, `+${branch}:main`)
  assert.equal(checked(made, 'later').posted, undefined)
})

test('the check goes by the name where upstream cannot be read, and fails where it cannot say that it waits', (t) => {
  const made = opened(t, undefined, { open: false })
  const { fork } = made
  git(fork, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  const { branch } = upgrade(fork)
  const unreadable = checked(made, branch, { name: branch, readable: false })
  assert.deepEqual([unreadable.status, unreadable.posted?.state], [0, 'pending'])
  assert.match(unreadable.says, /::warning::Could not read acme\/core/)

  made.set({ statuses: {}, refuseStatus: true })
  const refused = checked(made, branch)
  assert.deepEqual([refused.status, refused.posted], [1, undefined])
  assert.match(refused.says, /::error title=Do not squash this::.*pnpm dist upgrade --merge/)
  assert.equal(checked(made, 'main', { readable: false }).status, 0)
})

test('a check counts by its latest run, and the one an upgrade waits for never does', () => {
  const run = (name, conclusion, startedAt) => ({ name, status: 'COMPLETED', conclusion, startedAt })
  assert.deepEqual(unpassed([run('a', 'FAILURE', '2026-01-01T00:00:00Z'), run('a', 'SUCCESS', '2026-01-02T00:00:00Z'), run(UPGRADE_CHECK, 'FAILURE', '')]), { failed: [], pending: [] })
  assert.deepEqual(unpassed([{ context: UPGRADE_CHECK, state: 'PENDING' }]), { failed: [], pending: [] })
  assert.deepEqual(unpassed([{ context: 'Vercel', state: 'PENDING' }, { context: 'Other', state: 'ERROR' }, run('b', 'CANCELLED', '')]), { failed: ['Other', 'b'], pending: ['Vercel'] })
})
