import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deployedFiles, markDeployed, startDeployment } from '../dist/deployed.js'

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const COMMIT = 'b08aa19'.padEnd(40, '0')
const NOON = new Date('2026-12-21T12:00:00.000Z')

/** An app that goes by when it was deployed, and what its build left for that. */
const app = ({ deployed = '.acme/deployed.json', built = true } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'deployed-'))
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@acme/app', fairgarden: { deployed } }))
  if (built) leave(root)
  return root
}
const leave = (root) => {
  mkdirSync(path.join(root, '.acme'), { recursive: true })
  writeFileSync(path.join(root, '.acme/deployed.json'), '{}')
}
const said = (root) => JSON.parse(readFileSync(path.join(root, '.acme/deployed.json'), 'utf8'))

/** The CLI with only what a test gives it. */
const fgDist = (cwd, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })

describe('when a deployment was made', () => {
  test('is when it began, however long it took to build, and with its commit', () => {
    const root = app()
    startDeployment(root, new Date('2026-12-21T11:55:00.000Z'))
    assert.deepEqual(markDeployed(root, { VERCEL_GIT_COMMIT_SHA: COMMIT }, NOON), {
      at: '2026-12-21T11:55:00.000Z',
      commit: COMMIT,
      files: ['.acme/deployed.json'],
    })
    assert.deepEqual(said(root), { at: '2026-12-21T11:55:00.000Z', commit: COMMIT })
    // The next one, on a host that kept the folder and did not say when it began.
    assert.equal(markDeployed(root, {}, NOON).at, NOON.toISOString())
  })

  test('leaves the commit out where nobody says which it is', () => {
    const root = app()
    markDeployed(root, {}, NOON)
    assert.deepEqual(said(root), { at: NOON.toISOString() })
    markDeployed(root, { VERCEL_GIT_COMMIT_SHA: 'main' }, NOON)
    assert.deepEqual(said(root), { at: NOON.toISOString() })
  })

  test('is said only where the build left a file for it, and only to an app that asks', () => {
    const unbuilt = app({ built: false })
    assert.equal(markDeployed(unbuilt, {}, NOON), undefined)
    assert.equal(existsSync(path.join(unbuilt, '.acme')), false)
    const other = mkdtempSync(path.join(tmpdir(), 'deployed-'))
    writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: '@acme/other' }))
    startDeployment(other, NOON)
    assert.equal(existsSync(path.join(other, 'node_modules')), false)
    assert.equal(markDeployed(other, {}, NOON), undefined)
  })

  test('is said to the apps a monolith mounts, where the monolith is built', () => {
    const [mounted, root] = [app({ built: false }), mkdtempSync(path.join(tmpdir(), 'deployed-'))]
    mkdirSync(path.join(root, 'node_modules/@acme'), { recursive: true })
    symlinkSync(mounted, path.join(root, 'node_modules/@acme/app'), 'dir')
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mono', dependencies: { '@acme/app': '*', next: '*' } }))
    // An app that only depends on it has nothing to do with it.
    assert.deepEqual(deployedFiles(root), [])
    writeFileSync(path.join(root, 'next.config.ts'), "import { withMonolith } from '@fairgarden/monolith'\nexport default withMonolith({})\n")
    leave(root)
    assert.deepEqual(markDeployed(root, {}, NOON).files, ['.acme/deployed.json'])
    assert.deepEqual(said(root), { at: NOON.toISOString() })
  })

  test('is written nowhere outside the project', () => {
    for (const deployed of ['../deployed.json', '/tmp/deployed.json', '.acme/../../deployed.json', '', 7]) {
      assert.throws(() => deployedFiles(app({ deployed })), /@acme\/app names in fairgarden\.deployed what is no file inside the project/)
    }
  })

  test('is said by the steps every deployment runs, whether or not it migrates, and not by hand', () => {
    const root = app()
    const before = new Date().toISOString()
    for (const args of [['env', 'check', '--build'], ['env', 'check', '--build', '--cwd', root]]) assert.equal(fgDist(root, args).status, 0)
    const between = new Date().toISOString()
    const { status, stdout } = fgDist(root, ['migrate', '--build'], { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_SHA: COMMIT })
    assert.equal(status, 0)
    assert.match(stdout, /Not migrating/)
    assert.match(stdout, /Deployed 2\S+Z from b08aa19: \.acme\/deployed\.json/)
    assert.ok(said(root).at >= before && said(root).at <= between)
    leave(root)
    fgDist(root, ['migrate'])
    assert.deepEqual(said(root), {})
  })
})
