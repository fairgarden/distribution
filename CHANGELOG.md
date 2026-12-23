# Changelog

## 0.1.0-alpha.16

## 0.1.0-alpha.15

- `pnpm dist upgrade` takes along the pin of an organization the fork follows, in `distribution.follows`, in a commit of its own. It stops where that one is not on the release yet, so that it is upgraded first, and where its policies changed besides, it leaves the pin and lists what changed, for a pull request of its own ([#36](https://github.com/fairgarden/distribution/pull/36))
- `pnpm dist upgrade --merge` has *Upgrade (do not squash)* say that it is merged on every commit that was checked, not only the last, and turns off a pull request's auto-merge before it lets anybody past the rules ([#36](https://github.com/fairgarden/distribution/pull/36))

## 0.1.0-alpha.14

- `pnpm dist upgrade --merge --dry-run` merges nothing: it makes the checks `--merge` makes, and says what it would do. Before, it passed `--dry-run` over and merged ([#33](https://github.com/fairgarden/distribution/pull/33))
- A command with no dry run refuses `--dry-run` and does nothing, where it passed it over and went ahead: `init`, `add-module`, `extract`, `fork`, `unfork`, `migrate` (`--status` looks without changing), `policy build`, `policy use` and `changelog hold`. `contribute`, `policy setup`, `release --check` and `env check --build` now keep to it ([#33](https://github.com/fairgarden/distribution/pull/33))
- *Upgrade (do not squash)* waits on an upgrade instead of failing, and `pnpm dist upgrade --merge` turns it green once it has merged it, so main's history has no red check from it. It tells an upgrade by the commits it brings of what was forked, not by its branch being called `upgrade/…`, and so does `--merge`. An existing distribution gets it with `pnpm dist workflows --force` ([#34](https://github.com/fairgarden/distribution/pull/34))
- `pnpm dist upgrade` puts the number of its pull request in the merge's title, so main's history links to it. The pull request is opened first, with an empty commit that the merge takes the place of, and there is still one commit to sign ([#34](https://github.com/fairgarden/distribution/pull/34))

## 0.1.0-alpha.13

- `pnpm dist upgrade --merge` moves main forward to the commit that was checked, so an upgrade adds no merge commit beside its own; before, a ruleset that allows squashes only refused it. Where main has moved on since, `pnpm dist upgrade` makes the pull request again from there ([#30](https://github.com/fairgarden/distribution/pull/30))
- An organization another follows, in `distribution.follows`, is not taken for one of its modules: its readme has no row for it, its workspace no override, and nothing is bumped or written there ([#30](https://github.com/fairgarden/distribution/pull/30))
- A service can run a smaller policy: `fg-dist policy build` takes `--minify` and `--split`, and `policy use` takes `--minify` or `--only <namespace>`, which puts that beside the whole policy, kept for showing. Needs `@fairgarden/policy` 0.1.0-alpha.5 ([#31](https://github.com/fairgarden/distribution/pull/31))
- `init distribution` and `init monolith` write build scripts that pass `--minify`; an existing distribution adds it to the `build` in `policies/package.json`, and to the `dev` and `build` of each app that runs `fg-dist policy use` ([#31](https://github.com/fairgarden/distribution/pull/31))
- The build of `policies/` is given which repository it is building, so that it can tell whether anybody can read the rules there. `pnpm dist policy setup` adds that to an existing distribution's `turbo.json` ([#31](https://github.com/fairgarden/distribution/pull/31))
- `migrate --build` says when a deployment was made, and from which commit, in a file an app names in `fairgarden.deployed`: a build from turbo's cache cannot ([#31](https://github.com/fairgarden/distribution/pull/31))

## 0.1.0-alpha.12

- `pnpm dist upgrade` brings a fork of a distribution to its newest release, as a pull request to merge with a merge commit. Where the newest conflicts, each release in between is merged in turn, and it goes on from there once a conflict is settled. On the newest already, it does nothing. `--merge` merges that pull request, and is the only way a merge commit goes in: what the repository's settings have against one is lifted for that merge alone ([#28](https://github.com/fairgarden/distribution/pull/28))
- A new distribution has a *Policies* workflow, which lints and tests `policies/` and checks the documents kept there. In a fork of a distribution, that and *Verify* run, and no longer the changelog check or publishing; and a pull request that upgrades it fails a check of its own, so that requiring it keeps anybody from squashing one. `pnpm dist workflows` adds what a distribution lacks, and with `--force` replaces the rest ([#28](https://github.com/fairgarden/distribution/pull/28))

## 0.1.0-alpha.11

- `fg-dist policy lint` checks the organization's rules on top of the modules', with fg-policy's lint. `policy setup` and the scaffold write a starting `.regal/config.yaml` and `.markdownlint.jsonc` where there are none, and copy the Regal rules each module ships into `.regal/rules/<module>/`; a copy whose module no longer ships it is removed ([#26](https://github.com/fairgarden/distribution/pull/26))

## 0.1.0-alpha.10

- `fg-dist policy build` and `policy use` no longer read a layer's installed packages to tell whether the bundle is out of date, and read each folder once, however many links lead to it. A docs site linked to the design system it documents led round a loop until it ran out of memory ([#24](https://github.com/fairgarden/distribution/pull/24))

## 0.1.0-alpha.9

- `withBrand` builds the site's name and logos into an app, from the distribution's `brand/`, and `builtBrand` reads them: in the first HTML, with no app asking another. For a deployment of one site ([#22](https://github.com/fairgarden/distribution/pull/22))

## 0.1.0-alpha.8

- `pnpm dist env` talks to Vercel's REST API instead of parsing the Vercel CLI's output, signed in with `VERCEL_TOKEN` or the CLI's saved login: the CLI now refuses to remove a variable without a person confirming it, which broke rotation, and lists encrypted values as ciphertext. The rotation workflow no longer installs the CLI ([#16](https://github.com/fairgarden/distribution/pull/16))
- **Breaking:** a rotated secret's slot pointer is named without the parts that read as a secret's: `FG_MEMBERS_ROTATION`, not `FG_MEMBERS_SECRET_CURRENT`, which Vercel flagged as a readable secret. The old name is not read: run `pnpm dist env setup` before deploying apps that read the new one ([#15](https://github.com/fairgarden/distribution/pull/15))
- Update dependencies, among them `@babel/parser` 8, which needs Node 22.18 or later ([#11](https://github.com/fairgarden/distribution/pull/11))
- A monolith's turbo build caches the `app/` and `pages/` trees `withMonolith` derives: they are gitignored, so a cached build left them out and Vercel could not deploy it ([#12](https://github.com/fairgarden/distribution/pull/12))
- A module's workspace file sets `verifyDepsBeforeRun: false`, so pnpm 12 does not install the module's own workspace in the middle of a distribution's build ([#12](https://github.com/fairgarden/distribution/pull/12))
- Commit a deduped `pnpm-lock.yaml`, so CI and releases install exactly what was resolved ([#13](https://github.com/fairgarden/distribution/pull/13))
- `fg-dist init` lists `FG_TENANT` in `turbo.json`'s `globalEnv`, so a deployment serving one tenant of apps built for many has it when `next build` runs, and its cache is keyed by it ([#14](https://github.com/fairgarden/distribution/pull/14))
- `pnpm dist env setup` and `pnpm dist env check` cover production and previews unless `--environment` names one, as the build's check says: a preview build is checked too, and setting up production alone left it failing ([#14](https://github.com/fairgarden/distribution/pull/14))
- `pnpm dist env setup` and `rotate` no longer take what the Vercel CLI lists of an encrypted variable, its ciphertext, for its value: every rotated secret looked unset, so setup generated it again over the slot in use, and rotation wrote into that slot instead of the other ([#14](https://github.com/fairgarden/distribution/pull/14))
- `pnpm dist env preview-migrations on|off` has preview builds migrate their own databases, once you confirm each preview has one, by setting `FG_MIGRATE=build` for Preview ([#14](https://github.com/fairgarden/distribution/pull/14))
- A preview build that does not migrate warns, changing nothing, when its code expects migrations its database has not run ([#14](https://github.com/fairgarden/distribution/pull/14))
- A production build records which database it migrated, and a preview build refuses to migrate that one, failing instead of changing production's schema under it ([#14](https://github.com/fairgarden/distribution/pull/14))
- A scaffolded monolith and module ignore `.next-*`, the dist dirs of builds given their own with `NEXT_DIST_DIR` ([#14](https://github.com/fairgarden/distribution/pull/14))
- The workflows it writes install with `--frozen-lockfile` alone, so a module without a lockfile of its own fails CI instead of resolving afresh ([#13](https://github.com/fairgarden/distribution/pull/13))
- Build the docs on `@fairgarden/design` 0.1.0-alpha.4 ([#17](https://github.com/fairgarden/distribution/pull/17))
- **Breaking:** a rotated secret has three slots, `_A`, `_B` and `_C`: the one before, the one in use, and the next, which apps accept but do not use until the pointer reaches it. `pnpm dist env rotate` moves to a value every deployment since the last rotation has accepted, so one it replaces can still read what it seals, and projects sharing a secret need one redeploy each. A secret with two slots gets its third the next time it is rotated. Update the apps first: one built on an earlier version does not know slot C ([#20](https://github.com/fairgarden/distribution/pull/20))
- `pnpm dist env operator-token` makes a token that has a running app do one thing, once: set as a sensitive variable, `FG_OPERATOR_TOKEN`, in each project with an app that takes it, deployed, and shown once ([#20](https://github.com/fairgarden/distribution/pull/20))
- `secretsOf`, from `@fairgarden/distribution/secrets`, says what each value of a secret is for: `current`, `retired` and `upcoming`. `secretValues` gives them all, as before ([#20](https://github.com/fairgarden/distribution/pull/20))

## 0.1.0-alpha.7

- `pnpm dist migrate` migrates the databases of what a build deploys, after building it: an app its own, a monolith every app it mounts, each into the database that app uses. Vercel production builds migrate; previews only with `FG_MIGRATE=build`. New distributions run it after `turbo run build`, outside turbo, which would keep an app's database variables from it ([#8](https://github.com/fairgarden/distribution/pull/8))
- `@fairgarden/distribution/migrations` is the migrator apps share, for their embedded databases too; an app declares its migrations under `fairgarden.migrations` in package.json ([#8](https://github.com/fairgarden/distribution/pull/8))
- `pnpm dist env check --build` refuses to deploy without what the apps need, naming each variable and what it is for; an app declares them under `fairgarden.env` in package.json, and new distributions check before building ([#8](https://github.com/fairgarden/distribution/pull/8))
- `pnpm dist env setup` adds what each Vercel project lacks through the Vercel CLI — one project for a monolith, one per app without one — generating secrets, setting shared ones alike, and asking for the rest ([#8](https://github.com/fairgarden/distribution/pull/8))
- `pnpm dist env rotate` rotates the generated secrets with no downtime, redeploying production after each step, and `pnpm dist env workflow` schedules it monthly ([#8](https://github.com/fairgarden/distribution/pull/8))

## 0.1.0-alpha.6

- `next-version` starts the next development cycle after a release, and asks what its version is. It was `release`, which still works and says so; `workflows` renames a module's script ([#6](https://github.com/fairgarden/distribution/pull/6))
- A pull request that starts the next version is only excused its changelog line when that is all it does ([#6](https://github.com/fairgarden/distribution/pull/6))

## 0.1.0-alpha.5

- Improve the readme and command docs experience ([#4](https://github.com/fairgarden/distribution/pull/4))

## 0.1.0-alpha.4

## 0.1.0-alpha.3

## 0.1.0-alpha.2
