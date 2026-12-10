import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  declaredMigrations,
  migrate,
  rollback,
  status,
  type MigrationPool,
  type Migrations,
  type MigrationStatus,
} from './migrations.ts'
import { composesApps, packageDir } from './packages.ts'

/**
 * Migrate the databases of the apps a build ships, as part of the build.
 *
 * Run where an app is built, it migrates that app. Run where a monolith is
 * built, it migrates every app the monolith depends on that declares
 * migrations — each against its own database, which may be the same one.
 *
 * In a build it runs after `next build`, so a build that fails to compile
 * changes nothing, and only where a build is meant to: see `inBuild`. A
 * migration has to work with the release before it too, because a Vercel
 * rollback promotes an older deployment without running a build.
 */

type Env = Record<string, string | undefined>

/** The apps to migrate from `root`: itself, or what it depends on. */
export const migrationTargets = (root: string): Migrations[] => {
  const own = declaredMigrations(root)
  // An app migrates itself, and nothing it merely depends on. A monolith
  // migrates every app it mounts — and itself, when it has migrations too.
  const found: Migrations[] = own ? [own] : []
  if (!composesApps(root)) return found

  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const dir = packageDir(root, name)
    const declared = dir ? declaredMigrations(dir) : undefined
    if (declared) found.push(declared)
  }
  return found
}

export interface BuildDecision {
  migrate: boolean
  /** Why, in words for the build log. */
  reason: string
}

/**
 * Whether this build migrates.
 *
 * A production build on Vercel does. A preview build does only when told to,
 * with `FG_MIGRATE=build` for the Preview environment — which is right once
 * each preview has a database of its own, and wrong while previews share
 * production's, where a branch's migrations would reach it before the branch
 * does. `FG_MIGRATE=skip` turns it off anywhere.
 */
export const inBuild = (env: Env): BuildDecision => {
  if (env.FG_MIGRATE === 'skip') return { migrate: false, reason: 'FG_MIGRATE is skip' }
  if (env.FG_MIGRATE === 'build') return { migrate: true, reason: 'FG_MIGRATE is build' }
  if (env.FG_MIGRATE) {
    return { migrate: false, reason: `FG_MIGRATE is ${env.FG_MIGRATE}, which is neither build nor skip` }
  }
  if (env.VERCEL_ENV === 'production') return { migrate: true, reason: 'this is a Vercel production build' }
  if (env.VERCEL_ENV === 'preview') {
    return {
      migrate: false,
      reason:
        'a preview build only migrates with FG_MIGRATE=build, which `pnpm dist env preview-migrations on` sets for Preview once each preview has its own database',
    }
  }
  return { migrate: false, reason: 'this is not a Vercel production build; FG_MIGRATE=build migrates here' }
}

export interface Database {
  /** The variable the URL came from. */
  variable: string
  url: string
}

/**
 * The database an app uses, as the app itself picks it — the first of its
 * variables that is set — but connected to directly where one is offered.
 *
 * Neon's pooled URL runs through PgBouncer, which does not keep the session
 * the migration lock belongs to, so its `_UNPOOLED` (or Vercel Postgres's
 * `_NON_POOLING`) sibling is used instead. Only the chosen variable's own
 * sibling: another variable may name another database.
 */
export const databaseOf = (variables: string[], env: Env): Database | undefined => {
  for (const variable of variables) {
    if (!env[variable]) continue
    for (const direct of [`${variable}_UNPOOLED`, `${variable}_NON_POOLING`]) {
      if (env[direct]) return { variable: direct, url: env[direct]! }
    }
    return { variable, url: env[variable]! }
  }
  return undefined
}

interface NextEnv {
  loadEnvConfig(
    dir: string,
    dev?: boolean,
    log?: { info: (...args: unknown[]) => void; error: (...args: unknown[]) => void }
  ): { loadedEnvFiles: Array<{ path: string }> }
}

/** Next's own loader: the project's, from the `next` it builds with, or this package's. */
const nextEnv = (root: string): NextEnv => {
  try {
    const next = createRequire(path.join(root, 'package.json')).resolve('next/package.json')
    return createRequire(next)('@next/env') as NextEnv
  } catch {
    return createRequire(import.meta.url)('@next/env') as NextEnv
  }
}

/**
 * Read the environment files the way Next does for a build (or, with `dev`,
 * for `next dev`): the same files, the same precedence below what is already
 * set, and `$VARIABLE` references expanded — by Next's own loader, so this
 * connects to the database the app will. Returns the files read.
 */
export const loadEnvFiles = (root: string, { dev }: { dev: boolean }): string[] => {
  const { loadedEnvFiles } = nextEnv(root).loadEnvConfig(root, dev, {
    info: () => {},
    error: (...args) => console.error(...args),
  })
  return loadedEnvFiles.map((file) => file.path)
}

export type MigrateAction =
  | { kind: 'migrate' }
  | { kind: 'status' }
  | { kind: 'rollback'; steps?: number; to?: string }

export interface MigrateResult {
  target: Migrations
  database: Database | undefined
  /** Tags applied or rolled back. */
  changed: string[]
  status?: MigrationStatus[]
  /** Why nothing was done, when nothing was. */
  skipped?: string
  /** Something the build log should say about it. */
  note?: string
}

/**
 * Which database a URL names, without its credentials: what a production
 * build records and a preview build compares, to tell whether they share one.
 */
export const databaseIdentity = (url: string): string => {
  const parsed = new URL(url)
  // Postgres takes a missing database name to be the user's.
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || decodeURIComponent(parsed.username)
  return `${parsed.hostname.toLowerCase()}:${parsed.port || '5432'}/${name}`
}

/** Where production builds record the databases they migrate. */
const PRODUCTION = 'fairgarden_production_databases'

/** The databases production builds have recorded migrating, or undefined when none has. */
const productionDatabases = async (pool: MigrationPool): Promise<Set<string> | undefined> => {
  const client = await pool.connect()
  try {
    const { rows } = await client.query('select to_regclass($1) is not null as exists', [PRODUCTION])
    if (!rows[0]?.exists) return undefined
    const { rows: found } = await client.query(`select identity from ${PRODUCTION}`)
    return new Set(found.map((row: { identity: string }) => row.identity))
  } finally {
    client.release()
  }
}

const recordProduction = async (pool: MigrationPool, identity: string): Promise<void> => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    try {
      // Two production builds at once would otherwise both create the table.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [PRODUCTION])
      await client.query(
        `create table if not exists ${PRODUCTION} (identity text primary key, recorded_at timestamptz not null default now())`
      )
      await client.query(
        `insert into ${PRODUCTION} (identity) values ($1) on conflict (identity) do update set recorded_at = now()`,
        [identity]
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    }
  } finally {
    client.release()
  }
}

/** What each database has yet to run that its app's code expects: pending migrations, and applied ones since edited. */
export const behind = (results: MigrateResult[]): Array<{ result: MigrateResult; tags: string[] }> =>
  results.flatMap((result) => {
    const tags = (result.status ?? [])
      .filter((row) => row.state === 'pending' || row.state === 'edited')
      .map((row) => (row.state === 'edited' ? `${row.tag} (edited since it ran)` : row.tag))
    return tags.length > 0 ? [{ result, tags }] : []
  })

export interface MigrateOptions {
  action: MigrateAction
  /** As part of a build: decide by `inBuild`, and let an app without a database pass. */
  build?: boolean
  env?: Env
  /** How to reach a database; a single-connection `pg` pool by default. */
  connect?: (url: string) => Promise<MigrationPool & { end(): Promise<void> }>
}

const connectWithPg = async (url: string): Promise<MigrationPool & { end(): Promise<void> }> => {
  const { default: pg } = await import('pg')
  // One connection: the lock belongs to its session.
  return new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 15_000 })
}

export class MigrateError extends Error {}

/** Run `action` against every target's database, one after another. */
export const runMigrations = async (
  targets: Migrations[],
  { action, build = false, env = process.env, connect = connectWithPg }: MigrateOptions
): Promise<MigrateResult[]> => {
  const results: MigrateResult[] = []
  for (const target of targets) {
    const database = databaseOf(target.database, env)
    if (!database) {
      // Only a build on a host with nowhere else to put it has to have one:
      // anywhere else the app starts its embedded database, which migrates
      // itself.
      if (build && !env.VERCEL) {
        results.push({ target, database, changed: [], skipped: 'no database is set; its embedded one migrates itself' })
        continue
      }
      throw new MigrateError(
        `No database for ${target.name}: set ${target.database[0]}` +
          (target.database.length > 1 ? `, or ${target.database.slice(1).join(' or ')}` : '') +
          (env.VERCEL ? ' — connecting Neon sets DATABASE_URL.' : '.')
      )
    }

    let pool: Awaited<ReturnType<typeof connect>> | undefined
    try {
      pool = await connect(database.url)
      if (action.kind === 'status') {
        results.push({ target, database, changed: [], status: await status(pool, target.directory, target) })
      } else if (action.kind === 'rollback') {
        const changed = await rollback(pool, target.directory, target, { steps: action.steps, to: action.to })
        results.push({ target, database, changed })
      } else {
        const identity = databaseIdentity(database.url)
        let note: string | undefined
        // A preview told to migrate does, unless its database is the one
        // production migrates: then its migrations would reach production
        // before the branch does, under the release production runs.
        if (build && env.VERCEL_ENV === 'preview') {
          const production = await productionDatabases(pool)
          if (production?.has(identity)) {
            throw new Error(
              `this preview's database (${identity}) is the one production migrates, so it is not migrated here. ` +
                'Give each preview a database of its own, or take FG_MIGRATE=build off Preview.'
            )
          }
          if (!production) note = 'no production build has recorded its database here yet, so whether this is it cannot be told'
        }
        const changed = await migrate(pool, target.directory, target)
        if (build && env.VERCEL_ENV === 'production') await recordProduction(pool, identity)
        results.push({ target, database, changed, ...(note ? { note } : {}) })
      }
    } catch (error) {
      throw new MigrateError(`${target.name}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      await pool?.end()
    }
  }
  return results
}
