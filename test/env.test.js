import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { deploymentAt, distributionDeployments, envApp, missing, requirementsFor } from '../dist/env.js'
import { applyRotation, applySetup, assertTies, planCatchUp, planRotation, planSetup, remotesOf } from '../dist/env-vercel.js'
import { pointerVariable, secretsOf, secretValues } from '../dist/secrets.js'
import { rotationWorkflow } from '../dist/workflows.js'

process.env.GIT_CONFIG_COUNT = '1'
process.env.GIT_CONFIG_KEY_0 = 'commit.gpgsign'
process.env.GIT_CONFIG_VALUE_0 = 'false'
process.env.GIT_AUTHOR_NAME = 'test'
process.env.GIT_AUTHOR_EMAIL = 'test@example.invalid'
process.env.GIT_COMMITTER_NAME = 'test'
process.env.GIT_COMMITTER_EMAIL = 'test@example.invalid'

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const json = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'ignore' })

/** An identity service, and an app that signs in with it — as id and members are. */
const ID = {
  name: '@acme/id',
  fairgarden: {
    migrations: { directory: 'drizzle', table: 'aid_migrations', lock: 1, database: ['ACME_ID_DATABASE_URL', 'DATABASE_URL'] },
    env: {
      ACME_ID_SMTP_URL: {
        description: 'Sends sign-in codes.',
        required: 'deployed',
        sensitive: true,
        example: 'smtps://user:password@smtp.example.com:465',
        unless: ['ACME_ID_MOCK_EMAIL'],
      },
    },
  },
}
const MEMBERS = {
  name: '@acme/members',
  fairgarden: {
    idClient: { clientId: 'members', name: 'Members', claims: 'membership' },
    env: {
      ACME_MEMBERS_SECRET: { description: 'Encrypts sessions.', required: 'deployed', generate: 'secret', rotate: true },
      ACME_MEMBERS_ID_URL: { description: 'The issuer.', required: 'deployed', unlessMounted: '@acme/id' },
      ACME_MEMBERS_CLIENT_SECRET: {
        description: 'Signs in to id.',
        required: 'deployed',
        generate: 'secret',
        rotate: true,
        sameAs: 'ACME_ID_SERVICE_MEMBERS_SECRET',
        unlessMounted: '@acme/id',
      },
      ACME_ID_SERVICE_MEMBERS_SECRET: {
        description: 'What id knows members by.',
        deployment: '@acme/id',
        required: 'deployed',
        generate: 'secret',
        rotate: true,
        verifies: true,
      },
      ACME_ID_SERVICE_MEMBERS_CLAIMS: {
        description: 'What members answers for.',
        deployment: '@acme/id',
        required: 'deployed',
        value: 'membership',
        unlessMounted: '@acme/id',
      },
    },
  },
}

/** What makes a package a monolith, as the scaffold writes it. */
const MONOLITH_CONFIG = "import { withMonolith } from '@fairgarden/monolith'\nexport default withMonolith({})\n"

/** An app checked out as a submodule would be: a repository of its own. */
const checkout = (dir, manifest) => {
  mkdirSync(dir, { recursive: true })
  json(path.join(dir, 'package.json'), manifest)
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])
}

/** A distribution shipping id and members, deployed as a monolith or as two projects. */
const distribution = ({ monolith }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'env-'))
  checkout(path.join(root, 'apps', 'id'), ID)
  checkout(path.join(root, 'apps', 'members'), MEMBERS)
  writeFileSync(
    path.join(root, '.gitmodules'),
    ['id', 'members'].map((app) => `[submodule "apps/${app}"]\n\tpath = apps/${app}\n\turl = https://example.invalid/${app}.git\n`).join('')
  )
  const projects = monolith ? { 'apps/monolith': 'acme-core' } : { 'apps/id': 'acme-id', 'apps/members': 'acme-members' }
  json(path.join(root, 'package.json'), { name: '@acme/core', distribution: { vercel: { projects } } })
  if (monolith) {
    const dir = path.join(root, 'apps', 'monolith')
    mkdirSync(path.join(dir, 'node_modules', '@acme'), { recursive: true })
    json(path.join(dir, 'package.json'), { name: '@acme/core-monolith', dependencies: { '@acme/id': '*', '@acme/members': '*' } })
    writeFileSync(path.join(dir, 'next.config.ts'), MONOLITH_CONFIG)
    for (const app of ['id', 'members']) symlinkSync(path.join(root, 'apps', app), path.join(dir, 'node_modules', '@acme', app), 'dir')
  }
  return root
}

/**
 * A stand-in for Vercel's REST API, served from this process: projects'
 * variables by environment, and every call it was given in a log. Like Vercel,
 * it never shows a sensitive value, lists an encrypted one as its ciphertext,
 * and says when each variable was set; `policy: 'sensitive'` stores everything
 * sensitive, as a team policy does, and `'readable'` nothing. `env` is what
 * points fg-dist at it.
 */
const fakeVercel = async (projects = {}, { policy } = {}) => {
  const state = { projects: structuredClone(projects), policy, clock: 1, log: [], deployed: {}, redeploys: {}, teams: [] }
  const cipher = (value) => 'eyJ2IjoidjIi' + Buffer.from(value).toString('base64url').padEnd(960, 'x')
  const project = (name) => (state.projects[name] ??= {})
  const reply = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = text ? JSON.parse(text) : undefined
    const url = new URL(request.url, 'http://fake')
    state.teams.push(url.searchParams.get('teamId') ?? url.searchParams.get('slug'))
    if (request.headers.authorization !== 'Bearer test-token') return reply(response, 403, { error: { message: 'Not authorized' } })
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const [version, kind, name, sub, id] = parts
    if (kind === 'projects' && sub === 'env' && request.method === 'GET') {
      state.log.push(`env list ${name}`)
      const envs = Object.entries(project(name)).flatMap(([key, targets]) =>
        Object.entries(targets).map(([environment, record]) => ({
          id: `${key}:${environment}`,
          key,
          value: record.sensitive ? undefined : record.plain ? record.value : cipher(record.value),
          type: record.sensitive ? 'sensitive' : record.plain ? 'plain' : 'encrypted',
          target: record.shared ?? [environment],
          updatedAt: record.updatedAt,
        }))
      )
      return reply(response, 200, { envs })
    }
    if (kind === 'projects' && sub === 'env' && request.method === 'POST') {
      const [environment] = body.target
      state.log.push(`env add ${body.key} ${environment} ${name}`)
      const variable = (project(name)[body.key] ??= {})
      if (variable[environment]) return reply(response, 400, { error: { message: 'exists' } })
      const sensitive =
        state.policy !== 'readable' && ((state.policy === 'sensitive' && environment !== 'development') || body.type === 'sensitive')
      variable[environment] = { value: body.value, sensitive, updatedAt: state.clock++ }
      return reply(response, 201, { created: { id: `${body.key}:${environment}` } })
    }
    if (kind === 'projects' && sub === 'env' && (request.method === 'PATCH' || request.method === 'DELETE')) {
      const [key, environment] = id.split(':')
      const variable = project(name)[key]
      if (!variable?.[environment]) return reply(response, 404, { error: { message: 'missing' } })
      if (request.method === 'DELETE') {
        state.log.push(`env remove ${key} ${environment} ${name}`)
        delete variable[environment]
        return reply(response, 200, {})
      }
      state.log.push(`env update ${key} ${environment} ${name}`)
      // Like Vercel: an update keeps what it was unless told it is sensitive now.
      const sensitive =
        (state.policy === 'sensitive' && environment !== 'development') || body.type === 'sensitive' || variable[environment].sensitive
      variable[environment] = { value: body.value, sensitive, updatedAt: state.clock++ }
      return reply(response, 200, {})
    }
    if (kind === 'projects' && request.method === 'GET') {
      return reply(response, 200, { targets: state.deployed[name] === undefined ? {} : { production: { id: `dpl_${name}` } } })
    }
    if (kind === 'deployments' && request.method === 'POST') {
      state.log.push(`redeploy ${body.deploymentId}`)
      const of = body.deploymentId.slice(4)
      const made = `dpl_made_${state.clock}`
      if (state.failing === of) {
        state.redeploys[made] = { readyState: 'ERROR' }
      } else {
        state.deployed[of] = state.clock++
        state.redeploys[made] = { readyState: 'READY', url: `${made}.vercel.app` }
      }
      return reply(response, 200, { id: made, readyState: 'QUEUED' })
    }
    if (kind === 'deployments' && request.method === 'GET') {
      if (state.redeploys[name]) return reply(response, 200, { id: name, ...state.redeploys[name] })
      return reply(response, 200, { createdAt: state.deployed[name.slice(4)] })
    }
    reply(response, 400, { error: { message: `unexpected: ${request.method} ${url.pathname}` } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  // Answering only while a test waits on the CLI: never what keeps the process up.
  server.unref()
  const read = () => structuredClone(state)
  const environmentOf = (name, environment) =>
    Object.fromEntries(
      Object.entries(state.projects[name] ?? {}).flatMap(([variable, targets]) =>
        targets[environment] ? [[variable, targets[environment].value]] : []
      )
    )
  return {
    env: {
      VERCEL_API_URL: `http://127.0.0.1:${server.address().port}`,
      VERCEL_TOKEN: 'test-token',
      FG_VERCEL_POLL_MS: '10',
    },
    read,
    /** Production made now, with the variables as they are, in every project or these. */
    deploy: (...only) => {
      for (const name of only.length > 0 ? only : Object.keys(state.projects)) state.deployed[name] = state.clock++
    },
    /** A project whose redeploys fail, or none. */
    failing: (name) => (state.failing = name),
    // What the test can see and the tool never can.
    value: (name, key, environment = 'production') => structuredClone(state.projects[name]?.[key]?.[environment]),
    /** A secret's values as the app reads it, the one in use first. */
    secret: (name, key, environment = 'production') => secretValues(key, environmentOf(name, environment)),
    /** And by what each is for. */
    secrets: (name, key, environment = 'production') => secretsOf(key, environmentOf(name, environment)),
    /** What a deployment made now would be given, to look at once it has been superseded. */
    deployment: (name, environment = 'production') => environmentOf(name, environment),
  }
}

const fgDist = async (cwd, args, env) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    })
    return { status: 0, stdout, stderr }
  } catch (error) {
    return { status: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

describe('what a deployment needs', () => {
  test("a monolith needs what its apps do, less what they work out from being mounted together", () => {
    const root = distribution({ monolith: true })
    const needed = requirementsFor(deploymentAt(path.join(root, 'apps', 'monolith')), 'production')
    assert.deepEqual(
      needed.map((requirement) => requirement.variable),
      ['ACME_ID_SMTP_URL', 'ACME_MEMBERS_SECRET', 'ACME_ID_SERVICE_MEMBERS_SECRET', 'ACME_ID_DATABASE_URL']
    )
  })

  test('finds a monolith\'s apps from a relative path too', () => {
    const root = distribution({ monolith: true })
    const relative = path.relative(process.cwd(), path.join(root, 'apps', 'monolith'))
    assert.deepEqual(deploymentAt(relative).apps.map((app) => app.name), ['@acme/id', '@acme/members'])
  })

  test('a monolith declaring some of its own still needs everything its apps do', () => {
    const root = distribution({ monolith: true })
    const dir = path.join(root, 'apps', 'monolith')
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    manifest.fairgarden = { env: { ACME_ANALYTICS_ID: { description: 'Counts visits.', required: 'deployed' } } }
    json(path.join(dir, 'package.json'), manifest)
    const deployment = deploymentAt(dir)
    assert.deepEqual(deployment.apps.map((app) => app.name), ['@acme/core-monolith', '@acme/id', '@acme/members'])
    assert.ok(requirementsFor(deployment, 'production').some((requirement) => requirement.variable === 'ACME_MEMBERS_SECRET'))
  })

  test('an app needs nothing an app it only depends on declares', () => {
    const root = distribution({ monolith: false })
    const site = path.join(root, 'apps', 'site')
    mkdirSync(path.join(site, 'node_modules', '@acme'), { recursive: true })
    json(path.join(site, 'package.json'), { name: '@acme/site', dependencies: { '@acme/members': '*' } })
    symlinkSync(path.join(root, 'apps', 'members'), path.join(site, 'node_modules', '@acme', 'members'), 'dir')
    assert.deepEqual(deploymentAt(site).apps, [])
  })

  test('deploys apart when apps/monolith composes nothing', () => {
    const root = distribution({ monolith: true })
    rmSync(path.join(root, 'apps', 'monolith', 'next.config.ts'))
    assert.deepEqual(distributionDeployments(root).map((deployment) => deployment.name), ['@acme/id', '@acme/members'])
  })

  test('will not guess what a module not checked out needs', () => {
    const root = distribution({ monolith: false })
    rmSync(path.join(root, 'apps', 'members'), { recursive: true })
    mkdirSync(path.join(root, 'apps', 'members'))
    assert.throws(() => distributionDeployments(root), /not checked out[\s\S]*apps\/members[\s\S]*git submodule update --init/)
  })

  test('apart, each needs its own, and id what members says id needs to know about it', () => {
    const root = distribution({ monolith: false })
    const id = envApp(path.join(root, 'apps', 'id'))
    const members = envApp(path.join(root, 'apps', 'members'))
    const alone = (app, peer) => requirementsFor({ name: app.name, root: app.root, apps: [app] }, 'production', [peer])
    assert.deepEqual(alone(id, members).map((each) => each.variable), [
      'ACME_ID_SMTP_URL',
      'ACME_ID_SERVICE_MEMBERS_SECRET',
      'ACME_ID_SERVICE_MEMBERS_CLAIMS',
      'ACME_ID_DATABASE_URL',
    ])
    assert.deepEqual(alone(members, id).map((each) => each.variable), [
      'ACME_MEMBERS_SECRET',
      'ACME_MEMBERS_ID_URL',
      'ACME_MEMBERS_CLIENT_SECRET',
    ])
  })

  test('two apps needing one variable excuse it only when both would', () => {
    const smtp = { description: 'Sends mail.', required: 'deployed' }
    const app = (name, declaration) => ({ name, root: '/', env: { SMTP_URL: declaration }, migrations: undefined })
    const mocks = app('@acme/mocks', { ...smtp, unless: ['MOCK_EMAIL'] })
    const sends = app('@acme/sends', smtp)
    const env = { MOCK_EMAIL: 'true' }
    for (const apps of [[mocks, sends], [sends, mocks]]) {
      const needed = requirementsFor({ name: 'mono', root: '/', apps }, 'production')
      assert.deepEqual(missing(needed, env).map((requirement) => requirement.variable), ['SMTP_URL'])
    }
    const both = requirementsFor({ name: 'mono', root: '/', apps: [mocks, app('@acme/also', { ...smtp, unless: ['MOCK_EMAIL'] })] }, 'production')
    assert.deepEqual(missing(both, env), [])
  })

  test('finds an app that exports only an ESM entry, and hides its package.json', () => {
    const root = distribution({ monolith: true })
    const dir = path.join(root, 'apps', 'monolith')
    const esm = path.join(root, 'apps', 'esm')
    mkdirSync(esm)
    json(path.join(esm, 'package.json'), {
      name: '@acme/esm',
      type: 'module',
      exports: { '.': { import: './index.js' } },
      fairgarden: { env: { ACME_ESM_KEY: { description: 'k', required: 'deployed' } } },
    })
    writeFileSync(path.join(esm, 'index.js'), 'export {}\n')
    symlinkSync(esm, path.join(dir, 'node_modules', '@acme', 'esm'), 'dir')
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    manifest.dependencies['@acme/esm'] = '*'
    json(path.join(dir, 'package.json'), manifest)
    assert.ok(deploymentAt(dir).apps.some((app) => app.name === '@acme/esm'))
  })

  test('is met by any of its variables, or excused by what it is not needed alongside', () => {
    const root = distribution({ monolith: true })
    const needed = requirementsFor(deploymentAt(path.join(root, 'apps', 'monolith')), 'production')
    const absent = missing(needed, { DATABASE_URL: 'postgres://', ACME_ID_MOCK_EMAIL: 'true', ACME_MEMBERS_SECRET: 'x' })
    assert.deepEqual(absent.map((requirement) => requirement.variable), ['ACME_ID_SERVICE_MEMBERS_SECRET'])
  })
})

describe('the build', () => {
  test('refuses to deploy without what the apps need, and says exactly what to add', async () => {
    const root = distribution({ monolith: true })
    const result = await fgDist(path.join(root, 'apps', 'monolith'), ['env', 'check', '--build'], {
      VERCEL: '1',
      VERCEL_ENV: 'production',
      DATABASE_URL: 'postgres://db',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /@acme\/core-monolith is missing what a production deployment needs/)
    assert.match(result.stderr, /ACME_ID_SMTP_URL {2}\(@acme\/id\)\n {4}Sends sign-in codes\.\n {4}For example smtps:/)
    assert.match(result.stderr, /ACME_MEMBERS_SECRET {2}\(@acme\/members\)[\s\S]*pnpm dist env setup` makes one/)
    assert.doesNotMatch(result.stderr, /ACME_MEMBERS_ID_URL|DATABASE_URL {2}/)
  })

  test('deploys once it has them, and checks nothing where nothing is deployed', async () => {
    const root = distribution({ monolith: true })
    const env = {
      VERCEL: '1',
      VERCEL_ENV: 'production',
      DATABASE_URL: 'postgres://db',
      ACME_ID_SMTP_URL: 'smtps://mail',
      ACME_MEMBERS_SECRET: 'a',
      ACME_ID_SERVICE_MEMBERS_SECRET: 'b',
    }
    const monolith = path.join(root, 'apps', 'monolith')
    assert.equal((await fgDist(monolith, ['env', 'check', '--build'], env)).status, 0)
    const local = await fgDist(monolith, ['env', 'check', '--build'], {})
    assert.equal(local.status, 0)
    assert.match(local.stdout, /not a Vercel build/)
  })
})

describe('setting up Vercel', () => {
  test('generates the secrets into their first slot, sensitive, and says what it cannot know', async () => {
    const root = distribution({ monolith: false })
    const vercel = await fakeVercel()
    const result = await fgDist(root, ['env', 'setup'], vercel.env)
    assert.equal(result.status, 1, result.stderr)

    const slot = vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET_B')
    assert.equal(slot.sensitive, true)
    assert.ok(slot.value.length >= 40)
    // the pointer is only a letter, and readable
    assert.deepEqual(vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_ROTATION').value, 'B')
    // the one to follow it is there from the start, only to be accepted
    const next = vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET_C')
    assert.equal(next.sensitive, true)
    assert.notEqual(next.value, slot.value)
    // alike in both projects: members signs in with what id checks, now and next
    assert.deepEqual(vercel.secrets('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'), {
      current: slot.value,
      retired: [],
      upcoming: [next.value],
    })
    assert.equal(vercel.value('acme-members', 'ACME_MEMBERS_SECRET_B').sensitive, true)
    assert.equal(vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_CLAIMS').value, 'membership')

    assert.match(result.stderr, /acme-id {2}ACME_ID_SMTP_URL \(production\): nothing to set it to/)
    assert.match(result.stderr, /acme-id {2}ACME_ID_DATABASE_URL \(production\): connect Neon/)
    assert.match(result.stderr, /acme-members {2}ACME_MEMBERS_ID_URL \(production\): nothing to set it to/)
  })

  test('leaves the secrets it set alone when run again, and rotates on to the one it handed out', async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel()
    const production = ['env', 'setup', '--environment', 'production']
    await fgDist(root, production, vercel.env)
    const set = vercel.secret('acme-core', 'ACME_MEMBERS_SECRET')
    assert.equal(set.length, 2)
    // the pointers are listed encrypted, so which slot is in use is told from when each was set
    const again = await fgDist(root, production, vercel.env)
    assert.doesNotMatch(again.stdout, /ACME_MEMBERS_SECRET/)
    assert.deepEqual(vercel.secret('acme-core', 'ACME_MEMBERS_SECRET'), set)

    vercel.deploy()
    const rotated = await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)
    assert.equal(rotated.status, 0, rotated.stderr)
    const { current, retired, upcoming } = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
    assert.equal(current, set[1])
    assert.deepEqual(retired, [set[0]])
    assert.ok(upcoming.length === 1 && !set.includes(upcoming[0]))
  })

  test('sets up production and previews, each with values of its own, unless told one', async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel()
    const result = await fgDist(root, ['env', 'setup'], vercel.env)
    assert.match(result.stderr, /acme-core {2}ACME_ID_SMTP_URL \(preview\): nothing to set it to/)
    const [production] = vercel.secret('acme-core', 'ACME_MEMBERS_SECRET')
    const [preview] = vercel.secret('acme-core', 'ACME_MEMBERS_SECRET', 'preview')
    assert.ok(production && preview && production !== preview)

    const check = await fgDist(root, ['env', 'check'], vercel.env)
    assert.match(check.stderr, /missing what a production deployment needs/)
    assert.match(check.stderr, /missing what a preview deployment needs/)

    const only = await fakeVercel()
    await fgDist(root, ['env', 'setup', '--environment', 'preview'], only.env)
    assert.deepEqual(only.secret('acme-core', 'ACME_MEMBERS_SECRET'), [])
    assert.equal(only.secret('acme-core', 'ACME_MEMBERS_SECRET', 'preview').length, 2)
  })

  test('takes a slot nothing points at for no secret, and repairs it', async () => {
    const root = distribution({ monolith: true })
    // as a setup that stopped between the slot and its pointer leaves it
    const stranded = { 'acme-core': { ACME_MEMBERS_SECRET_B: { production: { value: 'x', sensitive: true, updatedAt: 0 } } } }
    const check = await fgDist(path.join(root, 'apps', 'monolith'), ['env', 'check', '--build'], {
      VERCEL: '1',
      VERCEL_ENV: 'production',
      ACME_MEMBERS_SECRET_B: 'x',
    })
    assert.match(check.stderr, /ACME_MEMBERS_SECRET {2}\(@acme\/members\)/)

    const vercel = await fakeVercel(stranded)
    const setup = await fgDist(root, ['env', 'setup'], vercel.env)
    // unresolved only for what it cannot know, and nothing it tried failed
    assert.doesNotMatch(setup.stderr, /failed/)
    // over the value nothing pointed at, which is not kept as one before it
    const values = vercel.secret('acme-core', 'ACME_MEMBERS_SECRET')
    assert.equal(values.length, 2)
    assert.ok(!values.includes('x'))
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').value, 'B')
  })

  test('fills in a shared secret one side has by moving both to a new one, reading neither', async () => {
    const root = distribution({ monolith: false })
    const vercel = await fakeVercel({
      'acme-id': {
        ACME_ID_SERVICE_MEMBERS_SECRET_A: { production: { value: 'unseen', sensitive: true, updatedAt: 0 } },
        ACME_ID_SERVICE_MEMBERS_ROTATION: { production: { value: 'A', sensitive: false, updatedAt: 0 } },
      },
    })
    await fgDist(root, ['env', 'setup'], vercel.env)
    const { current: fresh, retired, upcoming } = vercel.secrets('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    // id takes the new one and still accepts what it had; members sends the new one
    assert.deepEqual(retired, ['unseen'])
    assert.deepEqual(vercel.secrets('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'), { current: fresh, retired: [], upcoming })
    assert.equal(vercel.value('acme-members', 'ACME_MEMBERS_CLIENT_ROTATION').value, 'B')
  })

  test('leaves a slot of a tied name alone in a project it is not declared for', async () => {
    const root = distribution({ monolith: false })
    const vercel = await fakeVercel({
      'acme-members': { ACME_ID_SERVICE_MEMBERS_SECRET_A: { production: { value: 'stale', sensitive: true, updatedAt: 0 } } },
    })
    await fgDist(root, ['env', 'setup'], vercel.env)
    assert.equal(vercel.value('acme-members', 'ACME_ID_SERVICE_MEMBERS_SECRET_A').value, 'stale')
    assert.equal(vercel.value('acme-members', 'ACME_ID_SERVICE_MEMBERS_ROTATION'), undefined)
    const values = vercel.secret('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    assert.equal(values.length, 2)
    assert.deepEqual(vercel.secret('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'), values)
  })

  test('sets a variable that is there but empty, rather than add it again', async () => {
    const root = distribution({ monolith: false })
    // only a plain variable is listed with its value: an encrypted one, empty or not, is set
    const vercel = await fakeVercel({
      'acme-id': { ACME_ID_SERVICE_MEMBERS_CLAIMS: { production: { value: '', sensitive: false, plain: true, updatedAt: 0 } } },
    })
    const result = await fgDist(root, ['env', 'setup'], vercel.env)
    assert.doesNotMatch(result.stderr, /failed/)
    assert.equal(vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_CLAIMS').value, 'membership')
  })

  test('keeps a secret two projects name alike, untied, apart', async () => {
    const root = distribution({ monolith: false })
    // id names a session key of its own as members does
    const idManifest = path.join(root, 'apps', 'id', 'package.json')
    const id = JSON.parse(readFileSync(idManifest, 'utf8'))
    id.fairgarden.env.ACME_MEMBERS_SECRET = MEMBERS.fairgarden.env.ACME_MEMBERS_SECRET
    json(idManifest, id)
    const set = (value, updatedAt) => ({ production: { value, sensitive: true, updatedAt } })
    const vercel = await fakeVercel({
      'acme-members': { ACME_MEMBERS_SECRET_A: set('members-own', 1), ACME_MEMBERS_ROTATION: set('A', 1) },
    })
    await fgDist(root, ['env', 'setup'], vercel.env)
    // members' is left as it was; id gets one of its own
    assert.deepEqual(vercel.secret('acme-members', 'ACME_MEMBERS_SECRET'), ['members-own'])
    const [idOwn] = vercel.secret('acme-id', 'ACME_MEMBERS_SECRET')
    assert.ok(idOwn && idOwn !== 'members-own')

    vercel.deploy()
    const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
    assert.equal(result.status, 0, result.stderr)
    const [idNow, idBefore] = vercel.secret('acme-id', 'ACME_MEMBERS_SECRET')
    const [membersNow, membersBefore] = vercel.secret('acme-members', 'ACME_MEMBERS_SECRET')
    assert.equal(idBefore, idOwn)
    assert.equal(membersBefore, 'members-own')
    assert.notEqual(idNow, membersNow)
  })

  test('moves a tied secret with its group once, however many of the group were missing', async () => {
    const root = distribution({ monolith: false })
    // members has a slot nothing points at; id has nothing at all
    const vercel = await fakeVercel({
      'acme-members': { ACME_MEMBERS_CLIENT_SECRET_A: { production: { value: 'x', sensitive: true, updatedAt: 0 } } },
    })
    const result = await fgDist(root, ['env', 'setup'], vercel.env)
    assert.doesNotMatch(result.stderr, /failed/)
    const log = vercel.read().log
    assert.equal(log.filter((line) => line.startsWith('env add ACME_MEMBERS_CLIENT_ROTATION production ')).length, 1)
    const [value] = vercel.secret('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    assert.equal(vercel.secret('acme-members', 'ACME_MEMBERS_CLIENT_SECRET')[0], value)
  })

  test('a dry run keeps nothing, not even a project it was told', async () => {
    const root = distribution({ monolith: true })
    const manifest = path.join(root, 'package.json')
    json(manifest, { name: '@acme/core' })
    const before = readFileSync(manifest, 'utf8')
    const vercel = await fakeVercel()
    const saved = Object.fromEntries(Object.keys(vercel.env).map((key) => [key, process.env[key]]))
    Object.assign(process.env, vercel.env)
    try {
      const [remote] = await remotesOf(root, 'production', { project: async () => 'acme-core', save: false })
      assert.equal(remote.target.project, 'acme-core')
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    assert.equal(readFileSync(manifest, 'utf8'), before)
  })
})

describe('what an app may declare', () => {
  const declaring = (env) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'declared-'))
    json(path.join(dir, 'package.json'), { name: '@acme/app', fairgarden: { env } })
    return () => envApp(dir)
  }

  test('is checked, every field, when it is read', () => {
    assert.throws(declaring({ X: { description: 'x', unless: 'OTHER' } }), /"unless" is not a list of variable names/)
    assert.throws(declaring({ X: { description: 'x', generate: 'secert' } }), /"generate" is not "secret"/)
    assert.throws(declaring({ X: { description: 'x', rotated: true } }), /"rotated", which fg-dist does not know/)
    assert.throws(declaring({ X: { description: 'x', deployment: 'Not A Package' } }), /"deployment" is not a package name/)
    assert.throws(declaring({ X: 'a string' }), /not as an object/)
  })

  test('a variable two apps declare for one deployment, they have to declare alike', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'two-'))
    const one = path.join(root, 'one')
    const two = path.join(root, 'two')
    for (const [dir, rotate] of [[one, true], [two, false]]) {
      mkdirSync(dir)
      json(path.join(dir, 'package.json'), {
        name: `@acme/${path.basename(dir)}`,
        fairgarden: { env: { SHARED: { description: 's', required: 'deployed', generate: 'secret', rotate } } },
      })
    }
    const deployment = { name: 'mono', root, apps: [envApp(one), envApp(two)] }
    assert.throws(() => requirementsFor(deployment, 'production'), /@acme\/one and @acme\/two both declare SHARED, but differently \(rotate\)/)
  })

  test('ties a secret only to one declared, and says which side of it checks', () => {
    const app = (env) => ({ name: '@acme/app', root: '/', env, migrations: undefined })
    const secret = { description: 's', generate: 'secret', rotate: true }
    // a typo would set one side and never the other
    assert.throws(() => assertTies([app({ A_KEY: { ...secret, sameAs: 'B_KYE' } })]), /ties A_KEY to B_KYE, which no app declares/)
    assert.throws(
      () => assertTies([app({ A_KEY: { ...secret, sameAs: 'B_KEY' }, B_KEY: { description: 'b', required: 'deployed' } })]),
      /B_KEY, which is not a rotated secret/
    )
    assert.throws(() => assertTies([app({ A_KEY: { ...secret, sameAs: 'B_KEY' }, B_KEY: secret })]), /Mark that one "verifies": true/)
    assert.doesNotThrow(() => assertTies([app({ A_KEY: { ...secret, sameAs: 'B_KEY' }, B_KEY: { ...secret, verifies: true } })]))
  })

  test('ties only rotated secrets together, which are made once for every side', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'declared-'))
    json(path.join(dir, 'package.json'), {
      name: '@acme/app',
      fairgarden: { env: { A_KEY: { description: 'x', generate: 'secret', sameAs: 'B_KEY' } } },
    })
    assert.throws(() => envApp(dir), /"sameAs" ties rotated secrets, and this is not one/)
  })
})

describe('rotating', () => {
  const setUp = async (monolith, options) => {
    const root = distribution({ monolith })
    const vercel = await fakeVercel({}, options)
    await fgDist(root, ['env', 'setup'], vercel.env)
    vercel.deploy()
    vercel.before = vercel.read()
    return { root, vercel }
  }

  test('puts to use only what every deployment serving accepts already, and never reads a secret to do it', async () => {
    const { root, vercel } = await setUp(false)
    const before = vercel.secrets('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    // what is serving as the rotation goes out, and for as long as it takes to
    const serving = { id: vercel.deployment('acme-id'), members: vercel.deployment('acme-members') }
    const result = await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)
    assert.equal(result.status, 0, result.stderr)

    const after = vercel.secrets('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    assert.equal(after.current, before.upcoming[0])
    assert.deepEqual(after.retired, [before.current])
    assert.deepEqual(vercel.secrets('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'), after)
    // either side, from before or after, accepts what either side sends
    const checks = (env) => secretValues('ACME_ID_SERVICE_MEMBERS_SECRET', env)
    const sends = (env) => secretsOf('ACME_MEMBERS_CLIENT_SECRET', env).current
    for (const id of [serving.id, vercel.deployment('acme-id')]) {
      for (const members of [serving.members, vercel.deployment('acme-members')]) assert.ok(checks(id).includes(sends(members)))
    }

    // the pointer moved, and the next value went where the one before last was, sensitive
    assert.equal(vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_ROTATION').value, 'C')
    assert.equal(vercel.value('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET_A').sensitive, true)
    const log = vercel.read().log.slice(vercel.before.log.length)
    const at = (entry) => log.findIndex((line) => line.startsWith(entry))
    assert.ok(at('env update ACME_ID_SERVICE_MEMBERS_ROTATION') < at('env add ACME_ID_SERVICE_MEMBERS_SECRET_A'))
    // with no order to keep to, one redeploy each
    assert.deepEqual(log.filter((line) => line.startsWith('redeploy ')).sort(), ['redeploy dpl_acme-id', 'redeploy dpl_acme-members'])
  })

  test('keeps the one before and the one after, month by month, and drops the rest', async () => {
    const { root, vercel } = await setUp(true)
    let last = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
    for (const slot of ['C', 'A', 'B', 'C']) {
      assert.equal((await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)).status, 0)
      const now = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
      assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').value, slot)
      assert.equal(now.current, last.upcoming[0])
      assert.deepEqual(now.retired, [last.current])
      assert.equal(now.upcoming.length, 1)
      assert.ok(![last.current, ...last.retired, ...last.upcoming].includes(now.upcoming[0]))
      last = now
    }
  })

  test('leaves nothing accepted that leaked, the next value included, after three', async () => {
    const { root, vercel } = await setUp(true)
    const leaked = vercel.secret('acme-core', 'ACME_MEMBERS_SECRET')
    const rotate = async () => {
      assert.equal((await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)).status, 0)
      return vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
    }
    assert.ok(leaked.includes((await rotate()).current))
    assert.ok(!leaked.includes((await rotate()).current))
    const { current, retired, upcoming } = await rotate()
    for (const value of [current, ...retired, ...upcoming]) assert.ok(!leaked.includes(value))
  })

  test('tells where it has got to from when each was set, where a team policy hides even the pointer', async () => {
    const { root, vercel } = await setUp(true, { policy: 'sensitive' })
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').sensitive, true)
    for (const expected of ['C', 'A', 'B', 'C']) {
      const result = await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').value, expected)
      assert.equal(vercel.secret('acme-core', 'ACME_MEMBERS_SECRET').length, 3)
    }
  })

  const set = (value, updatedAt, sensitive = true) => ({ production: { value, sensitive, updatedAt } })

  for (const [from, other, to, after] of [
    ['A', 'B', 'B', 'C'],
    ['B', 'A', 'C', 'A'],
  ]) {
    test(`makes the value it moves to where none is waiting, as for a secret with two slots, at ${from}`, async () => {
      const root = distribution({ monolith: true })
      const vercel = await fakeVercel({
        'acme-core': {
          [`ACME_MEMBERS_SECRET_${from}`]: set('now', 2),
          [`ACME_MEMBERS_SECRET_${other}`]: set('before', 1),
          ACME_MEMBERS_ROTATION: set(from, 3),
        },
      })
      // after what is above, whatever its clock says
      while (vercel.read().clock < 5) vercel.deploy()
      const start = vercel.read().log.length
      const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
      assert.equal(result.status, 0, result.stderr)
      const verb = (slot) => (slot === 'C' ? 'add' : 'update')
      assert.deepEqual(vercel.read().log.slice(start).filter((line) => !line.startsWith('env list')), [
        `env ${verb(to)} ACME_MEMBERS_SECRET_${to} production acme-core`,
        'env update ACME_MEMBERS_ROTATION production acme-core',
        `env ${verb(after)} ACME_MEMBERS_SECRET_${after} production acme-core`,
        'redeploy dpl_acme-core',
      ])
      const { current, retired, upcoming } = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
      assert.deepEqual(retired, ['now'])
      assert.ok(upcoming.length === 1 && !['now', 'before', current].includes(upcoming[0]))
    })
  }

  test('has what checks a shared secret take a value nobody was handed before anything sends it', async () => {
    const root = distribution({ monolith: false })
    const vercel = await fakeVercel({
      'acme-id': { ACME_ID_SERVICE_MEMBERS_SECRET_A: set('now', 1), ACME_ID_SERVICE_MEMBERS_ROTATION: set('A', 2) },
      'acme-members': { ACME_MEMBERS_CLIENT_SECRET_A: set('now', 1), ACME_MEMBERS_CLIENT_ROTATION: set('A', 2) },
    })
    while (vercel.read().clock < 5) vercel.deploy()
    const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_ID_SERVICE_MEMBERS_SECRET'], vercel.env)
    assert.equal(result.status, 0, result.stderr)
    const { log } = vercel.read()
    const at = (entry) => log.findIndex((line) => line.startsWith(entry))
    assert.ok(at('env add ACME_ID_SERVICE_MEMBERS_SECRET_B') < at('redeploy dpl_acme-id'))
    assert.ok(at('redeploy dpl_acme-id') < at('env add ACME_MEMBERS_CLIENT_SECRET_B'))
    assert.ok(at('env add ACME_MEMBERS_CLIENT_SECRET_B') < at('redeploy dpl_acme-members'))
  })

  test('finishes one that stopped at any point, without using what is not out there or losing what is', async () => {
    const start = { ACME_MEMBERS_SECRET_A: set('before', 1), ACME_MEMBERS_SECRET_B: set('now', 2), ACME_MEMBERS_SECRET_C: set('next', 4), ACME_MEMBERS_ROTATION: set('B', 3) }
    // stopped after the pointer moved, before the one after was handed out
    const stopped = { ...start, ACME_MEMBERS_ROTATION: set('C', 5) }
    for (const policy of [undefined, 'sensitive']) {
      const root = distribution({ monolith: true })
      const vercel = await fakeVercel({ 'acme-core': stopped }, { policy })
      const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
      assert.equal(result.status, 0, result.stderr)
      const { current, retired, upcoming } = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
      assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').value, 'A')
      assert.deepEqual(retired, ['next'])
      assert.ok(![...retired, 'now', 'before'].includes(current) && upcoming.length === 1)
    }
  })

  test('rotates a variable two apps in one deployment declare once', async () => {
    const root = distribution({ monolith: true })
    // members' own session key, declared again by id, alike
    const idManifest = path.join(root, 'apps', 'id', 'package.json')
    const id = JSON.parse(readFileSync(idManifest, 'utf8'))
    id.fairgarden.env.ACME_MEMBERS_SECRET = MEMBERS.fairgarden.env.ACME_MEMBERS_SECRET
    json(idManifest, id)
    const vercel = await fakeVercel()
    await fgDist(root, ['env', 'setup'], vercel.env)
    const result = await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy'], vercel.env)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.match(/ACME_MEMBERS_SECRET {2}rotated/g).length, 1)
  })

  test('makes a slot first set readable sensitive, the moment it is rotated into', async () => {
    const root = distribution({ monolith: true })
    // as an earlier fg-dist left them: readable
    const readable = (value, updatedAt) => ({ production: { value, sensitive: false, updatedAt } })
    const vercel = await fakeVercel({
      'acme-core': {
        ACME_MEMBERS_SECRET_A: readable('now', 2),
        ACME_MEMBERS_SECRET_B: readable('before', 1),
        ACME_MEMBERS_ROTATION: readable('A', 2),
      },
    })
    await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy', 'ACME_MEMBERS_SECRET'], vercel.env)
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_SECRET_B').sensitive, true)
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_ROTATION').value, 'B')
  })

  test('takes a secret set by hand into its slots, keeping it for one rotation', async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel({
      'acme-core': { ACME_MEMBERS_SECRET: { production: { value: 'by-hand', sensitive: true, updatedAt: 0 } } },
    })
    await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy', 'ACME_MEMBERS_SECRET'], vercel.env)
    const first = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
    assert.deepEqual(first.retired, ['by-hand'])
    assert.equal(first.upcoming.length, 1)
    await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy', 'ACME_MEMBERS_SECRET'], vercel.env)
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_SECRET'), undefined)
    assert.ok(!vercel.secret('acme-core', 'ACME_MEMBERS_SECRET').includes('by-hand'))
  })

  test('rotates nothing it is told to that is not a rotated secret', async () => {
    const { root, vercel } = await setUp(true)
    const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRETS'], vercel.env)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Nothing declares ACME_MEMBERS_SECRETS as a rotated secret\. What is: ACME_MEMBERS_SECRET,/)
    assert.deepEqual(vercel.read().projects, vercel.before.projects)
  })

  test('gives both sides the same values whichever declares the tie', async () => {
    const root = distribution({ monolith: false })
    // the same secret, tied from the side that checks it instead
    const manifest = path.join(root, 'apps', 'members', 'package.json')
    const members = JSON.parse(readFileSync(manifest, 'utf8'))
    delete members.fairgarden.env.ACME_MEMBERS_CLIENT_SECRET.sameAs
    members.fairgarden.env.ACME_ID_SERVICE_MEMBERS_SECRET.sameAs = 'ACME_MEMBERS_CLIENT_SECRET'
    json(manifest, members)
    const vercel = await fakeVercel()
    await fgDist(root, ['env', 'setup'], vercel.env)
    vercel.deploy()
    assert.equal((await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)).status, 0)
    assert.deepEqual(
      vercel.secrets('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'),
      vercel.secrets('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    )
  })

  test('finishes a rotation that stopped between the sides without overwriting what is still sent', async () => {
    const root = distribution({ monolith: false })
    // id took a new value into B and was redeployed; members never got it, and still sends A
    const vercel = await fakeVercel({
      'acme-id': {
        ACME_ID_SERVICE_MEMBERS_SECRET_A: set('sent', 1),
        ACME_ID_SERVICE_MEMBERS_SECRET_B: set('unsent', 3),
        ACME_ID_SERVICE_MEMBERS_ROTATION: set('B', 3, false),
      },
      'acme-members': {
        ACME_MEMBERS_CLIENT_SECRET_A: set('sent', 1),
        ACME_MEMBERS_CLIENT_ROTATION: set('A', 1, false),
      },
    })
    const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_ID_SERVICE_MEMBERS_SECRET'], vercel.env)
    assert.equal(result.status, 0, result.stderr)
    // id still accepts what members was sending while the new value reached it
    const after = vercel.secrets('acme-id', 'ACME_ID_SERVICE_MEMBERS_SECRET')
    assert.deepEqual(after.retired, ['sent'])
    assert.deepEqual(vercel.secrets('acme-members', 'ACME_MEMBERS_CLIENT_SECRET'), after)
  })

  test('redeploys what a stopped rotation left behind before anything else', async () => {
    const { root, vercel } = await setUp(false)
    // members takes its new value, and its redeploy fails: production still sends the old one
    vercel.failing('acme-members')
    assert.equal((await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)).status, 1)
    vercel.failing(undefined)

    const before = vercel.read().log.length
    const result = await fgDist(root, ['env', 'rotate', '--yes'], vercel.env)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /redeployed first:\n {2}acme-members {2}ACME_MEMBERS_SECRET, ACME_MEMBERS_CLIENT_SECRET\n/)
    const log = vercel.read().log.slice(before)
    const at = (entry) => log.findIndex((line) => line.startsWith(entry))
    // what members sends is live before the slot it was sent from is gone over
    assert.notEqual(at('redeploy dpl_acme-members'), -1)
    assert.ok(at('redeploy dpl_acme-members') < at('env update ACME_ID_SERVICE_MEMBERS_SECRET_B'))
  })

  test('without redeploying, will not rotate what production has not caught up with', async () => {
    const { root, vercel } = await setUp(true)
    assert.equal((await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy'], vercel.env)).status, 0)
    const rotated = vercel.read().projects
    const result = await fgDist(root, ['env', 'rotate', '--yes', '--no-redeploy'], vercel.env)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Production in acme-core was made before its secrets last changed[\s\S]*Redeploy it first/)
    assert.deepEqual(vercel.read().projects, rotated)
  })

  const secret = { description: 's', generate: 'secret', rotate: true }
  const app = (name, env) => ({ name, root: '/', env, migrations: undefined })
  const variable = (value, updatedAt = 1) => ({ value, type: 'encrypted', updatedAt })
  const remote = (project, app, existing) => ({
    deployment: { name: app.name, root: '/', apps: [app] },
    at: project,
    target: { project },
    existing: new Map(Object.entries(existing)),
  })

  test('never has one project send what another does not accept, wherever a setup or a rotation stopped', async () => {
    const tied = { ...secret, required: 'deployed' }
    const checks = app('@acme/checks', { KEY: { ...tied, verifies: true } })
    const sends = app('@acme/sends', { SENT_KEY: { ...tied, sameAs: 'KEY' } })
    const added = app('@acme/added', { NEW_KEY: { ...tied, sameAs: 'KEY' } })
    const names = { checks: 'KEY', sends: 'SENT_KEY', added: 'NEW_KEY' }

    /** Two projects as a rotation leaves them, at B with one value waiting in C; the third has nothing yet. */
    const start = () => {
      let clock = 10
      const slots = (name) =>
        Object.fromEntries(
          [['A', 'before', 1], ['B', 'now', 2], ['C', 'waiting', 4]]
            .map(([slot, value, at]) => [`${name}_${slot}`, { value, at }])
            .concat([[pointerVariable(name), { value: 'B', at: 3 }]])
        )
      return { projects: { checks: slots('KEY'), sends: slots('SENT_KEY'), added: {} }, tick: () => (clock += 1) }
    }
    /** The projects as the API lists them: no value of any of it. */
    const listed = ({ projects }) =>
      Object.entries({ checks, sends, added }).map(([project, declared]) =>
        remote(
          project,
          declared,
          Object.fromEntries(
            Object.entries(projects[project]).map(([name, { at }]) => [
              name,
              { id: name, value: undefined, type: 'sensitive', updatedAt: at, targets: ['production'] },
            ])
          )
        )
      )
    /** Vercel, gone after so many changes. */
    const goneAfter = ({ projects, tick }, changes) => {
      let left = changes
      const change = (act) => {
        if (left === 0) throw new Error('gone')
        left -= 1
        act()
      }
      return {
        set: async ({ project }, name, _environment, value) => change(() => (projects[project][name] = { value, at: tick() })),
        remove: async ({ project }, { id }) => change(() => delete projects[project][id]),
      }
    }
    const setUp = async (world, changes = Infinity) =>
      applySetup(await planSetup(listed(world), 'production'), 'production', goneAfter(world, changes))
    const rotate = async (world, changes = Infinity) =>
      applyRotation(planRotation(listed(world)), 'production', { redeploy: false, vercel: goneAfter(world, changes) })
    const agree = ({ projects }, when) => {
      const environment = (project) => Object.fromEntries(Object.entries(projects[project]).map(([name, { value }]) => [name, value]))
      const accepted = secretValues('KEY', environment('checks'))
      for (const project of ['sends', 'added']) {
        const { current } = secretsOf(names[project], environment(project))
        if (current !== undefined) assert.ok(accepted.includes(current), `${project} sends what is not accepted: ${when}`)
      }
    }

    let first = 0
    for (let done = false; !done; first += 1) {
      const world = start()
      done = await setUp(world, first).then(() => true, () => false)
      await rotate(world)
      agree(world, `setup stopped after ${first} changes, then rotated`)
      let second = 0
      for (let finished = false; !finished; second += 1) {
        const again = start()
        await setUp(again, first).catch(() => undefined)
        finished = await rotate(again, second).then(() => true, () => false)
        // Both cut short can leave no slot safe for all, which it says, changing nothing.
        await rotate(again).catch((error) => assert.match(error.message, /send one secret from different slots/))
        agree(again, `setup stopped after ${first} changes, a rotation after ${second}, then rotated`)
      }
      assert.ok(second > 4)
    }
    assert.ok(first > 9)
  })

  test('catches up where a secret is checked before where it is sent, and nothing up to date or never deployed', () => {
    const checks = app('@acme/checks', { KEY: { ...secret, verifies: true } })
    const one = app('@acme/one', { ONE_KEY: { ...secret, sameAs: 'KEY' } })
    const other = app('@acme/other', { OTHER_KEY: secret })
    const remotes = [
      remote('one', one, { ONE_KEY_A: variable(undefined, 5), ONE_ROTATION: variable('A', 5) }),
      remote('checks', checks, { KEY_A: variable(undefined, 5), ROTATION: variable('A', 5) }),
      remote('other', other, { OTHER_KEY_A: variable(undefined, 5), OTHER_ROTATION: variable('A', 5) }),
    ]
    const projects = (live) => planCatchUp(remotes, new Map(remotes.map((each, index) => [each, live[index]]))).map((each) => each.remote.target.project)
    const at = (createdAt) => ({ id: 'dpl', createdAt })
    assert.deepEqual(projects([at(1), at(1), undefined]), ['checks', 'one'])
    assert.deepEqual(projects([at(9), at(1), at(9)]), ['checks'])
  })

  test('will not choose which of two projects to catch up first when each checks what the other sends', () => {
    const one = app('@acme/one', { ONE_KEY: { ...secret, verifies: true }, TWO_SENT: { ...secret, sameAs: 'TWO_KEY' } })
    const two = app('@acme/two', { TWO_KEY: { ...secret, verifies: true }, ONE_SENT: { ...secret, sameAs: 'ONE_KEY' } })
    const set = (...names) => Object.fromEntries(names.map((name) => [`${name}_A`, variable(undefined, 5)]))
    const remotes = [remote('one', one, set('ONE_KEY', 'TWO_SENT')), remote('two', two, set('TWO_KEY', 'ONE_SENT'))]
    const live = new Map(remotes.map((each) => [each, { id: 'dpl', createdAt: 1 }]))
    assert.throws(() => planCatchUp(remotes, live), /one and two each check a secret another of them sends/)
  })

  test('will not choose a slot when those sending one secret are on different ones', () => {
    const checks = app('@acme/checks', { KEY: { ...secret, verifies: true } })
    const one = app('@acme/one', { ONE_KEY: { ...secret, sameAs: 'KEY' } })
    const two = app('@acme/two', { TWO_KEY: { ...secret, sameAs: 'KEY' } })
    const remotes = [
      remote('checks', checks, { KEY_A: variable(undefined), ROTATION: variable('A') }),
      remote('one', one, { ONE_KEY_A: variable(undefined), ONE_ROTATION: variable('A') }),
      remote('two', two, { TWO_KEY_B: variable(undefined), TWO_ROTATION: variable('B') }),
    ]
    assert.throws(() => planRotation(remotes), /ONE_KEY in one and TWO_KEY in two send one secret from different slots/)
  })

  test('is scheduled monthly by a workflow that signs in with a token and has the apps checked out', () => {
    const files = rotationWorkflow()
    assert.deepEqual(Object.keys(files), ['.github/workflows/rotate-secrets.yml'])
    const workflow = files['.github/workflows/rotate-secrets.yml']
    assert.match(workflow, /schedule:\n {4}- cron: '0 6 1 \* \*'\n {2}workflow_dispatch:/)
    assert.match(workflow, /persist-credentials: false\n {10}submodules: true/)
    assert.match(workflow, /VERCEL_TOKEN: \$\{\{ secrets\.VERCEL_TOKEN \}\}\n {8}run: pnpm run dist env rotate --yes\n/)
  })

  test('the workflow is written once, over one there only when forced, and not at all on a dry run', async () => {
    const root = distribution({ monolith: true })
    const file = path.join(root, '.github', 'workflows', 'rotate-secrets.yml')
    const dry = await fgDist(root, ['env', 'workflow', '--dry-run'])
    assert.match(dry.stdout, /Dry run: would write \.github\/workflows\/rotate-secrets\.yml/)
    assert.equal(existsSync(file), false)

    assert.match((await fgDist(root, ['env', 'workflow'])).stdout, /VERCEL_TOKEN/)
    const written = readFileSync(file, 'utf8')
    assert.equal(written, rotationWorkflow()['.github/workflows/rotate-secrets.yml'])

    writeFileSync(file, 'changed by hand\n')
    assert.match((await fgDist(root, ['env', 'workflow'])).stdout, /there already\. Pass --force/)
    assert.equal(readFileSync(file, 'utf8'), 'changed by hand\n')
    await fgDist(root, ['env', 'workflow', '--force'])
    assert.equal(readFileSync(file, 'utf8'), written)
  })

  test('keeps a secret set by hand while a slot beside it has nothing pointing at it', async () => {
    const root = distribution({ monolith: true })
    // as a setup that stopped between the slot and its pointer leaves it, beside the value in use
    const set = (value, updatedAt) => ({ production: { value, sensitive: true, updatedAt } })
    const vercel = await fakeVercel({ 'acme-core': { ACME_MEMBERS_SECRET: set('by-hand', 0), ACME_MEMBERS_SECRET_A: set('stranded', 1) } })
    await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
    const { retired, upcoming } = vercel.secrets('acme-core', 'ACME_MEMBERS_SECRET')
    // what is accepted beside the new value and the next is what was in use, and nothing nobody used
    assert.deepEqual(retired, ['by-hand'])
    assert.ok(upcoming.length === 1 && upcoming[0] !== 'stranded')
    await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_SECRET'), undefined)
  })

  test('will not tie a name two projects declare, to either', async () => {
    const x = app('@acme/x', { SESSION: secret })
    const y = app('@acme/y', { SESSION: { ...secret, sameAs: 'KEY' }, KEY: { ...secret, verifies: true } })
    const remotes = [
      remote('x', x, { SESSION_A: variable(undefined), SESSION_ROTATION: variable('A') }),
      remote('y', y, { SESSION_A: variable(undefined), SESSION_ROTATION: variable('A') }),
    ]
    const ambiguous = /SESSION is tied to KEY, and x and y both declare it/
    assert.throws(() => planRotation(remotes), ambiguous)
    await assert.rejects(planSetup(remotes, 'production'), ambiguous)
  })

  test('will not change or remove a variable set for other environments too', async () => {
    const root = distribution({ monolith: true })
    // as the dashboard adds one by default: a record for production and preview at once
    const vercel = await fakeVercel({
      'acme-core': {
        ACME_MEMBERS_SECRET: { production: { value: 'by-hand', sensitive: true, updatedAt: 0, shared: ['production', 'preview'] } },
      },
    })
    const result = await fgDist(root, ['env', 'rotate', '--yes', 'ACME_MEMBERS_SECRET'], vercel.env)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ACME_MEMBERS_SECRET in acme-core is one variable for production, preview/)
    assert.equal(vercel.value('acme-core', 'ACME_MEMBERS_SECRET_A'), undefined)
  })

  test('asks first, and without anyone to ask, does nothing', async () => {
    const { root, vercel } = await setUp(true)
    const result = await fgDist(root, ['env', 'rotate'], vercel.env)
    assert.equal(result.status, 1)
    assert.match(result.stdout, /Pass --yes/)
    assert.deepEqual(vercel.read().projects, vercel.before.projects)
  })
})

describe("an operator's token", () => {
  /** The distribution's apps, as ones that take it. */
  const taking = (options) => {
    const root = distribution(options)
    for (const app of ['id', 'members']) {
      const file = path.join(root, 'apps', app, 'package.json')
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      manifest.fairgarden.env.FG_OPERATOR_TOKEN = { description: 'Does one thing, once.', sensitive: true }
      json(file, manifest)
    }
    return root
  }
  const make = (root, vercel, ...options) => fgDist(root, ['env', 'operator-token', '--yes', ...options], vercel.env)
  const shown = ({ stdout }) => /^ {2}(\S{40,})$/m.exec(stdout)?.[1]

  test('is set where nobody can read it back, alike in each project, and shown once production has it', async () => {
    const root = taking({ monolith: false })
    const vercel = await fakeVercel({ 'acme-id': {}, 'acme-members': {} })
    vercel.deploy()
    const result = await make(root, vercel)
    assert.equal(result.status, 0, result.stderr)
    const token = shown(result)
    for (const project of ['acme-id', 'acme-members']) {
      const { value, sensitive } = vercel.value(project, 'FG_OPERATOR_TOKEN')
      assert.equal(value, token)
      assert.equal(sensitive, true)
      assert.equal(vercel.value(project, 'FG_OPERATOR_TOKEN', 'preview'), undefined)
    }
    assert.equal(vercel.read().log.filter((line) => line.startsWith('redeploy ')).length, 2)
    assert.equal(result.stdout.match(new RegExp(token, 'g')).length, 1)
    assert.ok(result.stdout.lastIndexOf('.vercel.app') < result.stdout.indexOf(token))
    // each is another
    assert.notEqual(shown(await make(root, vercel)), token)
  })

  test('takes the place of one set readable, with nothing of it left', async () => {
    const root = taking({ monolith: true })
    const readable = { value: 'x'.repeat(40), sensitive: false, plain: true, updatedAt: 0 }
    const vercel = await fakeVercel({ 'acme-core': { FG_OPERATOR_TOKEN: { production: readable } } })
    vercel.deploy()
    const token = shown(await make(root, vercel))
    const now = vercel.value('acme-core', 'FG_OPERATOR_TOKEN')
    assert.deepEqual([now.value, now.sensitive], [token, true])
    const { log } = vercel.read()
    assert.ok(log.indexOf('env remove FG_OPERATOR_TOKEN production acme-core') < log.indexOf('env add FG_OPERATOR_TOKEN production acme-core'))
  })

  test('is not left behind, nor shown, where Vercel keeps it readable after all', async () => {
    const root = taking({ monolith: true })
    const vercel = await fakeVercel({ 'acme-core': {} }, { policy: 'readable' })
    vercel.deploy()
    const result = await make(root, vercel)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /did not keep FG_OPERATOR_TOKEN in acme-core as a sensitive variable, so it was removed/)
    assert.equal(vercel.value('acme-core', 'FG_OPERATOR_TOKEN'), undefined)
    assert.equal(shown(result), undefined)
    assert.ok(!vercel.read().log.some((line) => line.startsWith('redeploy ')))
  })

  test('is not shown when production could not be redeployed with it', async () => {
    const root = taking({ monolith: true })
    const vercel = await fakeVercel({ 'acme-core': {} })
    vercel.deploy()
    vercel.failing('acme-core')
    const result = await make(root, vercel)
    assert.equal(result.status, 1)
    assert.equal(shown(result), undefined)
  })

  test('waits for a deployment of your own when told to, asks first, and is for apps that take it', async () => {
    const root = taking({ monolith: true })
    const vercel = await fakeVercel({ 'acme-core': {} })
    vercel.deploy()
    const asked = await fgDist(root, ['env', 'operator-token'], vercel.env)
    assert.equal(asked.status, 1)
    assert.match(asked.stdout, /Pass --yes/)
    assert.equal(vercel.value('acme-core', 'FG_OPERATOR_TOKEN'), undefined)
    const waiting = await make(root, vercel, '--no-redeploy')
    assert.match(waiting.stdout, /from the next production deployment on/)
    assert.ok(shown(waiting))
    assert.ok(!vercel.read().log.some((line) => line.startsWith('redeploy ')))
    assert.match((await make(distribution({ monolith: true }), vercel)).stdout, /No app here takes FG_OPERATOR_TOKEN/)
  })
})

describe('migrating previews', () => {
  const both = (value) => {
    const record = { value, sensitive: true, updatedAt: 0, shared: ['production', 'preview'] }
    return { production: record, preview: record }
  }

  test('turns preview migrations on once told each preview has a database of its own, and off', async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel({ 'acme-core': { DATABASE_URL: both('postgres://db') } })
    const asked = await fgDist(root, ['env', 'preview-migrations', 'on'], vercel.env)
    assert.equal(asked.status, 1)
    assert.match(asked.stdout, /acme-core: DATABASE_URL is one variable for Preview and Production/)
    assert.match(asked.stdout, /Pass --yes/)
    assert.equal(vercel.value('acme-core', 'FG_MIGRATE', 'preview'), undefined)

    const on = await fgDist(root, ['env', 'preview-migrations', 'on', '--yes'], vercel.env)
    assert.equal(on.status, 0, on.stderr)
    assert.match(on.stdout, /acme-core {2}FG_MIGRATE=build set in Preview/)
    assert.deepEqual(vercel.value('acme-core', 'FG_MIGRATE', 'preview').value, 'build')
    assert.equal(vercel.value('acme-core', 'FG_MIGRATE', 'preview').sensitive, false)
    // production always migrates, and is left alone
    assert.equal(vercel.value('acme-core', 'FG_MIGRATE'), undefined)

    const off = await fgDist(root, ['env', 'preview-migrations', 'off'], vercel.env)
    assert.equal(off.status, 0, off.stderr)
    assert.equal(vercel.value('acme-core', 'FG_MIGRATE', 'preview'), undefined)
    assert.match((await fgDist(root, ['env', 'preview-migrations', 'off'], vercel.env)).stdout, /do not migrate already/)
  })

  test('leaves an FG_MIGRATE that is one variable with production alone', async () => {
    const root = distribution({ monolith: true })
    const record = { value: 'skip', sensitive: false, updatedAt: 0, shared: ['production', 'preview'] }
    const vercel = await fakeVercel({ 'acme-core': { FG_MIGRATE: { production: record, preview: record } } })
    const result = await fgDist(root, ['env', 'preview-migrations', 'on', '--yes'], vercel.env)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /FG_MIGRATE in acme-core is one variable for production, preview/)
    assert.equal(vercel.value('acme-core', 'FG_MIGRATE', 'preview').value, 'skip')
  })

  test('takes on or off, and nothing else', async () => {
    const root = distribution({ monolith: true })
    const result = await fgDist(root, ['env', 'preview-migrations'], (await fakeVercel()).env)
    assert.match(result.stderr, /env preview-migrations takes on or off/)
  })
})

describe('slot pointers', () => {
  test('are named for no secret, so nothing takes them for one', () => {
    assert.equal(pointerVariable('FG_MEMBERS_SECRET'), 'FG_MEMBERS_ROTATION')
    assert.equal(pointerVariable('FG_ID_SERVICE_MEMBERS_SECRET'), 'FG_ID_SERVICE_MEMBERS_ROTATION')
    assert.equal(pointerVariable('ACME_API_TOKEN'), 'ACME_API_ROTATION')
    assert.deepEqual(secretValues('FG_X_SECRET', { FG_X_SECRET_A: 'a', FG_X_SECRET_B: 'b', FG_X_ROTATION: 'B' }), ['b', 'a'])
  })

  test('say which value is for what', () => {
    const of = (slots, pointer, plain) =>
      secretsOf('X_SECRET', {
        ...Object.fromEntries([...slots].map((slot) => [`X_SECRET_${slot}`, slot.toLowerCase()])),
        ...(pointer ? { X_ROTATION: pointer } : {}),
        ...(plain ? { X_SECRET: plain } : {}),
      })
    assert.deepEqual(of('ABC', 'B'), { current: 'b', retired: ['a'], upcoming: ['c'] })
    assert.deepEqual(of('ABC', 'C'), { current: 'c', retired: ['b'], upcoming: ['a'] })
    assert.deepEqual(of('ABC', 'A'), { current: 'a', retired: ['c'], upcoming: ['b'] })
    // just set up; and from when there were two, whichever was in use
    assert.deepEqual(of('BC', 'B'), { current: 'b', retired: [], upcoming: ['c'] })
    assert.deepEqual(of('AB', 'A'), { current: 'a', retired: ['b'], upcoming: [] })
    assert.deepEqual(of('AB', 'B'), { current: 'b', retired: ['a'], upcoming: [] })
    // set by hand, several, with the first slot handed out, and kept for one rotation
    assert.deepEqual(of('', undefined, 'new old'), { current: 'new', retired: ['old'], upcoming: [] })
    assert.deepEqual(of('B', undefined, 'hand'), { current: 'hand', retired: [], upcoming: ['b'] })
    assert.deepEqual(of('BC', 'B', 'hand'), { current: 'b', retired: ['hand'], upcoming: ['c'] })
    // nothing pointed at is no secret; a pointer at nothing falls back
    assert.deepEqual(of('B'), { current: undefined, retired: [], upcoming: [] })
    assert.deepEqual(of('A', 'B'), { current: 'a', retired: [], upcoming: [] })
    assert.deepEqual(of('', 'B'), { current: undefined, retired: [], upcoming: [] })
  })

  test('may not come out alike for two secrets an app rotates', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pointers-'))
    const rotated = { description: 'A key.', generate: 'secret', rotate: true }
    json(path.join(dir, 'package.json'), {
      name: '@acme/clash',
      fairgarden: { env: { ACME_SECRET: rotated, ACME_KEY: rotated } },
    })
    assert.throws(() => envApp(dir), /ACME_KEY, whose slot pointer ACME_ROTATION would be ACME_SECRET's too/)
  })
})

describe('signing in to Vercel', () => {
  /** The CLI's saved login, where `vercel login` keeps it. */
  const savedLogin = (auth) => {
    const data = mkdtempSync(path.join(tmpdir(), 'xdg-'))
    mkdirSync(path.join(data, 'com.vercel.cli'))
    json(path.join(data, 'com.vercel.cli', 'auth.json'), auth)
    json(path.join(data, 'com.vercel.cli', 'config.json'), { currentTeam: 'team_current' })
    return data
  }

  test("uses the CLI's login, in its current team, where no token is set", async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel()
    const { VERCEL_TOKEN, ...api } = vercel.env
    const data = savedLogin({ token: VERCEL_TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 3600 })
    const result = await fgDist(root, ['env', 'check', '--environment', 'production'], { ...api, XDG_DATA_HOME: data })
    assert.match(result.stderr, /missing what a production deployment needs/)
    assert.ok(vercel.read().teams.length > 0 && vercel.read().teams.every((team) => team === 'team_current'))
  })

  test('has the CLI refresh a login that has expired', async () => {
    const root = distribution({ monolith: true })
    const vercel = await fakeVercel()
    const { VERCEL_TOKEN, ...api } = vercel.env
    const data = savedLogin({ token: 'stale', expiresAt: 1 })
    // What `vercel whoami` does with an expired login: refresh it.
    const cli = path.join(data, 'vercel')
    writeFileSync(
      cli,
      `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(data, 'com.vercel.cli', 'auth.json'))}, JSON.stringify({ token: ${JSON.stringify(VERCEL_TOKEN)}, expiresAt: ${Math.floor(Date.now() / 1000) + 3600} }))\n`
    )
    chmodSync(cli, 0o755)
    const result = await fgDist(root, ['env', 'check', '--environment', 'production'], { ...api, XDG_DATA_HOME: data, VERCEL_CLI: cli })
    assert.match(result.stderr, /missing what a production deployment needs/)
    assert.doesNotMatch(result.stderr, /refused|expired/)
  })

  test('says how to sign in when nothing is', async () => {
    const root = distribution({ monolith: true })
    const { VERCEL_TOKEN, ...api } = (await fakeVercel()).env
    const result = await fgDist(root, ['env', 'check'], { ...api, XDG_DATA_HOME: mkdtempSync(path.join(tmpdir(), 'xdg-')), HOME: mkdtempSync(path.join(tmpdir(), 'home-')) })
    assert.match(result.stderr, /Not signed in to Vercel: run `vercel login`, or set VERCEL_TOKEN/)
  })
})
