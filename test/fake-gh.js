#!/usr/bin/env node
// GitHub, as far as merging an upgrade goes: one repository's settings, a
// ruleset and its pull requests, in the JSON file FAKE_GH names. It refuses
// what GitHub refuses, and keeps every change that was asked for.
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
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const answer = (value) => {
  save()
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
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
      const mine = state.ruleset.bypass_actors.some(({ actor_id: id, bypass_mode: mode }) => id === 77 && mode === 'pull_request')
      answer({ ...state.ruleset, current_user_can_bypass: mine ? 'pull_requests_only' : 'never' })
    }
  } else if (/\/rules\/branches\/main$/.test(path)) answer(state.ruleset.rules.map((rule) => ({ ...rule, ruleset_id: 9, ruleset_source_type: 'Repository' })))
  else if (method === 'PATCH') {
    state.allow_merge_commit = option('-F') === 'allow_merge_commit=true'
    state.log.push(`merge commits ${state.allow_merge_commit ? 'on' : 'off'}`)
    answer('')
  } else answer({ allow_merge_commit: state.allow_merge_commit, permissions: { admin: state.admin } })
} else if (command === 'pr') {
  const [verb, number] = args
  const pull = state.pulls.find((each) => String(each.number) === number)
  if (verb === 'list' && args.includes('--head')) answer(state.pulls.find(({ headRefName }) => headRefName === option('--head'))?.url ?? '')
  else if (verb === 'list') answer(state.pulls.map((each) => ({ ...each, headRefOid: git('rev-parse', each.headRefName) })))
  else if (verb === 'create') {
    const next = { number: state.pulls.length + 12, url: `https://github.com/acme/org/pull/${state.pulls.length + 12}`, headRefName: option('--head'), isDraft: args.includes('--draft'), isCrossRepository: false, mergeable: 'MERGEABLE', statusCheckRollup: [], body: option('--body') }
    state.pulls.push(next)
    answer(`${next.url}\n`)
  } else if (verb === 'ready') {
    pull.isDraft = args.includes('--undo')
    state.log.push(pull.isDraft ? 'draft' : 'ready')
    answer('')
  } else if (verb === 'merge') {
    const bypasses = args.includes('--admin') && state.ruleset.bypass_actors.some(({ actor_id: id }) => id === 77)
    if (state.refuseMerge) fail('GraphQL: something went wrong')
    if (pull.isDraft) fail('Pull Request is still a draft')
    if (args.includes('--merge') && !state.allow_merge_commit) fail('Merge commits are not allowed on this repository.')
    if (!bypasses) fail('Repository rule violations found')
    const head = git('rev-parse', pull.headRefName)
    if (option('--match-head-commit') !== head) fail('Head branch was modified')
    const tree = git('merge-tree', '--write-tree', 'main', head)
    git('update-ref', 'refs/heads/main', git('commit-tree', tree, '-p', 'main', '-p', head, '-m', 'Merge pull request'))
    state.pulls = state.pulls.filter((each) => each !== pull)
    state.log.push('merged')
    answer('')
  }
}
