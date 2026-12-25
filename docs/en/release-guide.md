[日本語版](../release-guide.md)

# Release Guide

This document explains the version upgrade and release procedures for CommandMate.

## Semantic Versioning

This project follows [Semantic Versioning](https://semver.org/).

### Version Format

```
MAJOR.MINOR.PATCH
```

| Type | When to bump | Example |
|------|--------------|---------|
| **MAJOR** | Breaking changes (backward-incompatible) | v1.0.0 → v2.0.0 |
| **MINOR** | Backward-compatible feature additions | v1.0.0 → v1.1.0 |
| **PATCH** | Backward-compatible bug fixes | v1.0.0 → v1.0.1 |

### Version Decision Criteria

| Change | Version type |
|--------|--------------|
| Removing or changing an API | MAJOR |
| Changing a config file format | MAJOR |
| Renaming an environment variable (without fallback) | MAJOR |
| Adding a feature | MINOR |
| Adding an API | MINOR |
| Adding a config option | MINOR |
| Bug fix | PATCH |
| Documentation fix | PATCH |
| Refactoring (no behaviour change) | PATCH |
| Dependency update (no behaviour change) | PATCH |

---

## Release Flow Overview

```
Bump version on develop (package.json / package-lock.json / CHANGELOG.md ← fragments collected from changelog.d/)
   ↓  chore: release vX.Y.Z
PR "release: vX.Y.Z" (develop → main)  -- review approval required
   ↓  squash merge
Tag vX.Y.Z on main (annotated)
   ↓
Create GitHub Release  --->  publish.yml fires  --->  npm publish (automatic, OIDC)
   ↓
Merge main back into develop (-s ours, restores ancestry)
```

### Three premises to internalise

| Premise | Why |
|---|---|
| **You cannot push to main directly** | `.git/hooks/pre-push` rejects it via `protected_branch='main'`. A PR is the only path |
| **Creating a GitHub Release publishes to npm** | `.github/workflows/publish.yml` fires on `release: [published]` and runs `npm publish`. Creating the Release *is* publishing |
| **The back-merge is mandatory** | The develop → main PR is squashed, which severs develop's ancestry. Skip it and the next PR shows phantom conflicts |

---

## Release Procedure

### Preparation

1. **Bring `develop` up to date** (releases are cut from develop, not main)

   ```bash
   git checkout develop
   git pull origin develop
   git rev-list --left-right --count develop...origin/develop   # must be 0  0
   ```

2. **Confirm there are no uncommitted changes**

   ```bash
   git status --porcelain    # must be empty
   ```

   > Avoid `git stash`. If another agent is working in the same tree, it will corrupt their work.

3. **Confirm all quality checks pass**

   **`commandmate verify` cannot be used here either.** `options.skipInPrimaryCheckout: true` does not just remove build; it is a **run-level option that skips every declared gate when worktreePath equals the server process's cwd** (measured): therefore running `verify` on develop returns **exit 99 with nothing verified**.

   **Run these two by hand. Do not include `npm run build` or `npm run test:unit` (the whole unit suite).**

   ```bash
   npm run lint      > /tmp/rel-lint.log 2>&1; echo "LINT=$?"
   npx tsc --noEmit  > /tmp/rel-tsc.log  2>&1; echo "TSC=$?"
   ```

   Keep the `> file 2>&1; echo $?` shape. Piping into `grep` turns the exit code into grep's, so a failure reads as a success. Both must be 0; fix before moving on if either fails (abort after 3 failures).

   **The verdict on the whole unit suite is decided by the release PR's CI, not locally.** `Unit Tests` in `ci-pr.yml` runs the same suite split into 12 shards (shard 1/12 to 12/12) on a different machine, so it does not affect the running server. Running the whole suite locally competes with the other checks on the same machine for load. After opening the PR, confirm in the step that corresponds to 3-2 here ([Step 5](#step-5-release-pr-develop--main)) that **all checks are success, including every unit shard and every E2E shard (shard 1/3 to 3/3)**. If even one is fail, cancel, or unfinished, do not give a verdict on the release (do not weaken the gate; a local lint/typecheck pass does not override red CI).

   **Leave build verification to CI.** The release PR's `ci-pr.yml` has a Build job, and it runs on a different machine, so it does not affect the running server. If you truly must check the build by hand, **create a linked worktree and build there** (never in the primary checkout).

4. **Confirm there are actually changes not yet on main**

   ```bash
   git fetch origin
   git diff --stat origin/main..origin/develop
   ```

   > **Note**: `git log origin/main..origin/develop` reports far more commits than reality because of squashing (e.g. 136 commits for a 15-file diff). **The tree diff (`git diff`) is authoritative.**

5. **Confirm the Vibe metrics** (the period since the previous release. **Does not block the release**)

   ```bash
   commandmate report metrics --days <days since the previous release (1..90)> --json > /tmp/vibe-metrics.json 2>&1; echo $?
   ```

   > `--days` accepts only an integer 1..90; out of range it is not clamped and fails with **exit 2**. Round it before calling.
   > Judge by **exit code**. On failure the file holds an error string rather than JSON, so **do not parse before deciding**.
   > A non-zero exit code (the server not running is **1**) means "no metrics": state that and **skip, continuing the release**.
   > Exit 0 with `tasks.total` of 0 (`successRate` null) is also a skip.
   > Paste the task success rate, the verification pass rate, the top of `gateFailBreakdown`, and the
   > human-intervention count into the "Vibe Metrics" section of the release PR body. See 1-4 of
   > [`.claude/skills/release/SKILL.md`](../../.claude/skills/release/SKILL.md).
   > **Collect the Vibe metrics before cleaning up worktrees.** Deleting a worktree and running
   > `POST /api/repositories/sync` also deletes that worktree's `tasks` / `verification_runs` rows
   > (by design, so no orphans remain — `src/lib/db/migrations/v52-orphaned-worktree-children.ts`).
   > `commandmate report metrics` counts those tables, so collecting after the cleanup reports zero
   > records for the period, and it cannot be undone. Save `commandmate report metrics --json` to a
   > file before the cleanup for any run whose record you want to keep. If the cleanup already
   > happened, say in the PR body that the cleanup removed the records (not just "no records in the period").

### Step 0.5: Reconcile the slash-command catalog

Before bumping the version, bring the built-in slash-command catalog up to date with each CLI's authoritative source (Issues #1489 / #2026). Two jobs — **do not mix them**:

- **A. Add commands to the catalog (machine)**: `npm run catalog:refresh -- --write` rewrites `src/config/slash-commands-catalog.json` and `locales/{en,ja}/worktree.json`. The ja strings are placeholders prefixed `[要レビュー]`, so review the release PR diff by hand.
- **B. Re-attest (humans only)**: rewrite `commands` / `version` / `observedAt` in `src/config/slash-commands-attestations.json` by actually reading the source. This is deliberately not something a machine does.
- Applying A alone puts the catalog ahead of the attestation, and `tests/unit/lib/standard-commands.test.ts` fails with "in the catalog but not attested". **That is the review gate, not a defect — do not loosen the test's expectation.**

The commands themselves live in [Phase 1.5 of the `/release` skill](../../.claude/skills/release/SKILL.md), which is the source of truth.

### Step 1: Determine Version

```bash
node -p "require('./package.json').version"
```

Pick the next version using the criteria above.

### Step 2: Update package.json / package-lock.json

```bash
npm version 0.10.1 --no-git-tag-version
```

`npm version` keeps package.json and **both places in package-lock.json (root and `packages[""]`)** consistent. Do not hand-edit them.

`--no-git-tag-version` is required — without it npm creates a tag, which collides with the PR flow below.

### Step 3: Update CHANGELOG.md

Each issue's entry reaches develop as a fragment, `changelog.d/<N>.md`, committed by its own PR (format: [`changelog.d/README.md`](../../changelog.d/README.md)). `## [Unreleased]` is kept empty (guarded by `tests/unit/scripts/changelog-fragments.test.ts`), so **do not write the `## [X.Y.Z]` section by hand** — generate it from the fragments in three steps.

1. **Check what will go in**

   ```bash
   node scripts/changelog-fragments.mjs check; echo "CHECK=$?"   # must be 0
   node scripts/changelog-fragments.mjs preview                    # prints the section exactly as it will be generated
   ```

   If `CHECK` is not 0, fix the fragments named in the output first (`apply` writes nothing if even one fragment is invalid). Compare the issue numbers in `preview` with the issues the release PR lists — an issue without a fragment will not appear in the section.

2. **Generate the section** (JST date)

   ```bash
   node scripts/changelog-fragments.mjs apply --version 0.10.1 --date "$(TZ=Asia/Tokyo date +%F)"; echo "APPLY=$?"
   git status --short -- CHANGELOG.md changelog.d   # only an M for CHANGELOG.md and a D per fragment
   ```

   `APPLY` must be 0. `apply` inserts the `## [0.10.1] - 2026-07-17` section directly below `## [Unreleased]` and deletes the fragments it collected (everything except `changelog.d/README.md`). If any line is left under `## [Unreleased]`, it stops with `Unreleased is not empty` and changes nothing.

3. **Add `> **Highlight**: …` directly below the generated heading**

   ```markdown
   ## [Unreleased]

   ## [0.10.1] - 2026-07-17

   > **Highlight**: Two to four sentences on what this release is about -- what was wrong and what changed. Include measured numbers where you have them.

   ### Added

   - **feat(scope): Bold the point** (#1236): Supporting detail

   ### Changed

   - **fix(docs): The point** (#1235): Supporting detail

   ### Fixed

   - **fix(cli): The point** (#1234): Supporting detail

   ## [0.10.0] - 2026-07-16
   ```

Conventions:

- **Do not add compare links** (`[X.Y.Z]: https://github.com/.../compare/...`). They stop at `0.5.2` and have not been added since (leave the existing old ones in place)
- Issue references use the **`(#1234)` form**, placed right after the closing `**` of the summary. `(Issue #1234)` is the pre-v0.9.1 style
- Prefix each entry with a conventional-commit scope (`feat(scope):`, `fix(scope):`, ...)
- Dates are JST-based (the `TZ=Asia/Tokyo date +%F` above)
- Omit category headings that have no entries (`apply` never emits a section without fragments)

See [`templates/changelog-entry.md`](../../.claude/skills/release/templates/changelog-entry.md) for details.

### Step 3a: The landing page's release line (website/index.html)

The LP carries the release line as static markup, directly under the prereq line (Issue #2552 — no API call at page load). Rewrite that one line on every release.

```html
<p class="release-line">vX.Y.Z · released YYYY-MM-DD · N+ releases</p>
```

- Take the date from the `## [X.Y.Z] - YYYY-MM-DD` heading Step 3 wrote into CHANGELOG (do not re-derive it in JST — that would make two sources of truth)
- `N` is the total number of Releases. Add the one you are about to create and round down to ten (`N+` is a lower-bound approximation)
- `tests/unit/website/landing-page.test.ts` matches the version against `package.json`'s `version` and the date against the CHANGELOG heading, so forgetting this fails the release PR's CI `Unit Tests` (do not run the whole unit suite locally; 2-3 = [Preparation step 3](#preparation) in this guide)
- v0.51.0 missed this and had to be fixed after the fact (commit 418c9d22d)

The commands themselves live in [step 2-2a of the `/release` skill](../../.claude/skills/release/SKILL.md), which is the source of truth.

### Step 3b: Write release-notes/X.Y.Z.json

The in-app "What's new" dialog reads a Japanese and English summary of each release.
Which entries to include, how to phrase them and the file format are defined in
[step 2-2b of the `/release` skill](../../.claude/skills/release/SKILL.md), which is the source of truth.
Validate the file with `npx vitest run tests/unit/release-notes/release-notes-files.test.ts`.

### Step 4: Commit & push

```bash
git add package.json package-lock.json CHANGELOG.md changelog.d
git add release-notes/0.10.1.json
git commit -m "chore: release v0.10.1"
git push origin develop
```

Before committing, verify with `git diff --cached --stat` that only the files listed in [step 2-4 of the `/release` skill](../../.claude/skills/release/SKILL.md) changed.

### Step 5: Release PR (develop → main)

```bash
gh pr create --repo Kewton/CommandMate --base main --head develop \
  --title "release: v0.10.1" \
  --body-file <(...)
```

The PR body should cover:

- **Summary**: what this release is for
- **Version**: `0.10.0 → 0.10.1` (patch/minor/major)
- **DB migration**: whether there is one (and the `CURRENT_SCHEMA_VERSION` transition if so)
- **Actual diff**: the real numbers from `git diff --stat origin/main..origin/develop`, with a note that the commit count in `main..develop` is inflated by squash history
- **Issues covered**
- **Main changes**: Added / Changed / Fixed
- **Quality check** results

Then watch CI:

```bash
gh pr checks <PR-number> --repo Kewton/CommandMate --watch
```

> **PRs targeting main require at least one review approval** (see [CLAUDE.md](../../CLAUDE.md)). Merge with **squash** once approved.

### Step 6: Create and push the tag

Run this after the merge.

```bash
git fetch origin --tags
MERGE_SHA=$(gh pr view <PR-number> --repo Kewton/CommandMate --json mergeCommit -q '.mergeCommit.oid')

# main and develop must have identical trees (proves there is no content drift)
[ "$(git rev-parse origin/main^{tree})" = "$(git rev-parse origin/develop^{tree})" ] && echo "trees match"

git tag -a "v0.10.1" "$MERGE_SHA" -m "v0.10.1"
git push origin "v0.10.1"
```

The tag must be **annotated** (`-a`) -- every existing tag is.

### Step 7: Create the GitHub Release -- this triggers npm publish

Release notes are the **CHANGELOG section, transcribed verbatim** (`--generate-notes` is the pre-v0.10.0 style).

```bash
awk '/^## \[0\.10\.1\]/{f=1} /^## \[0\.10\.0\]/{f=0} f' CHANGELOG.md > /tmp/release-notes.md

gh release create "v0.10.1" --repo Kewton/CommandMate \
  --title "v0.10.1" \
  --notes-file /tmp/release-notes.md
```

> ⚠️ **`publish.yml` fires at this moment and npm publish begins.** Creating the Release *is* publishing to npm. It cannot be undone (see below).

### Step 8: Confirm the publish workflow completed

```bash
gh run list --repo Kewton/CommandMate --workflow=publish.yml --limit 1
# wait for status=completed conclusion=success

npm view commandmate version    # should be the new version
```

- **The publish job can take long because it waits for main's CI.** It runs no tests itself: `Require CI to have passed on the tag commit` (`scripts/check-release-ci.mjs`) waits up to 45 minutes for `Unit Tests`, `Build` and every shard of `Unit Tests` and `E2E Tests` of the `ci-pr.yml` run triggered by the main push of the tag commit (= the release PR's merge commit) to succeed. That step staying `in_progress` while main's CI is still running is normal. Let the wait loop run for those 45 minutes plus the build and publish time (the `timeout-minutes` of `publish.yml`).
- **Even after success, the registry takes a few minutes to show the version.** Meanwhile `npm view commandmate version` returns the old version (E404 when you name the new one). Do not read that as a failure: confirm `+ commandmate@<version>` in the job log, then retry `npm view` every few minutes. Giving up after about 3 minutes mistakes the propagation delay for "not published".
- If the job ended `cancelled` / `failure`, read [The publish workflow failed](#the-publish-workflow-failed) first (the version may already be out).

### Step 9: Merge main back into develop (restore ancestry)

**Mandatory.** Squashing means main's commit is no longer an ancestor of develop. Skip this and the next develop → main PR will show phantom conflicts.

```bash
git checkout develop
git pull origin develop
git merge -s ours origin/main -m "chore: merge release v0.10.1 to develop (restore ancestry)"

# verify the tree survived (-s ours keeps develop's tree)
[ "$(git rev-parse origin/main^{tree})" = "$(git rev-parse develop^{tree})" ] && echo "trees match"

git push origin develop
```

Confirm it worked:

```bash
git fetch origin
git merge-base --is-ancestor origin/main origin/develop && echo "ancestry restored"
```

**A sync-only PR (no version bump) needs the same.** A PR that only carries develop's changes to main is squashed too, so merge main back with this procedure every time one is merged. Forget it and the next develop → main PR reports `DIRTY` from `gh pr view <N> --json mergeStateStatus` and cannot be merged (the merge-base falls back to the previous tag). After opening a PR, look at `mergeStateStatus`; if it is `DIRTY`, suspect the broken ancestry before the content. Pushing the `-s ours` merge above to develop while the PR stays open brings it back to `CLEAN` (CI re-runs). Do not skip the tree check before `-s ours`; if the trees differ, main has changes of its own and needs a normal merge.

---

## About publishing to npm

**Do not run `npm publish` locally.**

`.github/workflows/publish.yml` runs `npm publish --provenance --access public` via npm Trusted Publishers (OIDC authentication), triggered by the GitHub Release `published` event.

- There are no publish credentials locally
- OIDC only works inside a GitHub Actions run
- A local publish would ship without provenance

If the workflow fails, fix the cause -- do not work around it with a local publish.

### What the workflow does

`npm ci` → `npm audit --audit-level=critical` → **check that CI's `Unit Tests`, `Build` and every shard of `Unit Tests` and `E2E Tests` succeeded on the tag commit** (`scripts/check-release-ci.mjs`; waits up to 45 minutes for the main-push CI to finish) → `npm run build` → `npm run build:cli` → `npm run build:server` → package size check → `npm publish --provenance --access public`

---

## Post-release verification

```bash
# tags
git tag -l --sort=-v:refname | head -3

# GitHub Release
gh release view v0.10.1

# npm
npm view commandmate version
npm view commandmate@0.10.1 dist --json    # size and provenance

# fetch it for real from a clean environment (run this OUTSIDE the repo)
cd $(mktemp -d) && npx --yes commandmate@latest --version
```

> Run the `npx` check from a **neutral directory outside the repository**. Inside the CommandMate repo, npx resolves the local `bin` instead, so you would not be verifying the published artifact at all.

> The npm version shown in the README is a badge image, and GitHub caches external images, so it can show the old version for a while after publishing. `npm view` is authoritative; the badge catches up by itself.

---

## Releases Leave the Running Server on the Old Version (Issue #2271)

The release procedure **does not run `npm run build` in the primary checkout**. Rebuilding the
running server's `.next` changes `BUILD_ID`, and the chunks of open tabs 404
([release skill](../../.claude/skills/release/SKILL.md) Phase 2-3).

As a result, three "versions" disagree right after a release. **This is normal.**

| What you see | Where it comes from | Value right after a release |
|---|---|---|
| `commandmate --version` | The global CLI package | The new version, if you updated it |
| `/api/app/update-check`'s `currentVersion` | Reads package.json at runtime | **The new version** |
| The bundle the screen runs | `NEXT_PUBLIC_APP_VERSION` baked into `.next` | **The old version** |

The version-drift banner ("A newer version is running") does not appear for this disagreement. The
decision in `resolveBundleDrift()` (`src/lib/version-checker.ts`) reads the version baked into
`.next/required-server-files.json`, not package.json, so **a bump alone does not trigger it; it fires
only when a rebuild swaps the bundle**. Before #2271 it compared against package.json, so every
release showed a banner that never went away to every user.

**To run the running server on the new version, rebuild and restart separately after the release
completes** (the `/rebuild` skill). Only then does the banner appear in the old tabs still open —
which is its intended use.

---

## Releasing with the Claude Code Skill

The [`/release`](../../.claude/skills/release/SKILL.md) skill runs the procedure above.

```bash
/release patch      # patch bump (0.10.0 → 0.10.1)
/release minor      # minor bump (0.10.0 → 0.11.0)
/release major      # major bump (0.10.0 → 1.0.0)
/release 1.0.0      # explicit version
```

The skill does not merge the PR either -- approval is required.

---

## Troubleshooting

### Push to main was rejected

```
❌ Error: Direct push to 'main' is not allowed.
   Please create a Pull Request instead.
```

This is `.git/hooks/pre-push` doing its job. **Do not bypass it with `--no-verify`.** Go back to the PR flow in Step 5.

### The tag already exists

```bash
# error: fatal: tag 'v0.10.1' already exists
# fix: pick a different version
```

Deleting the existing tag is pointless once the version is published to npm (see below).

### The publish workflow failed

```bash
gh run view <run-id> --repo Kewton/CommandMate --log-failed
```

Fix the cause and release again as a new patch version. **The same version number cannot be republished.**

**`cancelled` / `failure` is not proof that nothing was published.** The job can be cut off just after the registry accepted `npm publish`, and the version then appears a few minutes later. Before deciding to re-run, re-tag or open an Issue, check:

1. If the last `npm notice` in the log got as far as `Publishing to …`, suspect that it was published
2. Wait about 10 minutes after the cut-off, then run `npm view commandmate@<version>` (an E404 right after the cut-off does not mean "not published")
3. If it is there, check that `npm view commandmate@<version> dist.shasum` matches the `npm notice shasum` in the log, and which run and attempt the provenance at `https://registry.npmjs.org/-/npm/v1/attestations/commandmate@<version>` names

Deleting the tag and Release of a published version and re-creating them on another commit makes a tag with the published version's name point at different content. If it is published, go on to Step 9.

If the run stopped at `Require CI to have passed on the tag commit`, **nothing has reached npm** (that step runs before any build). CI on the tag commit (the main-push run of `ci-pr.yml`) failed or did not finish. Confirm with `npm view commandmate version` that the version is not out, fix CI (or re-run the main CI if the failure was transient) until it is green, then re-run the publish with `gh run rerun <run-id>`. No version bump is needed.

### Rolling back a release

> ⚠️ **Once published to npm, a release cannot meaningfully be rolled back.**
>
> - npm heavily restricts unpublishing (only within 72 hours, under conditions)
> - **A version number, once used, cannot be reused even after unpublishing**
> - **Deleting the GitHub Release or the tag does not remove the package from npm**
>
> The correct response to a problem found after release is to **fix it and ship a new patch version**.

Before publishing (i.e. before the Release is created), you can unwind with:

```bash
git tag -d v0.10.1
git push origin :refs/tags/v0.10.1
```

After publishing, release the fix as the next patch version.

---

## Related Documents

- [`/release` skill](../../.claude/skills/release/SKILL.md) -- automates this procedure
- [CHANGELOG entry template](../../.claude/skills/release/templates/changelog-entry.md)
- `.github/workflows/publish.yml` -- Release-triggered automatic publish (OIDC)
- `.git/hooks/pre-push` -- rejects direct pushes to main
- [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
- [Semantic Versioning](https://semver.org/)
- [CHANGELOG.md](../../CHANGELOG.md)
