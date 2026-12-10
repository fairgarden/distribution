import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * Vercel's REST API, for a distribution's environment.
 *
 * Signed in with `VERCEL_TOKEN` where it is set — CI — and otherwise as the
 * Vercel CLI is: its saved login, which the CLI refreshes once it has expired.
 * The API rather than the CLI itself, whose output changes shape between
 * releases and which asks a person to confirm what a script cannot.
 */

export interface VercelProject {
  /** The project's name or ID. */
  project: string
  /** The team it belongs to, when not the signed-in account's own. */
  scope?: string
}

export interface VercelVariable {
  /** What the API knows it by: what it is changed and removed by. */
  id: string
  /**
   * Undefined where the listing does not show it: a sensitive variable, which
   * cannot be read back, and an encrypted one, which it lists still encrypted.
   */
  value: string | undefined
  type: string
  /** When it was last set, which Vercel says even of a sensitive variable. */
  updatedAt: number
  /** Every environment it is set for: one record, changed or removed for all of them at once. */
  targets: string[]
}

export class VercelError extends Error {}

/** Where the API is: Vercel's, unless a test stands in for it. */
const api = (): string => (process.env.VERCEL_API_URL ?? 'https://api.vercel.com').replace(/\/+$/, '')

/** `VERCEL_CLI`, else `vercel` on the PATH, else the latest from npm. */
const command = (): [string, string[]] => {
  if (process.env.VERCEL_CLI) return [process.env.VERCEL_CLI, []]
  if (spawnSync('vercel', ['--version'], { stdio: 'ignore' }).status === 0) return ['vercel', []]
  return ['npx', ['--yes', 'vercel@latest']]
}

/** Where the CLI may keep its login, in the order it looks. */
const cliDirectories = (): string[] => {
  const home = homedir()
  return [
    path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'com.vercel.cli'),
    path.join(home, 'Library', 'Application Support', 'com.vercel.cli'),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'com.vercel.cli', 'Data'), path.join(process.env.APPDATA, 'com.vercel.cli')] : []),
    path.join(home, '.vercel'),
    path.join(home, '.now'),
  ]
}

const readJson = (file: string): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

interface Login {
  token: string
  /** The team to act in when a project names none: the CLI's current one. */
  teamId?: string
}

let signedIn: Login | undefined

/** The token to call the API with, and the team it acts in by default. */
const login = (): Login => {
  if (signedIn) return signedIn
  const token = process.env.VERCEL_TOKEN?.trim()
  if (token) return (signedIn = { token, teamId: process.env.VERCEL_ORG_ID?.trim() || undefined })

  const dir = cliDirectories().find((each) => existsSync(path.join(each, 'auth.json')))
  if (!dir) throw new VercelError('Not signed in to Vercel: run `vercel login`, or set VERCEL_TOKEN.')
  const auth = () => readJson(path.join(dir, 'auth.json')) as { token?: string; expiresAt?: number }
  let saved = auth()
  // A login's token lasts hours; the CLI refreshes it whenever it runs.
  if (typeof saved.expiresAt === 'number' && saved.expiresAt * 1000 < Date.now() + 60_000) {
    const [bin, prefix] = command()
    spawnSync(bin, [...prefix, 'whoami'], { stdio: 'ignore' })
    saved = auth()
    if (typeof saved.expiresAt === 'number' && saved.expiresAt * 1000 < Date.now()) {
      throw new VercelError('The Vercel login has expired: run `vercel login`, or set VERCEL_TOKEN.')
    }
  }
  if (!saved.token) throw new VercelError('Not signed in to Vercel: run `vercel login`, or set VERCEL_TOKEN.')
  const { currentTeam } = readJson(path.join(dir, 'config.json')) as { currentTeam?: string }
  return (signedIn = { token: saved.token, teamId: currentTeam })
}

const request = async <T>(
  target: VercelProject,
  method: string,
  pathname: string,
  body?: unknown
): Promise<T> => {
  const { token, teamId } = login()
  const url = new URL(`${api()}${pathname}`)
  // The project's team, or the one the login acts in.
  if (target.scope) url.searchParams.set('slug', target.scope)
  else if (teamId) url.searchParams.set('teamId', teamId)
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) {
    let message = text.trim()
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message
    } catch {
      // Not JSON: as it came.
    }
    throw new VercelError(`Vercel refused ${method} ${pathname}: ${response.status} ${message}`)
  }
  return (text ? JSON.parse(text) : undefined) as T
}

const projectPath = (target: VercelProject): string => `/projects/${encodeURIComponent(target.project)}`

/** The variables set for `environment`, other than a single branch's. */
export const listVariables = async (target: VercelProject, environment: string): Promise<Map<string, VercelVariable>> => {
  const { envs } = await request<{
    envs: Array<{
      id: string
      key: string
      value?: string
      type: string
      decrypted?: boolean
      target?: string[] | string
      gitBranch?: string
      updatedAt?: number
      createdAt?: number
    }>
  }>(target, 'GET', `/v10${projectPath(target)}/env`)
  const found = new Map<string, VercelVariable>()
  for (const variable of envs) {
    const targets = Array.isArray(variable.target) ? variable.target : [variable.target]
    if (variable.gitBranch || !targets.includes(environment)) continue
    found.set(variable.key, {
      id: variable.id,
      // What is listed of an encrypted variable is the ciphertext: taken for
      // its value, a slot pointer named no slot, and every secret looked unset.
      value: variable.type === 'plain' || variable.decrypted === true ? variable.value : undefined,
      type: variable.type,
      updatedAt: variable.updatedAt ?? variable.createdAt ?? 0,
      targets: targets.filter((each): each is string => Boolean(each)),
    })
  }
  return found
}

/**
 * Set it, whether it is there or not: `existing` is its record, from a
 * listing, when it is. Vercel keeps a variable's visibility on update unless
 * told otherwise, so a secret is said to be one every time: one first added
 * readable becomes sensitive now, rather than take its new value readable too.
 */
export const setVariable = async (
  target: VercelProject,
  name: string,
  environment: string,
  value: string,
  { sensitive, existing }: { sensitive: boolean; existing: VercelVariable | undefined }
): Promise<void> => {
  if (existing) {
    await request(target, 'PATCH', `/v9${projectPath(target)}/env/${encodeURIComponent(existing.id)}`, {
      value,
      ...(sensitive ? { type: 'sensitive' } : {}),
    })
    return
  }
  await request(target, 'POST', `/v10${projectPath(target)}/env`, {
    key: name,
    value,
    type: sensitive ? 'sensitive' : 'encrypted',
    target: [environment],
  })
}

export const removeVariable = async (target: VercelProject, variable: VercelVariable): Promise<void> => {
  await request(target, 'DELETE', `/v9${projectPath(target)}/env/${encodeURIComponent(variable.id)}`)
}

export interface LiveDeployment {
  id: string
  /** When it was made: it runs with the variables as they were then. */
  createdAt: number
}

/**
 * The deployment serving production now — after an instant rollback, not the
 * newest — which redeploying applies new values to without undoing it.
 */
export const productionDeployment = async (target: VercelProject): Promise<LiveDeployment | undefined> => {
  const project = await request<{ targets?: { production?: { id?: string } } }>(target, 'GET', `/v9${projectPath(target)}`)
  const id = project.targets?.production?.id
  if (!id) return undefined
  const deployment = await request<{ createdAt?: number }>(target, 'GET', `/v13/deployments/${encodeURIComponent(id)}`)
  // Not knowing when is taking it to be older than anything set since.
  return { id, createdAt: deployment.createdAt ?? 0 }
}

/** How long a redeploy may take, and how often to look. */
const REDEPLOY_TIMEOUT = 30 * 60_000
const POLL = Number(process.env.FG_VERCEL_POLL_MS ?? 5_000)

/** Build `deployment` again with the variables as they are now, and wait for it to serve production. */
export const redeploy = async (target: VercelProject, deployment: string): Promise<string> => {
  const created = await request<{ id: string; url?: string; readyState?: string }>(target, 'POST', '/v13/deployments', {
    name: target.project,
    project: target.project,
    deploymentId: deployment,
    target: 'production',
  })
  const started = Date.now()
  let state = created
  while (state.readyState !== 'READY') {
    if (state.readyState === 'ERROR' || state.readyState === 'CANCELED') {
      throw new VercelError(`Redeploying production in ${target.project} failed: ${state.readyState.toLowerCase()}.`)
    }
    if (Date.now() - started > REDEPLOY_TIMEOUT) {
      throw new VercelError(`Redeploying production in ${target.project} took over 30 minutes: see ${created.url ?? created.id}.`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL))
    state = await request(target, 'GET', `/v13/deployments/${encodeURIComponent(created.id)}`)
  }
  return state.url ? `https://${state.url}` : created.id
}
