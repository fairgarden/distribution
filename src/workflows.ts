import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import semver from 'semver'
import { fileURLToPath } from 'node:url'
import { submodules } from './submodules.ts'
import { CHANGELOG, newChangelog } from './changelog.ts'
import type { Files } from './scaffold.ts'

/**
 * The publishing workflow a module carries.
 *
 * A module releases on its own schedule, so the workflow lives in the module
 * rather than the distribution. Authentication is npm trusted publishing over
 * OIDC — there is no token to leak, and the package must already exist on npm
 * with a trusted publisher pointing at this repository and this file.
 */
export const publishWorkflow = (packageName: string): Files => ({
  '.github/workflows/publish.yml': `name: Publish

# npm trusted publishing is configured against one workflow file per package,
# so canary and release both live here. There is no npm token: the package must
# already exist on npm with a trusted publisher pointing at this repository and
# this file. Bootstrap a new package by publishing it once from a workstation,
# then configure trusted publishing on npmjs.com.

on:
  push:
    branches:
      - main
  schedule:
    - cron: '0 0 * * *' # Daily at midnight UTC
  workflow_dispatch:
    inputs:
      dist-tag:
        description: 'npm dist tag to publish the release to'
        required: false
        type: string
        default: 'latest'
      dry-run:
        description: 'Pack and validate without publishing'
        required: false
        type: boolean
        default: false

permissions: {}

concurrency:
  group: publish-\${{ github.ref }}
  cancel-in-progress: false

jobs:
  canary:
    name: Publish canary
    # Lockfile bumps do not warrant a canary; and a fork has nothing of its own to publish.
    if: >
      github.event.repository.fork != true
      && (github.event_name == 'schedule'
      || (github.event_name == 'push' && github.event.head_commit.author.name != 'renovate[bot]'))
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # Required for provenance and trusted publishing
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false

      - name: Prepare for publishing
        uses: ./.github/actions/publish-prepare

      - name: Stamp the canary version
        id: canary
        # \`fg-dist canary\` works out the version and whether there is anything
        # to publish: a canary records the commit it was built from, so a
        # nightly run with nothing new is a no-op rather than a version bump.
        run: pnpm run canary

      - name: Publish to npm
        if: steps.canary.outputs.skip != 'true'
        # Provenance only where npm will generate it: it refuses for anything
        # not published publicly, and refusing is a failed publish.
        run: |
          if [ "\${{ steps.canary.outputs.provenance }}" = "true" ]; then
            npm publish --tag canary --provenance
          else
            npm publish --tag canary
          fi

      - name: Summary
        run: |
          if [ "\${{ steps.canary.outputs.skip }}" = "true" ]; then
            echo "\\\`\${{ steps.canary.outputs.version }}\\\` is already the canary for this commit." >> "\$GITHUB_STEP_SUMMARY"
          else
            echo "Published \\\`${packageName}@\${{ steps.canary.outputs.version }}\\\` to the \\\`canary\\\` tag." >> "\$GITHUB_STEP_SUMMARY"
          fi

  release:
    name: Publish release
    if: github.event.repository.fork != true && github.event_name == 'workflow_dispatch'
    runs-on: ubuntu-latest
    permissions:
      contents: write # Required for pushing the tag and creating the release
      id-token: write # Required for provenance and trusted publishing
      actions: write # Required to run open pull requests' changelog check again
      pull-requests: read # Required to find them
    environment:
      name: npm-publish
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          fetch-depth: 0 # \`gh release create --generate-notes\` needs history

      - name: Prepare for publishing
        uses: ./.github/actions/publish-prepare

      - name: Resolve version
        id: version
        # Refuses when the version is already on npm: main is meant to carry the
        # next unreleased version, so finding it published means \`fg-dist
        # release\` has not run since the last one.
        run: pnpm run release:check

      - name: Publish to npm
        env:
          DIST_TAG: \${{ inputs.dist-tag }}
          # npm refuses provenance for anything not published publicly.
          PROVENANCE: \${{ steps.version.outputs.provenance }}
          DRY_RUN: \${{ inputs.dry-run }}
        run: |
          flags="--tag \$DIST_TAG"
          [ "\$PROVENANCE" = "true" ] && flags="\$flags --provenance"
          [ "\$DRY_RUN" = "true" ] && flags="\$flags --dry-run"
          npm publish \$flags

      - name: Tag and create the GitHub release
        if: inputs.dry-run != true
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          TAG: \${{ steps.version.outputs.tag }}
        run: |
          git tag "\$TAG"
          git push origin "\$TAG"
          # The notes are the changelog's section for this version, written as
          # each pull request merged; GitHub's own where there is none.
          if pnpm run --silent changelog notes > "\$RUNNER_TEMP/notes.md"; then
            notes="--notes-file \$RUNNER_TEMP/notes.md"
          else
            notes="--generate-notes"
          fi
          gh release create "\$TAG" --title "\$TAG" \$notes --verify-tag

      - name: Hold pull requests until the next version
        if: inputs.dry-run != true
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        # Anything merged now would be noted under a version already out. Each
        # open pull request's changelog check runs again, sees the release and
        # refuses it — until \`pnpm next-version\` starts the next version and the
        # branch catches up with it.
        run: pnpm run changelog hold

      - name: Summary
        run: |
          echo "Published \\\`${packageName}@\${{ steps.version.outputs.version }}\\\` to the \\\`\${{ inputs.dist-tag }}\\\` tag." >> "\$GITHUB_STEP_SUMMARY"
          echo "Pull requests are held until the next version starts: run \\\`pnpm next-version\\\` and merge what it opens." >> "\$GITHUB_STEP_SUMMARY"
`,

  '.github/actions/publish-prepare/action.yml': `name: Prepare for publishing
description: Install dependencies and build, so the package is ready to publish.

# Kept as an action rather than repeated steps: npm trusted publishing pins one
# workflow file per package, so the canary and release jobs both have to share
# this.

runs:
  using: composite
  steps:
    # Pin these to a commit sha once Renovate is watching the repository. The
    # checkout in the workflow is pinned already, because it handles credentials.
    #
    # No \`version\` here: the \`packageManager\` field in package.json is what
    # pins pnpm, and giving both makes this action refuse to choose.
    - uses: pnpm/action-setup@v4

    - uses: actions/setup-node@v4
      with:
        # Inline rather than \`node-version-file\`, so this action works in a
        # repository that has no \`.nvmrc\`.
        node-version: 22
        # No \`registry-url\`. Given one, setup-node writes an .npmrc
        # with \`_authToken=\${NODE_AUTH_TOKEN}\` and, with no token to put
        # there, exports a placeholder. npm then publishes with that instead of
        # exchanging the Actions OIDC token, and the registry answers
        # \`E404 Not Found - PUT\`. Trusted publishing needs npm to find no
        # credentials at all; npmjs.org is the default registry anyway.

    # Trusted publishing needs npm 11.5.1 or later, which Node 22 does not ship.
    - name: Update npm
      shell: bash
      run: npm install -g npm@^11.5.1

    # Every module commits a lockfile of its own, and what is published is
    # built from exactly that.
    - name: Install
      shell: bash
      run: pnpm install --frozen-lockfile

    - name: Build
      shell: bash
      # A module that is consumed as source has nothing to build; one that ships
      # a \`dist\` does. Neither should have to edit this file.
      run: pnpm run --if-present build
`,

})

/** Steps both of a distribution's publishing jobs start with. */
const distributionSetup = (release: boolean): string => `      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          # What it publishes is read from its modules: their versions, and
          # the commits it pins.
          submodules: true${
            release
              ? '\n          fetch-depth: 0 # `gh release create --generate-notes` needs history' +
                '\n          # Kept, to push the tag and move main on.'
              : '\n          persist-credentials: false'
          }

      # No build: what a distribution publishes is its manifest and its
      # policy, not its apps.
      - uses: pnpm/action-setup@v4

      # No \`registry-url\`, and npm new enough for trusted publishing: see
      # .github/actions/publish-prepare in any module for why.
      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Update npm
        run: npm install -g npm@^11.5.1

      - name: Install
        run: pnpm install --frozen-lockfile

      # Only where fg-dist is developed in this workspace, as a module of the
      # distribution: then it is linked from its checkout, which is not built.
      # Everywhere else it is installed from npm, and this matches nothing.
      - name: Build fg-dist
        run: pnpm --filter @fairgarden/distribution --include-workspace-root run --if-present build
`

/**
 * The publishing workflow a distribution carries, for others to extend it.
 *
 * The same shape as a module's — a canary on every push to main, a release by
 * hand — but checked out with its submodules, since `fg-dist canary` and
 * `release --check` record every module's version, path, repository and
 * commit in the manifest they publish. That is what an extension checks
 * itself against and takes its own modules from.
 */
export const distributionWorkflow = (packageName: string): Files => ({
  '.github/workflows/publish.yml': `name: Publish

# Publishes this distribution for others to extend. As for a module, npm
# trusted publishing is configured against this one workflow file, and there is
# no npm token: publish once from a workstation, then configure it on npmjs.com.

on:
  push:
    branches:
      - main
  workflow_dispatch:
    inputs:
      dist-tag:
        description: 'npm dist tag to publish the release to'
        required: false
        type: string
        default: 'latest'
      dry-run:
        description: 'Pack and validate without publishing'
        required: false
        type: boolean
        default: false

permissions: {}

concurrency:
  group: publish-\${{ github.ref }}
  cancel-in-progress: false

jobs:
  canary:
    name: Publish canary
    # Not in a fork, which has nothing of its own to publish.
    if: github.event.repository.fork != true && github.event_name == 'push' && github.event.head_commit.author.name != 'renovate[bot]'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # Required for provenance and trusted publishing
    steps:
${distributionSetup(false)}
      - name: Stamp the canary version and what it ships
        id: canary
        run: pnpm run canary

      - name: Publish to npm
        if: steps.canary.outputs.skip != 'true'
        run: |
          if [ "\${{ steps.canary.outputs.provenance }}" = "true" ]; then
            npm publish --tag canary --provenance
          else
            npm publish --tag canary
          fi

  release:
    name: Publish release
    if: github.event.repository.fork != true && github.event_name == 'workflow_dispatch'
    runs-on: ubuntu-latest
    permissions:
      contents: write # Required for pushing the tag and creating the release
      id-token: write # Required for provenance and trusted publishing
      actions: write # Required to run open pull requests' changelog check again
      pull-requests: read # Required to find them
    environment:
      name: npm-publish
    steps:
${distributionSetup(true)}
      - name: Stamp what it ships
        id: version
        # Refuses when this version is on npm already, or names a month that
        # is over: \`pnpm next-version\` moves the distribution on.
        run: pnpm run release:check

      - name: Publish to npm
        env:
          DIST_TAG: \${{ inputs.dist-tag }}
          PROVENANCE: \${{ steps.version.outputs.provenance }}
          DRY_RUN: \${{ inputs.dry-run }}
        run: |
          flags="--tag \$DIST_TAG"
          [ "\$PROVENANCE" = "true" ] && flags="\$flags --provenance"
          [ "\$DRY_RUN" = "true" ] && flags="\$flags --dry-run"
          npm publish \$flags

      - name: Tag and create the GitHub release
        if: inputs.dry-run != true
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          TAG: \${{ steps.version.outputs.tag }}
        run: |
          git tag "\$TAG"
          git push origin "\$TAG"
          # The changelog's section for this version: the modules it moved,
          # and what changed in the organization's policy.
          if pnpm run --silent changelog notes > "\$RUNNER_TEMP/notes.md"; then
            notes="--notes-file \$RUNNER_TEMP/notes.md"
          else
            notes="--generate-notes"
          fi
          gh release create "\$TAG" --title "\$TAG" \$notes --verify-tag

      - name: Hold pull requests until the next version
        if: inputs.dry-run != true
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        # Anything merged now would be noted under a version already out. Each
        # open pull request's changelog check runs again, sees the release and
        # refuses it — until \`pnpm next-version\` starts the next version and the
        # branch catches up with it.
        run: pnpm run changelog hold

      - name: Summary
        run: |
          echo "Published \\\`${packageName}@\${{ steps.version.outputs.version }}\\\`." >> "\$GITHUB_STEP_SUMMARY"
          echo "Pull requests are held until the next version starts: run \\\`pnpm next-version\\\` and merge what it opens." >> "\$GITHUB_STEP_SUMMARY"
`,
  ...checkWorkflows({ submodules: true }),
})

/**
 * Everything a pull request is checked by: its changelog line, what fg-dist
 * wrote, and, in a distribution, its policy. An organization's fork of one runs
 * the last two: its rules are its own, and so is what it bumps or adds.
 */
export const checkWorkflows = ({ submodules }: { submodules: boolean }): Files => ({
  ...changelogWorkflow({ submodules }),
  ...verifyWorkflow({ submodules }),
  ...(submodules ? policiesWorkflow() : {}),
})

/** Node, pnpm, the workspace and fg-dist: what both checks run on. */
const checkSetup = `      - uses: pnpm/action-setup@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      # A module or a distribution: either commits its lockfile.
      - name: Install
        run: pnpm install --frozen-lockfile

      # Only where fg-dist is developed in this workspace — its own repository,
      # where it is the root pnpm otherwise leaves out, or a distribution's.
      - name: Build fg-dist
        run: pnpm --filter @fairgarden/distribution --include-workspace-root run --if-present build`

/** What `upgradeJob` is called, on a pull request and in a ruleset that requires it. */
export const UPGRADE_CHECK = 'Upgrade (do not squash)'

/**
 * Keeps an upgrade of a fork from being squashed: see `upgrade.ts`. No check
 * can tell how a pull request is about to be merged, so this has every upgrade
 * wait, and passes anything else. Required, it leaves an upgrade with no way in
 * but `pnpm dist upgrade --merge`, which then says here that it is merged: the
 * commit is main's from then on, and a check that failed on it would show there
 * for good.
 *
 * An upgrade is told by what it brings, commits of the distribution this is a
 * fork of that main does not have, since those are what a squash would lose:
 * not by what its branch is called, which is anybody's to choose.
 *
 * What waits is a commit status, since a job can only pass or fail. It has the
 * job's name, and where a name is required GitHub asks both of it.
 */
const upgradeJob = `
  upgrade:
    name: ${UPGRADE_CHECK}
    # In a fork, an upgrade is a pull request that brings commits of what this
    # was forked from. Squashed, git would no longer know that this repository
    # has them, and the next upgrade would conflict with this one. So it waits,
    # for as long as it is open: \`pnpm dist upgrade --merge\` merges it. Any other
    # pull request passes. Make this a required status check on main, and there
    # is no other way in.
    if: github.event.repository.fork
    runs-on: ubuntu-latest
    permissions:
      contents: read
      statuses: write # for the one that waits
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false
          fetch-depth: 0 # as far back as this and what it was forked from have in common
          filter: blob:none

      - name: See whether it is an upgrade
        env:
          GH_TOKEN: \${{ github.token }}
          HEAD: \${{ github.event.pull_request.head.sha }}
        run: |
          upstream=$(gh api "repos/$GITHUB_REPOSITORY" --jq '.parent.full_name // empty')
          if [ -n "$upstream" ] && git fetch --quiet --no-tags --filter=blob:none "https://github.com/$upstream.git" '+HEAD:refs/upstream/main' '+refs/tags/v*:refs/upstream/tags/v*'; then
            all=$(git rev-list --count "$HEAD" "^origin/$GITHUB_BASE_REF")
            own=$(git rev-list --count "$HEAD" "^origin/$GITHUB_BASE_REF" --not --glob='refs/upstream/*')
            brings=$((all - own))
          else
            # A private one cannot be read from here. Then by what \`pnpm dist upgrade\` calls its branches.
            echo "::warning::Could not read \${upstream:-what this was forked from}, so this goes by the name of the branch."
            case "$GITHUB_HEAD_REF" in
              upgrade/*) brings=1 ;;
              *) brings=0 ;;
            esac
          fi
          if [ "$brings" -eq 0 ]; then
            echo "This brings nothing of what this was forked from, so it can be merged like any other."
            exit 0
          fi
          echo "This is an upgrade. Once the other checks pass, merge it with: pnpm dist upgrade --merge"
          if ! gh api "repos/$GITHUB_REPOSITORY/statuses/$HEAD" --silent -f state=pending -f context='${UPGRADE_CHECK}' -f description='Merge it with: pnpm dist upgrade --merge'; then
            echo "::error title=Do not squash this::Once the other checks pass, merge it with: pnpm dist upgrade --merge"
            exit 1
          fi
`

/**
 * The pull request check that what fg-dist writes is still true.
 *
 * A readme's versions, a distribution's workspace overrides, its turbo tasks
 * for the policy: each is written from something else, and goes stale when
 * that moves without it. A distribution's readme says whether each pin is at a
 * release, so it is checked out with its modules' tags.
 */
export const verifyWorkflow = ({ submodules }: { submodules: boolean }): Files => ({
  '.github/workflows/verify.yml': `name: Verify

# What fg-dist writes into this repository is written from something else —
# the readme's versions from the manifests${submodules ? ' and the pins, the workspace overrides\n# from the modules, turbo\'s policy tasks from the policy' : ''} — and goes stale when
# that moves without it. This fails when one no longer says what is true, and
# names the command that brings it back. Make this job a required status check
# on main, or it only advises.${submodules ? '\n#\n# In a fork as well: a module bumped by hand there, or an app or a package\n# added, leaves the same files behind.' : ''}

on:
  pull_request:

permissions:
  contents: read

jobs:
  verify:
    name: Generated files
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false${submodules ? "\n          fetch-depth: 0 # every module's tags, which say whether its pin is a release\n          submodules: true" : ''}

${checkSetup}

      - name: Check what fg-dist writes is current
        run: pnpm run dist verify
${submodules ? upgradeJob : ''}`,
})

/**
 * The check on a distribution's policy: linted, and its tests run on top of
 * every module's rules and of any parent's.
 *
 * Documents procedure keeps as files are checked as well, where there are any:
 * one set of them, or one for each organization the distribution serves.
 */
export const policiesWorkflow = (): Files => ({
  '.github/workflows/policies.yml': `name: Policies

# The organization's rules, in policies/: that they are written well, that they
# do what their examples say on top of every service's, and of any parent's,
# and that the documents beside them say the same. In a fork as well: an
# organization that forks this keeps its rules there.

on:
  push:
    branches:
      - main
  pull_request:

permissions: {}

concurrency:
  group: policies-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  policies:
    name: Lint and test the policies
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false
          submodules: true # the services' own policies, and those of a parent it follows

      - uses: pnpm/action-setup@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Install
        run: pnpm install --frozen-lockfile

      # Only where they are developed in this workspace, as modules of the
      # distribution. Everywhere else they are installed from npm, and this
      # matches nothing.
      - name: Build what checks them
        run: pnpm --filter @fairgarden/policy --filter @fairgarden/distribution run --if-present build

      - name: Lint
        run: pnpm run dist policy lint

      - name: Test
        if: success() || failure()
        run: pnpm run dist policy test

      # Bylaws, policies and procedures kept as files: one set of them, or one
      # for each organization it serves. Nothing to check where there are none.
      - name: Check the documents
        if: success() || failure()
        run: |
          find policies -maxdepth 2 -name organization.rego -not -path '*/node_modules/*' -printf '%h\\n' | sort > "\$RUNNER_TEMP/documents"
          failed=0
          while read -r documents; do
            echo "::group::\$documents"
            pnpm --filter @fairgarden/procedure run handbook check "\$GITHUB_WORKSPACE/\$documents" || failed=1
            echo "::endgroup::"
          done < "\$RUNNER_TEMP/documents"
          exit "\$failed"
`,
})

/**
 * The workflow that rotates a distribution's generated secrets every month.
 *
 * Opt-in — `fg-dist env workflow` writes it — since it needs a Vercel token.
 */
export const rotationWorkflow = (): Files => ({
  '.github/workflows/rotate-secrets.yml': `name: Rotate secrets

# Rotates the secrets this distribution's apps generate — their session keys,
# the client secrets they sign in to one another with — with no downtime:
# each moves to a value handed out the month before, so everything serving
# accepts it already, and keeps the one before, which is still accepted until
# the next rotation. Production is redeployed, with the value for next month.
#
# Signs in to Vercel with VERCEL_TOKEN, an Actions secret. Rotating more often
# than a session lasts would sign people out; monthly is well clear of it.

on:
  schedule:
    - cron: '0 6 1 * *'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: rotate-secrets
  cancel-in-progress: false

jobs:
  rotate:
    name: Rotate secrets
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false
          submodules: true # the apps, whose package.json says what they need

${checkSetup}

      - name: Rotate, and redeploy production
        env:
          VERCEL_TOKEN: \${{ secrets.VERCEL_TOKEN }}
        run: pnpm run dist env rotate --yes
`,
})

/** Write the rotation workflow, unless there is one. Returns where, when it wrote. */
export const writeRotationWorkflow = async (
  root: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {}
): Promise<string | undefined> => {
  const [[relative, contents]] = Object.entries(rotationWorkflow())
  const full = path.join(root, relative)
  if (existsSync(full) && !force) return undefined
  if (!dryRun) {
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, contents)
  }
  return relative
}

/**
 * The pull request check that keeps a changelog current.
 *
 * Every pull request has to add a line linking itself under the version being
 * worked on — or, in a distribution, every one that changes the
 * organization's policy — so a release's notes are written, and committed,
 * before it is released. A distribution is checked out with its submodules,
 * without which its workspace does not install.
 */
export const changelogWorkflow = ({ submodules }: { submodules: boolean }): Files => ({
  '.github/workflows/changelog.yml': `name: Changelog

# Every pull request says what it changes in CHANGELOG.md, under the version
# being worked on, with a link to itself — so that version's notes are written,
# and committed, before it is released: whoever makes the change writes the
# line, and review sees it with the change. Make this job a required status
# check on main, or it only advises.
#
# A pull request that changes nothing anyone would read about — a lockfile
# bump — is labelled "skip changelog".

on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]

permissions:
  contents: read

jobs:
  changelog:
    name: Changelog entry${submodules ? "\n    # Not in a fork: the changelog is this distribution's.\n    if: github.event.repository.fork != true" : ''}
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
        with:
          persist-credentials: false
          fetch-depth: 0 # to compare with what it merges into${submodules ? '\n          submodules: true # a distribution does not install without them' : ''}

${checkSetup}

      - name: Check for a line linking this pull request
        run: pnpm run changelog check
`,
})

export interface WorkflowUpdate {
  relativePath: string
  files: string[]
  skipped: boolean
  /** Whether `private: true` was taken off, so the module can publish at all. */
  unprivated: boolean
  /** True when nothing in the manifest says what the tarball should contain. */
  missingFiles: boolean
  /** True when nothing says whether the package publishes publicly. */
  missingAccess: boolean
}

const readManifest = async (
  root: string
): Promise<Record<string, unknown> | undefined> => {
  try {
    return JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** The package whose CLI a module releases with. */
const TOOL = '@fairgarden/distribution'

/**
 * The newest release at or below `own`, given the tags of the repository it
 * runs from — or `own` itself, when it is released or there are no tags to go
 * by.
 *
 * Installed from npm, fg-dist is a release. Run from a checkout of it — a
 * distribution developing it, as fg-core does — its version is the one main is
 * working towards, which npm does not have yet, and a module given it could not
 * install. A tag is what marks a release, as everywhere else here.
 */
export const releasedFloor = (own: string, tags: string[] | undefined): string => {
  if (!tags || tags.includes(`v${own}`)) return own
  const released = tags
    .map((tag) => tag.replace(/^v/, ''))
    .filter((version) => semver.valid(version) && semver.lte(version, own))
  return semver.rsort(released)[0] ?? own
}

/** The version tags of fg-dist's own checkout, or undefined when it is not one. */
const ownTags = (dir: string): string[] | undefined => {
  const git = (args: string[]): string | undefined => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      return undefined
    }
  }
  // Installed in a distribution's node_modules, the repository git finds is
  // the distribution's, whose tags are not this package's.
  const top = git(['rev-parse', '--show-toplevel'])
  if (!top || realpathSync(top) !== realpathSync(dir)) return undefined
  return (git(['tag', '--list', 'v*']) ?? '').split('\n').filter(Boolean)
}

export interface ToolRelease {
  /** The version of fg-dist running. */
  own: string
  /** What a module is given: the newest release at or below it. */
  floor: string
}

/**
 * The fg-dist a module is given to release with.
 *
 * Read rather than written down, so a module is pinned to the CLI that set it
 * up instead of to whatever was current when this file was last edited.
 */
export const toolRelease = async (): Promise<ToolRelease | undefined> => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  const own = (await readManifest(dir))?.version
  if (typeof own !== 'string') return undefined
  return { own, floor: releasedFloor(own, ownTags(dir)) }
}

const toolVersion = async (): Promise<string | undefined> => (await toolRelease())?.floor

/**
 * The scripts the workflow calls, and a module releases by hand with.
 *
 * They are named rather than spelled out in the workflow so that every
 * module's workflow is the same file, and so `pnpm next-version` is the answer to
 * "how do I release this" wherever you are standing.
 */
export const releaseScripts = (packageName: string): Record<string, string> => {
  // The tool cannot depend on itself being published to release itself.
  const cli = packageName === TOOL ? 'node dist/cli.js' : 'fg-dist'
  return {
    // Every command, as \`pnpm dist <command>\`: the tool is a devDependency,
    // whose binary nothing puts on the PATH.
    dist: cli,
    canary: `${cli} canary`,
    // After publishing: the next development cycle, and its version.
    'next-version': `${cli} next-version`,
    'release:check': `${cli} release --check`,
    changelog: `${cli} changelog`,
  }
}

export interface ManifestChange {
  changed: boolean
  unprivated: boolean
  missingFiles: boolean
  missingAccess: boolean
}

/**
 * Give a module what it needs to publish itself.
 *
 * One pass over the manifest rather than several: a structural rewrite undoes
 * a careful textual splice, so doing both would mean the second silently
 * discarding the first's formatting. Two-space JSON is what npm and pnpm write
 * anyway.
 */
export const updateManifest = async (
  moduleRoot: string,
  packageName: string,
  version: string | undefined,
  packageManager: string | undefined,
  { write = true }: { write?: boolean } = {}
): Promise<ManifestChange> => {
  const manifest = await readManifest(moduleRoot)
  if (!manifest) {
    return { changed: false, unprivated: false, missingFiles: false, missingAccess: false }
  }

  const before = JSON.stringify(manifest)
  const updated: Record<string, unknown> = { ...manifest }

  // A private package cannot be published, which is the one thing the workflow
  // being added here is for.
  const unprivated = updated.private === true
  if (unprivated) delete updated.private

  // `pnpm/action-setup` takes its version from this field and will not run
  // without one. A module that pins its own is left alone.
  if (!updated.packageManager && packageManager) {
    updated.packageManager = packageManager
  }

  const scripts = { ...(updated.scripts as Record<string, string> | undefined) }
  // `release` was what `next-version` used to be called. The default is
  // renamed with it; a script the module wrote itself is its own.
  if (scripts.release === `${releaseScripts(packageName).dist} release`) delete scripts.release
  for (const [name, command] of Object.entries(releaseScripts(packageName))) {
    // A script the module already defines may call the tool differently on
    // purpose.
    if (!scripts[name]) scripts[name] = command
  }
  updated.scripts = scripts

  const dependencies = updated.dependencies as Record<string, string> | undefined
  const devDependencies = updated.devDependencies as Record<string, string> | undefined

  // Whichever list already has it wins; the tool is only needed to release, so
  // a module that does not already depend on it gets it as a devDependency.
  if (packageName !== TOOL && !dependencies?.[TOOL] && !devDependencies?.[TOOL] && version) {
    updated.devDependencies = { ...devDependencies, [TOOL]: `^${version}` }
  }
  // One that does is moved up to this version at least: the workflows written
  // here call commands it has, and an older one — resolved from npm in the
  // module's own CI — would not know them.
  for (const key of ['dependencies', 'devDependencies'] as const) {
    const list = updated[key] as Record<string, string> | undefined
    const range = list?.[TOOL]
    const floor = range ? semver.minVersion(range, { loose: true }) : null
    if (packageName !== TOOL && version && floor && semver.lt(floor, version)) {
      updated[key] = { ...list, [TOOL]: `^${version}` }
    }
  }

  const changed = JSON.stringify(updated) !== before
  if (changed && write) {
    await writeFile(
      path.join(moduleRoot, 'package.json'),
      `${JSON.stringify(updated, null, 2)}\n`
    )
  }

  // Guessed at, this would be wrong: a module consumed as source ships `app`
  // and `lib`, one that builds ships `dist`, and npm's default ships both plus
  // whatever else is lying around. Report it instead.
  // Both of these are reported rather than guessed. `files` because a module
  // consumed as source ships `app` and `lib` while one that builds ships
  // `dist`. `publishConfig.access` because npm takes an explicit value as an
  // instruction to *change* an existing package's visibility — writing
  // `restricted` into an already-public package would make it private on the
  // next publish, or fail on an org with no paid plan.
  return {
    changed,
    unprivated,
    missingFiles: !updated.files,
    missingAccess:
      packageName.startsWith('@') &&
      (updated.publishConfig as { access?: unknown } | undefined)?.access === undefined,
  }
}


/**
 * Give every module a publishing workflow.
 *
 * A module that already has one is left alone: it may have been changed on
 * purpose, and overwriting it would be the kind of help nobody asked for.
 */
export const writeWorkflows = async (
  root: string,
  {
    force = false,
    dryRun = false,
    names = [],
  }: {
    force?: boolean
    dryRun?: boolean
    /** Only these modules, by name or path; every one when empty. */
    names?: string[]
  } = {}
): Promise<WorkflowUpdate[]> => {
  const updates: WorkflowUpdate[] = []
  // What the distribution builds with, which is what its modules are developed
  // against whether or not they say so themselves.
  const packageManager = (await readManifest(root))?.packageManager
  const spec = typeof packageManager === 'string' ? packageManager : undefined
  const tool = await toolVersion()

  const unknown = names.filter(
    (name) => !submodules(root).some((submodule) => submodule.name === name || submodule.relativePath === name)
  )
  if (unknown.length > 0) throw new Error(`No such module: ${unknown.join(', ')}.`)

  for (const submodule of submodules(root)) {
    if (names.length > 0 && !names.includes(submodule.name) && !names.includes(submodule.relativePath)) continue
    const name = (await readManifest(submodule.path))?.name
    if (typeof name !== 'string') continue

    // File by file: a module that publishes already still gets the changelog
    // check it lacks, and what it has is only replaced when forced.
    const written: string[] = []
    const files = { ...publishWorkflow(name), ...checkWorkflows({ submodules: false }) }
    for (const [relative, contents] of Object.entries(files)) {
      const full = path.join(submodule.path, relative)
      if (existsSync(full) && !force) continue
      if (!dryRun) {
        await mkdir(path.dirname(full), { recursive: true })
        await writeFile(full, contents)
      }
      written.push(relative)
    }
    if (await startChangelog(submodule.path, dryRun)) written.push(CHANGELOG)

    // An earlier version of this command shipped the canary stamper as a file
    // in the module. It is a CLI command now, and a stale copy of it would go
    // on being the thing anyone reads.
    const stale = path.join(submodule.path, 'scripts/stampCanaryVersion.mjs')
    if (existsSync(stale)) {
      if (!dryRun) {
        await rm(stale)
        // And the directory, if that was the only thing in it. A module with
        // scripts of its own keeps them.
        await rm(path.dirname(stale), { recursive: false }).catch(() => {})
      }
      written.push('scripts/stampCanaryVersion.mjs (removed)')
    }

    const manifest = await updateManifest(submodule.path, name, tool, spec, {
      write: !dryRun,
    })
    if (manifest.changed) written.push('package.json')

    updates.push({
      relativePath: submodule.relativePath,
      files: written.sort(),
      skipped: written.length === 0,
      unprivated: manifest.unprivated,
      missingFiles: manifest.missingFiles,
      missingAccess: manifest.missingAccess,
    })
  }

  return updates
}


/**
 * Give the distribution itself a publishing workflow, so others can extend it.
 *
 * Asked for rather than done by `writeWorkflows`: it makes the distribution
 * public on npm, which a distribution only its owner deploys has no need to be.
 * The tarball is the manifest and the organization's policy, which is what an
 * extension builds its own on.
 */
export const writeDistributionWorkflow = async (
  root: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {}
): Promise<WorkflowUpdate> => {
  const manifest = await readManifest(root)
  const name = manifest?.name
  if (typeof name !== 'string') throw new Error('The distribution needs a name in package.json to publish.')

  const relativePath = '.'
  const workflow = path.join(root, '.github/workflows/publish.yml')
  if (existsSync(workflow) && !force) {
    return { relativePath, files: [], skipped: true, unprivated: false, missingFiles: false, missingAccess: false }
  }

  const written: string[] = []
  for (const [relative, contents] of Object.entries(distributionWorkflow(name))) {
    if (!dryRun) {
      await mkdir(path.dirname(path.join(root, relative)), { recursive: true })
      await writeFile(path.join(root, relative), contents)
    }
    written.push(relative)
  }

  if (await startChangelog(root, dryRun)) written.push(CHANGELOG)

  const packageManager = typeof manifest?.packageManager === 'string' ? manifest.packageManager : undefined
  const change = await updateManifest(root, name, await toolVersion(), packageManager, { write: !dryRun })
  if (change.changed) written.push('package.json')

  // Its policy is what an extension layers its own on; nothing else is needed.
  let missingFiles = change.missingFiles
  if (missingFiles) {
    const updated = (await readManifest(root)) ?? {}
    const files = existsSync(path.join(root, 'policies')) ? ['policies'] : []
    if (!dryRun) await writeFile(path.join(root, 'package.json'), `${JSON.stringify({ ...updated, files }, null, 2)}\n`)
    if (!written.includes('package.json')) written.push('package.json')
    missingFiles = false
  }

  return {
    relativePath,
    files: written.sort(),
    skipped: false,
    unprivated: change.unprivated,
    missingFiles,
    missingAccess: change.missingAccess,
  }
}

/**
 * Start a repository's changelog at the version it carries, unless it keeps one
 * already: a changelog is history, and is never written over.
 */
const startChangelog = async (root: string, dryRun: boolean): Promise<boolean> => {
  const file = path.join(root, CHANGELOG)
  if (existsSync(file)) return false
  const version = (await readManifest(root))?.version
  if (typeof version !== 'string') return false
  if (!dryRun) await writeFile(file, newChangelog(version))
  return true
}

/**
 * Give the distribution itself its pull request checks: the changelog, for
 * pull requests that change the organization's policy — what else changes in
 * it, fg-dist notes itself — and that what fg-dist writes is current. Unlike
 * its publishing, this makes nothing public.
 */
export const writeDistributionChecks = async (
  root: string,
  { force = false, dryRun = false }: { force?: boolean; dryRun?: boolean } = {}
): Promise<WorkflowUpdate> => {
  const written: string[] = []
  for (const [relative, contents] of Object.entries(checkWorkflows({ submodules: true }))) {
    const full = path.join(root, relative)
    if (existsSync(full) && !force) continue
    if (!dryRun) {
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, contents)
    }
    written.push(relative)
  }
  if (await startChangelog(root, dryRun)) written.push(CHANGELOG)

  // The script the check runs, and the tool it runs — nothing that publishes.
  const manifest = await readManifest(root)
  if (manifest) {
    const scripts = { ...(manifest.scripts as Record<string, string> | undefined) }
    const dev = { ...(manifest.devDependencies as Record<string, string> | undefined) }
    const deps = manifest.dependencies as Record<string, string> | undefined
    const tool = await toolVersion()
    let changed = false
    for (const script of ['changelog', 'dist'] as const) {
      if (scripts[script]) continue
      scripts[script] = releaseScripts(String(manifest.name ?? ''))[script]
      changed = true
    }
    if (!dev[TOOL] && !deps?.[TOOL] && tool) {
      dev[TOOL] = `^${tool}`
      changed = true
    }
    if (changed) {
      if (!dryRun) {
        await writeFile(
          path.join(root, 'package.json'),
          `${JSON.stringify({ ...manifest, scripts, devDependencies: dev }, null, 2)}\n`
        )
      }
      written.push('package.json')
    }
  }

  return {
    relativePath: '.',
    files: written.sort(),
    skipped: written.length === 0,
    unprivated: false,
    missingFiles: false,
    missingAccess: false,
  }
}
