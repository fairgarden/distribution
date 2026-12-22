import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { composesApps, packageDir } from './packages.ts'

/**
 * Say when a deployment was made, and from which commit, to an app that goes
 * by it.
 *
 * A build cannot say it: turbo gives back an earlier one where nothing it reads
 * has changed, and with it whatever that one said of the time. So an app names
 * a file its build leaves, `fairgarden.deployed` in its package.json, and this
 * writes it after turbo, on every deployment, where the migrations run too.
 * The build has to leave one there, if only `{}`, for it to be among the files
 * a deployment takes along.
 */

/** What is written there. */
export interface Deployed {
  /**
   * When the deployment began, RFC 3339: of two that build at once, the one
   * started last is the later, though it may well be the first to finish.
   */
  at: string
  /** The commit it was made from, where that is known. */
  commit?: string
}

type Env = Record<string, string | undefined>

const readManifest = (root: string): { name?: string; fairgarden?: { deployed?: unknown }; dependencies?: Record<string, string> } | undefined => {
  try {
    return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** The files to say it in, from where the build runs: the app's own, or those of each app a monolith mounts. */
export const deployedFiles = (root: string): string[] => {
  const own = readManifest(root)
  const mounted = composesApps(root) ? Object.keys(own?.dependencies ?? {}).flatMap((name) => packageDir(root, name) ?? []) : []
  const files = [own, ...mounted.map(readManifest)].flatMap((manifest) => {
    const file = manifest?.fairgarden?.deployed
    if (file === undefined) return []
    const inside = typeof file === 'string' && file !== '' && !path.isAbsolute(file) && !file.split(/[\\/]/).includes('..')
    if (!inside) throw new Error(`${manifest?.name ?? root} names in fairgarden.deployed what is no file inside the project.`)
    return [path.normalize(file as string)]
  })
  return [...new Set(files)]
}

/** Between the check before a build and what comes after it. */
const STARTED = path.join('node_modules', '.cache', 'fg-dist', 'started')

/** Note that a deployment begins: before turbo, where the environment is checked. */
export const startDeployment = (root: string, now = new Date()): void => {
  if (deployedFiles(root).length === 0) return
  const file = path.join(root, STARTED)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, now.toISOString())
}

/** When it began, asked once: a build host keeps the folder for the next one. */
const startedAt = (root: string): string | undefined => {
  const file = path.join(root, STARTED)
  if (!existsSync(file)) return undefined
  const at = readFileSync(file, 'utf8')
  rmSync(file, { force: true })
  return Number.isNaN(Date.parse(at)) ? undefined : at
}

/** The commit being deployed: Vercel says, and anywhere else git does. */
const commitOf = (root: string, env: Env): string | undefined => {
  let commit = env.VERCEL_GIT_COMMIT_SHA?.trim()
  if (!commit) {
    try {
      commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      // No git here, or nobody's repository.
    }
  }
  return commit && /^[a-f0-9]{40,64}$/.test(commit) ? commit : undefined
}

/** Say it, in each file the build left for it. Returns what was said, and where. */
export const markDeployed = (root: string, env: Env = process.env, now = new Date()): (Deployed & { files: string[] }) | undefined => {
  const files = deployedFiles(root).filter((file) => existsSync(path.join(root, file)))
  if (files.length === 0) return undefined
  const commit = commitOf(root, env)
  const deployed: Deployed = { at: startedAt(root) ?? now.toISOString(), ...(commit ? { commit } : {}) }
  for (const file of files) writeFileSync(path.join(root, file), `${JSON.stringify(deployed)}\n`)
  return { ...deployed, files }
}
