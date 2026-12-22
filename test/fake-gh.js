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
  } else if (/\/rules\/branches\/main$/.test(path)) answer(state.ruleset.rules.map((rule) => ({ ...rule, ruleset_id: 9, ruleset_source_type: 'Repository' })))
  else {
    // Nothing here is to change anything else, so if it asks to, it shows.
    if (method !== 'GET') state.log.push(`${method} ${path}`)
    answer({ permissions: { admin: state.admin }, delete_branch_on_merge: true })
  }
} else if (command === 'pr') {
  const [verb, number] = args
  const pull = state.pulls.find((each) => String(each.number) === number)
  if (verb === 'list' && args.includes('--head')) answer(state.pulls.find(({ headRefName }) => headRefName === option('--head'))?.url ?? '')
  // One that main has the head of is merged, whoever put it there.
  else if (verb === 'list') answer(state.pulls.flatMap((each) => (merged(each) ? [] : [{ ...each, headRefOid: git('rev-parse', each.headRefName) }])))
  else if (verb === 'create') {
    const next = { number: state.pulls.length + 12, url: `https://github.com/acme/org/pull/${state.pulls.length + 12}`, headRefName: option('--head'), isDraft: args.includes('--draft'), isCrossRepository: false, mergeable: 'MERGEABLE', statusCheckRollup: [], body: option('--body') }
    state.pulls.push(next)
    answer(`${next.url}\n`)
  } else if (verb === 'ready') {
    pull.isDraft = args.includes('--undo')
    state.log.push(pull.isDraft ? 'draft' : 'ready')
    answer('')
  }
}
