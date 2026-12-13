import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { builtBrand } from '../dist/brand.js'
import { findBrand, readBrand, withBrand } from '../dist/with-brand.js'

const SVG = (size = '0 0 40 20', more = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${size}">${more}</svg>`
const PLUGINS = Symbol.for('@fairgarden/monolith.plugins')
const BUILD = 'phase-production-build'

let root, app, cwd
const given = { ...process.env }
const put = (file, contents) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  writeFileSync(path.join(root, file), contents)
}
const served = () => (existsSync(path.join(app, 'public', 'brand')) ? readdirSync(path.join(app, 'public', 'brand')).sort() : undefined)

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'fg-brand-'))
  app = path.join(root, 'apps', 'members')
  mkdirSync(app, { recursive: true })
  cwd = process.cwd()
  process.chdir(app)
  process.env.FG_TENANT = 'acme.test'
  delete process.env.FG_ID_NAME
  delete process.env.FG_BRAND
  delete process.env.FG_BRAND_DIR
})
afterEach(() => {
  process.chdir(cwd)
  for (const name of ['FG_TENANT', 'FG_ID_NAME', 'FG_BRAND', 'FG_BRAND_DIR']) {
    if (given[name] === undefined) delete process.env[name]
    else process.env[name] = given[name]
  }
  rmSync(root, { recursive: true, force: true })
})

describe('the brand a build is given', () => {
  it('is the folder of the distribution around the app, unless it has one of its own', () => {
    assert.equal(findBrand(app), undefined)
    put('brand/brand.json', '{"name":"Acme"}')
    assert.equal(findBrand(app), path.join(root, 'brand'))
    put('apps/members/brand/logo.svg', SVG())
    assert.equal(findBrand(app), path.join(app, 'brand'))
    // One that says nothing is some other folder of that name.
    put('apps/other/brand/notes.txt', '')
    assert.equal(findBrand(path.join(root, 'apps', 'other')), path.join(root, 'brand'))
  })

  it('is the folder FG_BRAND_DIR names instead, or none', () => {
    put('brand/brand.json', '{"name":"Acme"}')
    process.env.FG_BRAND_DIR = 'none'
    assert.equal(findBrand(app), undefined)
    process.env.FG_BRAND_DIR = 'e2e/brand'
    assert.throws(() => findBrand(app), /FG_BRAND_DIR is e2e\/brand, and there is no/)
    put('apps/members/e2e/brand/brand.json', '{"name":"Test"}')
    assert.equal(findBrand(app), path.join(app, 'e2e', 'brand'))
  })

  it('has the name in each language, and each service’s logo with its proportions', () => {
    put('brand/brand.json', JSON.stringify({ name: { en: 'Acme', es: 'Acme Mundial' } }))
    put('brand/logo.svg', SVG())
    put('brand/logo-dark.svg', SVG('0 0 40 20', '<g/>'))
    put('brand/members/logo.svg', SVG('0 0 10 10'))
    put('brand/empty/readme.md', '')
    const { brand, files } = readBrand(path.join(root, 'brand'))
    assert.deepEqual([brand.name, brand.names], ['Acme', { es: 'Acme Mundial' }])
    assert.deepEqual([brand.site.light.width, brand.site.light.height], [40, 20])
    assert.notEqual(brand.site.dark.url, brand.site.light.url)
    assert.deepEqual(Object.keys(brand.services), ['members'])
    assert.equal(brand.services.members.dark, null)
    assert.equal(files.size, 3)
    for (const { light } of [brand.site, brand.services.members]) assert.match(light.url, /^\/brand\/[0-9a-f]{32}\.svg$/)
  })

  it('goes by FG_ID_NAME before the folder, and is nothing when neither says what the site is called', () => {
    put('brand/brand.json', '{"name":"Acme"}')
    assert.equal(readBrand(path.join(root, 'brand'), 'Other').brand.name, 'Other')
    assert.deepEqual(readBrand(undefined, '{"en":"Other","fr":"Autre"}').brand, {
      name: 'Other',
      names: { fr: 'Autre' },
      site: null,
      services: {},
    })
    assert.equal(readBrand(undefined), undefined)
    rmSync(path.join(root, 'brand'), { recursive: true })
    put('brand/logo.svg', SVG())
    assert.equal(readBrand(path.join(root, 'brand')), undefined)
  })

  it('is refused, by file, when it cannot be used', () => {
    put('brand/brand.json', '{"name":{"es":"Acme"}}')
    assert.throws(() => readBrand(path.join(root, 'brand')), /has no name in en/)
    put('brand/brand.json', '{"name":')
    assert.throws(() => readBrand(path.join(root, 'brand')), /brand\.json is not JSON/)
    put('brand/brand.json', '{"name":"Acme"}')
    put('brand/logo.svg', 'not a picture')
    assert.throws(() => readBrand(path.join(root, 'brand')), /logo\.svg is neither an SVG with a viewBox nor a PNG/)
    put('brand/logo.svg', SVG('0 0 1 1', ' '.repeat(513 * 1024)))
    assert.throws(() => readBrand(path.join(root, 'brand')), /KB, and a logo can be 512/)
  })
})

describe('withBrand', () => {
  beforeEach(() => {
    put('brand/brand.json', JSON.stringify({ name: { en: 'Acme', es: 'Acme Mundial' } }))
    put('brand/logo.svg', SVG())
    put('brand/members/logo.svg', SVG('0 0 10 10'))
  })

  it('puts the name in the bundle and the pictures in public/, for builtBrand to read', async () => {
    const config = await withBrand({ env: { OWN: '1' }, headers: async () => [{ source: '/', headers: [] }] })(BUILD)
    assert.equal(config.env.OWN, '1')
    process.env.FG_BRAND = config.env.FG_BRAND
    const brand = builtBrand('members', 'es')
    assert.equal(brand.name, 'Acme Mundial')
    assert.equal(brand.logo.light.width, 10)
    assert.equal(builtBrand('members', 'fr').name, 'Acme')
    // One with no logo of its own has the site's. Nor is any name a service's by accident.
    assert.equal(builtBrand('events').logo.light.width, 40)
    assert.equal(builtBrand('constructor').logo.light.width, 40)

    const file = path.basename(brand.logo.light.url)
    assert.equal(readFileSync(path.join(app, 'public', 'brand', file), 'utf8'), SVG('0 0 10 10'))
    const [, last] = await config.headers()
    assert.match(last.source, /^\/brand\//)
    assert.match(last.headers.find(({ key }) => key === 'Cache-Control').value, /immutable/)
  })

  it('does nothing for a deployment of many sites, whose names are the id service’s to say', async () => {
    await withBrand({})(BUILD)
    assert.equal(served().length, 2)
    delete process.env.FG_TENANT
    const config = await withBrand({})(BUILD)
    process.env.FG_BRAND = config.env.FG_BRAND
    assert.equal(builtBrand('members'), undefined)
    // Not even the folder, which would keep /brand/ from the sites' own.
    assert.equal(served(), undefined)
    assert.deepEqual(await config.headers(), [])
    assert.deepEqual((await config.rewrites()).afterFiles, [])
  })

  it('sends a picture’s address with a tenant in front of it back to the picture, before the app does anything with it', async () => {
    const own = { source: '/host~:tenant/brand/:file', destination: 'https://id.test/brand/:file' }
    for (const rewrites of [async () => [own], async () => ({ beforeFiles: [], afterFiles: [own], fallback: [] })]) {
      const { beforeFiles, afterFiles, fallback } = await (await withBrand({ rewrites })(BUILD)).rewrites()
      assert.deepEqual([beforeFiles, fallback], [[], []])
      assert.equal(afterFiles[0].destination, '/brand/:file')
      assert.match(afterFiles[0].source, /^\/:site\(\(\?:host\|path\)~/)
      assert.deepEqual(afterFiles.slice(1), [own])
    }
  })

  it('leaves what is there as it is unless it is building, and else keeps only what is wanted', async () => {
    await withBrand({})('phase-production-server')
    assert.equal(served(), undefined)
    await withBrand({})(BUILD)
    const before = served()
    put('brand/logo.svg', SVG('0 0 80 20'))
    put('apps/members/public/brand/someone-elses.svg', SVG())
    await withBrand({})(BUILD)
    assert.equal(served().length, 3)
    assert.ok(served().includes('someone-elses.svg'))
    assert.notDeepEqual(served().slice(0, 2), before)
  })

  it('is left to the monolith by an app mounted in one, which applies it once', async () => {
    const localization = { name: 'localization' }
    const mounted = await withBrand(async (phase, context) => ({
      seen: [phase, context.mount.root],
      [PLUGINS]: [localization],
    }))(BUILD, { mount: { root: '/apps/members' } })
    assert.deepEqual(mounted.seen, [BUILD, '/apps/members'])
    assert.equal(mounted.env, undefined)
    assert.equal(served(), undefined)
    const [first, own] = mounted[PLUGINS]
    assert.equal(first, localization)
    const monolith = own.apply({ env: { MONOLITH_APPS: '{}' } })
    assert.equal(JSON.parse(monolith.env.FG_BRAND).name, 'Acme')
    assert.equal(monolith.env.MONOLITH_APPS, '{}')
    assert.equal(served().length, 2)
  })
})
