#!/usr/bin/env node
// GitHub, as far as merging an upgrade goes: one repository's settings, a
// ruleset and its pull requests, in the JSON file FAKE_GH names. It refuses
// what GitHub refuses, and keeps every change that was asked for. As the
// repository's update hook, it refuses a push to main nobody is let past for.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const file = process.env.FAKE_GH
const state = JSON.parse(readFileSync(file, 'utf8'))
const save = () => writeFileSync(file, JSON.stringify(state))
const fail = (message) => {
  save()
  process.stderr.write(`${message}\n`)
  process.exit(1)
}
const [command, ...args] = process.argv.slice(2)

if (command === 'refs/heads/main') {
  const passes = state.ruleset.bypass_actors.some(({ actor_id: id, bypass_mode: mode }) => id === 77 && mode === 'always')
  if (state.refusePush) fail('GitHub is away')
  if (!passes) fail('GH013: Repository rule violations found for refs/heads/main.')
  state.log.push('pushed')
  save()
  process.exit(0)
}
if (command?.startsWith('refs/heads/')) {
  // Where every branch has to be signed.
  if (state.refuseUnsigned && execFileSync('git', ['log', '-1', '--format=%s', args[1]], { encoding: 'utf8' }).includes('[skip ci]')) fail('GH013: Commits must have verified signatures.')
  process.exit(0)
}
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const answer = (value) => {
  save()
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
}
/** Whether main has everything of a pull request's branch. */
const merged = ({ headRefName }) => {
  try {
    git('merge-base', '--is-ancestor', headRefName, 'main')
    return true
  } catch {
    return false
  }
}
const git = (...rest) => execFileSync('git', rest, { cwd: state.origin, encoding: 'utf8' }).trim()

if (command === 'api') {
  const method = option('-X') ?? 'GET'
  const path = args.find((arg) => /^(repos\/|user$)/.test(arg))
  const body = args.includes('--input') ? JSON.parse(readFileSync(0, 'utf8')) : undefined
  if (path === 'user') answer({ id: 77 })
  else if (/\/rulesets\/\d+$/.test(path)) {
    if (method === 'PUT') {
      state.log.push(`bypass ${JSON.stringify(body.bypass_actors.map(({ actor_type: type, actor_id: id, bypass_mode: mode }) => `${type} ${id} ${mode}`))}`)
      if (state.refusePut?.length && state.refusePut.shift()) fail('HTTP 502')
      Object.assign(state.ruleset, body)
      if (state.clobbers) state.ruleset.rules = []
      state.clobbers = false
      answer('')
    } else {
      // A change can take a moment to show.
      const shown = state.slow ? { ...state.ruleset, bypass_actors: state.before ?? [] } : state.ruleset
      if (state.slow) state.slow -= 1
      answer({ ...shown, current_user_can_bypass: state.ruleset.bypass_actors.some(({ actor_id: id }) => id === 77) ? 'always' : 'never' })
    }
  } else if (/\/statuses\/\w+$/.test(path)) {
    if (state.refuseStatus) fail('HTTP 403')
    const fields = Object.fromEntries(args.flatMap((arg, at) => (args[at - 1] === '-f' ? [[arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]] : [])))
    state.statuses = { ...state.statuses, [path.split('/').at(-1)]: fields }
    state.log.push(`status ${fields.state}`)
    answer(args.includes('--silent') ? '' : fields)
  } else if (/\/commits\/\w+\/status$/.test(path)) {
    // What the --jq that is asked for makes of it.
    const status = state.statuses?.[path.split('/').at(-2)]
    answer(status && args.at(-1).includes(status.context) ? status.state : '')
  } else if (/\/rules\/branches\/main$/.test(path)) answer(state.ruleset.rules.map((rule) => ({ ...rule, ruleset_id: 9, ruleset_source_type: 'Repository' })))
  else {
    // Nothing here is to change anything else, so if it asks to, it shows.
    if (method !== 'GET') state.log.push(`${method} ${path}`)
    if (option('--jq')?.startsWith('.parent.full_name')) answer(state.parent ?? '')
    else answer({ permissions: { admin: state.admin }, delete_branch_on_merge: true })
  }
} else if (command === 'pr') {
  const [verb, number] = args
  const pull = state.pulls.find((each) => String(each.number) === number)
  if (verb === 'list' && args.includes('--head')) answer(state.pulls.find(({ headRefName }) => headRefName === option('--head'))?.url ?? '')
  // One that main has the head of is merged, whoever put it there.
  else if (verb === 'list') answer(state.pulls.flatMap((each) => (merged(each) ? [] : [{ ...each, headRefOid: git('rev-parse', each.headRefName) }])))
  else if (verb === 'merge') {
    // Only this of it: nothing here merges one by that.
    if (!args.includes('--disable-auto')) fail('Not this way')
    if (state.refuseAuto) fail('HTTP 502')
    pull.autoMergeRequest = null
    state.log.push('auto-merge off')
    answer('')
  } else if (verb === 'create') {
    // It has to have something to merge, though that may be empty.
    if (state.refuseCreate) fail('HTTP 502')
    if (git('rev-list', '--count', `main..${option('--head')}`) === '0') fail('No commits between main and it')
    const next = { number: state.pulls.length + 12, url: `https://github.com/acme/org/pull/${state.pulls.length + 12}`, headRefName: option('--head'), isDraft: args.includes('--draft'), isCrossRepository: false, mergeable: 'MERGEABLE', statusCheckRollup: [], body: option('--body'), openedWith: git('log', '-1', '--format=%s', option('--head')) }
    state.pulls.push(next)
    answer(`${next.url}\n`)
  } else if (verb === 'ready') {
    pull.isDraft = args.includes('--undo')
    state.log.push(pull.isDraft ? 'draft' : 'ready')
    answer('')
  }
}
