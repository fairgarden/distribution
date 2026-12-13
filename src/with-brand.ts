import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { BrandImage, BrandLogo, BuiltBrand } from './brand.ts'

/**
 * Puts the site's name and logos into an app as it is built, from the
 * repository that deploys it:
 *
 *     brand/brand.json          the site's name: { "name": "Acme" }, or each
 *                               language's: { "name": { "en": "Acme", "es": "…" } }
 *     brand/logo.svg            its logo
 *     brand/logo-dark.svg       for dark pages, if it needs another there
 *     brand/members/logo.svg    a service's own, by its client ID
 *
 * (Or `.png`.) The name and each logo's proportions go into the bundle, where
 * `builtBrand` reads them, and the pictures into `public/brand/`, named by their
 * digest, so a browser keeps them for good. One that cannot be used fails the
 * build, rather than be left out.
 */

const FOLDER = 'brand'
/** Larger than any logo needs to be. */
const MAX_BYTES = 512 * 1024

/** Phases that make what is served. Any other reads the config for something else, and changes no file. */
const BUILDING = new Set(['phase-development-server', 'phase-production-build'])

export class BrandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrandError'
  }
}

const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

const isPicture = (dir: string, file: string): boolean =>
  ['svg', 'png'].some((extension) => existsSync(path.join(dir, `${file}.${extension}`)))

const servicesIn = (folder: string): string[] =>
  ((attempt(() => readdirSync(folder, { withFileTypes: true })) ?? []) as Dirent[])
    .filter((entry) => entry.isDirectory() && isPicture(path.join(folder, entry.name), 'logo'))
    .map((entry) => entry.name)

/** Where each part of a brand is. */
export interface FoundBrand {
  /** The folder whose `brand.json` says what the site is called. */
  name: string | undefined
  /** The folder the logos are in, the site's or only some of its services'. */
  logos: string | undefined
}

/**
 * The `brand/` for what is built in `from`: beside it, or in a folder above, as
 * a distribution has it for every app. The name and the logos are each from the
 * nearest that has any, so an app with a logo of its own still goes by the
 * distribution's name. Found on disk rather than by git, which a build host may
 * not have, and which stops at a submodule.
 *
 * `FG_BRAND_DIR` names one folder to look in instead, or `none`, as an app's own
 * tests do, wherever they run.
 */
export const findBrand = (from: string, named = process.env.FG_BRAND_DIR?.trim()): FoundBrand | undefined => {
  if (named === 'none') return undefined
  const folders: string[] = []
  if (named) {
    const dir = path.resolve(from, named)
    if (!existsSync(dir)) throw new BrandError(`FG_BRAND_DIR is ${named}, and there is no ${dir}.`)
    folders.push(dir)
  } else {
    for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
      folders.push(path.join(dir, FOLDER))
      if (path.dirname(dir) === dir) break
    }
  }
  const name = folders.find((folder) => existsSync(path.join(folder, 'brand.json')))
  const logos = folders.find((folder) => isPicture(folder, 'logo') || servicesIn(folder).length > 0)
  return name || logos ? { name, logos } : undefined
}

/** A name as it is given: text, or each language's, as an object or the JSON of one. English is always there. */
const parseName = (given: unknown, what: string): Pick<BuiltBrand, 'name' | 'names'> => {
  const wrong = (why: string) =>
    new BrandError(`${what} ${why}: give a name, or one for each language that has another, as {"en": "Acme", "es": "Acme Mundial"}`)
  let value = given
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      value = JSON.parse(value)
    } catch {
      throw wrong('is not JSON')
    }
  }
  if (typeof value === 'string' && value.trim()) return { name: value.trim(), names: {} }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw wrong('is not a name')
  const names: Record<string, string> = {}
  for (const [locale, name] of Object.entries(value)) {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) throw wrong(`has a name in ${JSON.stringify(locale)}, which is no language`)
    if (typeof name !== 'string' || !name.trim()) throw wrong(`has no name in ${locale}`)
    names[locale] = name.trim()
  }
  const { en: name, ...others } = names
  if (!name) throw wrong('has no name in en')
  return { name, names: others }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** An SVG's proportions: its `viewBox`, which is what it is drawn to, else its size. */
const svgSize = (bytes: Buffer): { width: number; height: number } | undefined => {
  const root = /<svg\b[^>]*>/.exec(bytes.toString('utf8'))?.[0]
  if (!root) return undefined
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`).exec(root)?.[1]
  const box = attribute('viewBox')?.trim().split(/[\s,]+/).map(Number)
  const [width, height] =
    box?.length === 4 ? [box[2], box[3]] : [attribute('width'), attribute('height')].map((size) => parseFloat(size ?? ''))
  return width > 0 && height > 0 ? { width, height } : undefined
}

export interface ReadBrand {
  brand: BuiltBrand
  /** Each picture, by the name it is served under: its digest. */
  files: Map<string, Buffer>
}

/**
 * What a brand that was found says, or undefined when nothing does: no folder,
 * or one with logos and no name for the site. `name`, as `FG_ID_NAME` gives it,
 * goes before the one in the folder. By itself it is no brand, since the id
 * service may have a logo to go with it.
 */
export const readBrand = (found: FoundBrand | undefined, name?: string): ReadBrand | undefined => {
  if (!found) return undefined
  const files = new Map<string, Buffer>()

  const imageAt = (file: string): BrandImage | undefined => {
    const found = ['svg', 'png'].map((extension) => `${file}.${extension}`).find((candidate) => existsSync(candidate))
    if (!found) return undefined
    const bytes = readFileSync(found)
    if (bytes.length > MAX_BYTES) {
      throw new BrandError(`${found} is ${Math.round(bytes.length / 1024)} KB, and a logo can be ${MAX_BYTES / 1024}. An SVG is usually a few.`)
    }
    // By what is in it, and never by its name, which anyone chooses.
    const isPng = bytes.length > 24 && bytes.subarray(0, 8).equals(PNG)
    const size = isPng ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : svgSize(bytes)
    if (!size) throw new BrandError(`${found} is neither an SVG with a viewBox nor a PNG.`)
    const served = `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.${isPng ? 'png' : 'svg'}`
    files.set(served, bytes)
    return { url: `/${FOLDER}/${served}`, ...size }
  }
  const logoIn = (dir: string): BrandLogo | undefined => {
    const light = imageAt(path.join(dir, 'logo'))
    return light && { light, dark: imageAt(path.join(dir, 'logo-dark')) ?? null }
  }

  const said = found.name && readFileSync(path.join(found.name, 'brand.json'), 'utf8')
  let called: Pick<BuiltBrand, 'name' | 'names'>
  if (name?.trim()) called = parseName(name, 'FG_ID_NAME')
  else if (said) {
    let json: { name?: unknown }
    try {
      json = JSON.parse(said)
    } catch (error) {
      throw new BrandError(`${path.join(found.name!, 'brand.json')} is not JSON: ${(error as Error).message}`)
    }
    called = parseName(json.name, `The name in ${path.join(found.name!, 'brand.json')}`)
  } else return undefined

  const { logos } = found
  const services = logos ? servicesIn(logos).map((service) => [service, logoIn(path.join(logos, service))!] as const) : []
  return {
    brand: { ...called, site: (logos && logoIn(logos)) || null, services: Object.fromEntries(services) },
    files,
  }
}

const SERVED = /^[0-9a-f]{32}\.(svg|png)$/

/** Have `public/brand/` hold these pictures, and no others this put there before. */
const publish = (root: string, files: Map<string, Buffer>): void => {
  const dir = path.join(root, 'public', FOLDER)
  if (files.size > 0) mkdirSync(dir, { recursive: true })
  // Those that are wanted first, as another process of the same build may be reading them.
  for (const [file, bytes] of files) if (!existsSync(path.join(dir, file))) writeFileSync(path.join(dir, file), bytes)
  const left = attempt(() => readdirSync(dir)) ?? []
  for (const file of left) if (SERVED.test(file) && !files.has(file)) rmSync(path.join(dir, file), { force: true })
  // A folder here keeps `/brand/` from everything else that might answer there.
  if (files.size === 0 && left.every((file) => SERVED.test(file))) rmSync(dir, { recursive: true, force: true })
}

/** What every picture is served with. An SVG is a document: opened by itself it runs nothing and loads nothing. */
const HEADERS = [
  { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
  { key: 'Content-Security-Policy', value: "default-src 'none'; style-src 'unsafe-inline'; sandbox" },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
]

interface Rewrite {
  source: string
  destination: string
}
type Rewrites = Rewrite[] | { beforeFiles?: Rewrite[]; afterFiles?: Rewrite[]; fallback?: Rewrite[] }

/** One picture, in a route's pattern: so nothing else is ever taken for one. */
const PICTURE = ':file([0-9a-f]{32}\\.(?:svg|png))'

/**
 * An app with a tenant in its routes has one put in front of every path that is
 * not a file in `public/`, and `@fairgarden/indicators` looks there as the
 * config loads: before the pictures are. This takes it off again, marked as that
 * leaves it, ahead of anything else the app does with such a path.
 */
const UNMARK: Rewrite = { source: `/:site((?:host|path)~[^/]+)/${FOLDER}/${PICTURE}`, destination: `/${FOLDER}/:file` }

/** As much of a Next.js config as this reads or adds to. */
interface Config {
  env?: Record<string, string | undefined>
  headers?: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>
  rewrites?: () => Promise<Rewrites>
}

type ConfigFunction<C> = (phase: string, context?: { mount?: unknown }) => Promise<C>

/**
 * Where a config plugin lists itself, for a monolith to bring it along with the
 * app that uses it. `@fairgarden/monolith` defines the same symbol, and this
 * shape, in its `src/plugins.ts`, with no import between them: a change to the
 * contract must be made to both.
 */
const MONOLITH_PLUGINS = Symbol.for('@fairgarden/monolith.plugins')

interface MonolithPlugin {
  name: string
  key: string
  options: string[]
  apply: (config: Config) => Config
}

/**
 * Wraps an app's Next.js config, so that `builtBrand` has the site's name and
 * logos. Goes outermost, as it returns a function of the phase.
 *
 * ```ts
 * export default withBrand(nextConfig)
 * ```
 *
 * Mounted in a monolith it does nothing by itself: the monolith applies it once
 * for every app, and they share the pictures at the top of the site.
 */
export const withBrand = <C extends object>(
  nextConfig: C | ((phase: string, context?: never) => C | Promise<C>)
): ConfigFunction<C> => {
  return async (phase, context) => {
    const add = (config: Config): Config => {
      // One site only: serving many, `/brand/` is for whichever is asked for.
      const read = process.env.FG_TENANT?.trim()
        ? readBrand(findBrand(process.cwd()), process.env.FG_ID_NAME)
        : undefined
      // Set by the monolith's CLI, which reads the config only to learn which apps there are.
      if (BUILDING.has(phase) && process.env.FG_MONOLITH_SKIP_LINK !== '1') publish(process.cwd(), read?.files ?? new Map())
      return {
        ...config,
        // Empty rather than absent, so that what is in the bundle is what the build was given.
        env: { ...config.env, FG_BRAND: read ? JSON.stringify(read.brand) : '' },
        headers: async () => [
          ...((await config.headers?.()) ?? []),
          ...(read ? [{ source: `/${FOLDER}/${PICTURE}`, headers: HEADERS }] : []),
        ],
        rewrites: async () => {
          const own = (await config.rewrites?.()) ?? []
          const phases = Array.isArray(own) ? { afterFiles: own } : own
          return {
            beforeFiles: phases.beforeFiles ?? [],
            afterFiles: [...(read ? [UNMARK] : []), ...(phases.afterFiles ?? [])],
            fallback: phases.fallback ?? [],
          }
        },
      }
    }
    const config = (
      typeof nextConfig === 'function' ? await nextConfig(phase, context as never) : nextConfig
    ) as C & Config & { [MONOLITH_PLUGINS]?: MonolithPlugin[] }
    const plugin: MonolithPlugin = { name: '@fairgarden/distribution/with-brand', key: '', options: [], apply: add }
    return {
      ...(context?.mount ? config : add(config)),
      [MONOLITH_PLUGINS]: [...(config[MONOLITH_PLUGINS] ?? []), plugin],
    } as unknown as C
  }
}
