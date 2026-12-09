import { spawnSync } from 'node:child_process'

/**
 * The Vercel CLI, for a distribution's environment.
 *
 * Through the CLI rather than the REST API, so it signs in however the CLI is
 * signed in: `vercel login` on a workstation, `VERCEL_TOKEN` in CI. Values go
 * in on standard input, never as arguments, which any process can read.
 */

export interface VercelProject {
  /** The project's name or ID. */
  project: string
  /** The team it belongs to, when not the signed-in account's own. */
  scope?: string
}

export interface VercelVariable {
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

/** `VERCEL_CLI`, else `vercel` on the PATH, else the latest from npm. */
const command = (): [string, string[]] => {
  if (process.env.VERCEL_CLI) return [process.env.VERCEL_CLI, []]
  if (spawnSync('vercel', ['--version'], { stdio: 'ignore' }).status === 0) return ['vercel', []]
  return ['npx', ['--yes', 'vercel@latest']]
}

const run = (target: VercelProject, args: string[], input?: string): string => {
  const [bin, prefix] = command()
  const result = spawnSync(bin, [...prefix, ...args, ...(target.scope ? ['--scope', target.scope] : [])], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw new VercelError(`Could not run the Vercel CLI: ${result.error.message}`)
  if (result.status !== 0) {
    throw new VercelError(`\`vercel ${args[0]} ${args[1] ?? ''}\` failed:\n${(result.stderr || result.stdout).trim()}`)
  }
  return result.stdout
}

/** The variables set for `environment`, other than a single branch's. */
export const listVariables = (target: VercelProject, environment: string): Map<string, VercelVariable> => {
  const out = run(target, ['env', 'list', environment, '--project', target.project, '--json'])
  const { envs } = JSON.parse(out) as {
    envs: Array<{
      key: string
      value?: string
      type: string
      decrypted?: boolean
      target?: string[] | string
      gitBranch?: string
      updatedAt?: number
      createdAt?: number
    }>
  }
  const found = new Map<string, VercelVariable>()
  for (const variable of envs) {
    const targets = Array.isArray(variable.target) ? variable.target : [variable.target]
    if (variable.gitBranch || !targets.includes(environment)) continue
    found.set(variable.key, {
      // What the CLI lists of an encrypted variable is the ciphertext: taken
      // for its value, a slot pointer named no slot, and every secret looked unset.
      value: variable.type === 'plain' || variable.decrypted === true ? variable.value : undefined,
      type: variable.type,
      updatedAt: variable.updatedAt ?? variable.createdAt ?? 0,
      targets: targets.filter((each): each is string => Boolean(each)),
    })
  }
  return found
}

export const addVariable = (
  target: VercelProject,
  name: string,
  environment: string,
  value: string,
  { sensitive }: { sensitive: boolean }
): void => {
  run(
    target,
    ['env', 'add', name, environment, '--project', target.project, '--yes', sensitive ? '--sensitive' : '--no-sensitive'],
    value
  )
}

/**
 * Vercel keeps a variable's visibility on update unless told otherwise, so a
 * secret is said to be one every time: one first added readable becomes
 * sensitive now, rather than take its new value readable too.
 */
export const updateVariable = (
  target: VercelProject,
  name: string,
  environment: string,
  value: string,
  { sensitive = false }: { sensitive?: boolean } = {}
): void => {
  run(
    target,
    ['env', 'update', name, environment, '--project', target.project, '--yes', ...(sensitive ? ['--sensitive'] : [])],
    value
  )
}

/** Set it, whether it is there or not; `exists` says which, from a listing. */
export const setVariable = (
  target: VercelProject,
  name: string,
  environment: string,
  value: string,
  { sensitive, exists }: { sensitive: boolean; exists: boolean }
): void => {
  if (exists) updateVariable(target, name, environment, value, { sensitive })
  else addVariable(target, name, environment, value, { sensitive })
}

export const removeVariable = (target: VercelProject, name: string, environment: string): void => {
  run(target, ['env', 'remove', name, environment, '--project', target.project, '--yes'])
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
export const productionDeployment = (target: VercelProject): LiveDeployment | undefined => {
  const project = JSON.parse(run(target, ['api', `/v9/projects/${encodeURIComponent(target.project)}`, '--raw'])) as {
    targets?: { production?: { id?: string } }
  }
  const id = project.targets?.production?.id
  if (!id) return undefined
  const deployment = JSON.parse(run(target, ['api', `/v13/deployments/${encodeURIComponent(id)}`, '--raw'])) as {
    createdAt?: number
  }
  // Not knowing when is taking it to be older than anything set since.
  return { id, createdAt: deployment.createdAt ?? 0 }
}

/** Build `deployment` again with the variables as they are now, and wait for it. */
export const redeploy = (target: VercelProject, deployment: string): string =>
  run(target, ['redeploy', deployment, '--target', 'production']).trim()
