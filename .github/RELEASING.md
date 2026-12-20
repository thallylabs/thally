# Release the public runtime and starter

Package changes on main automatically publish npm prereleases to staging.
Stable versions follow the corresponding platform production promotion. For a scaffold release, start **Full release** from the
`thally` Actions page after runtime or starter changes merge, or run

```bash
npm run release:full
```

When a change includes a new `@thallylabs/core` version, first test the
package feature on managed staging and promote it through the normal platform
release. Then run **Full release** for the starter. Its customer-facing lockfile
requires the stable Core version. Keep prerelease pins out of that lockfile.

The workflow runs in two stages.

**Stage 1, `Sync · Promote · Merge record`, is the blocking stage.** It
resolves the current runtime `main`, synchronizes the standalone starter, and
creates, verifies, and merges the immutable release record. It is designed
to finish in about five minutes and ends with the record on `main`.

The starter synchronization and the record promotion overlap. The starter
workflow advances its `main` by fast-forward to the exact commit its CI
verified, so the commit is known as soon as the synchronization pull request
opens. The controller binds the record to that commit and prepares the record
pull request while starter CI is still running. Nothing merges early:

- The record merges only after its own CI passes **and** the selected starter
  commit is on starter `main`, which the starter allows only after its CI
  passes.
- The stage succeeds only after the starter synchronization run succeeds.
- A controller promotion that fails or is cancelled closes its record pull
  request and deletes its branch, so a record bound to a starter commit that
  never reached starter `main` cannot be merged by hand.

**Stage 2, `Verify npm staging`,** follows the package workflow until it
verifies the published prereleases and starts managed staging sync. The sync
and deployment continue separately. A green **Full release** confirms this
handoff only. Verify the deployed staging feature before promoting it.

## Package channels

1. **Publish packages** plans changed public workspaces plus pending versions
   from earlier features. It runs the full test suite, builds once, and tests
   the exact stable tarballs in a clean installation. It creates a second set
   with prerelease versions and matching internal dependency pins. Both sets
   are smoke tested and attested before publication.
2. Staging publishes only `X.Y.Z-staging.g<full-source-sha>` versions on the
   public npm registry under the `staging` tag. These versions are publicly
   visible. Normal stable ranges exclude them. For an exploratory install use
   `npm install @thallylabs/mcp@staging`. For a reproducible test use the
   exact prerelease from the staging summary. The workflow checks that
   `latest` stayed unchanged, installs from npm, and exercises the selected
   package entrypoints again.
3. Managed staging receives the exact versions, source, run and integrity
   values. It verifies the receipt independently. Its deploy uses those
   pins even if another feature has moved the staging tag.
4. Promoting the tested feature through the platform release triggers stable
   publication automatically. The coordinator must prove an active release
   on the current production commit, completed platform checks and a matching
   staging receipt. The publisher restores the original stable tarballs,
   verifies the manifests and prerelease integrity, publishes dependency-first
   with `--tag latest` and verifies the result. A changed scaffold record then
   starts the managed scaffold handoff. There is no separate npm approval.

## Recovery

- **Rehearsal.** Run [Publish packages](https://github.com/thallylabs/thally/actions/workflows/publish-packages.yml)
  on main with the exact release commit and the default `rehearsal` channel.
  It runs tests and clean installs for both sets without writing to npm or
  starting a managed sync. A rehearsal cannot authorize production.
- **Staging failed.** Dispatch the workflow with `channel=staging` and the
  latest package commit or current record commit. Failed registry verification
  prevents managed sync. A retry checks existing packages before any new writes.
- **Production failed.** Resume the platform release for the same tested
  feature. A direct production dispatch cannot authorize publication.
  The artifacts are retained for 30 days. If they expire, stage again and
  verify the new staging run before promotion. An interrupted set may already
  have some versions on npm. Use a new version to correct published contents.

- **Stage 1 failed before the record merged.** Dispatch **Full release**
  again. The failed promotion closed its record pull request; the new run
  pushes the record branch again and opens a fresh pull request with a fresh
  CI run, even when the release id is the same because it is the same UTC day.
  An already-merged starter synchronization is detected and reused.
- **The record merged but stage 2 failed in npm or Cloud.** Dispatch **Full
  release** again rather than re-running only the failed job. It detects the
  merged record and restarts only the interrupted publication.
- **The record merged but its publish-time unit suite failed.** Nothing was
  attested, published to npm, or handed to Cloud. **Publish packages** runs
  the whole suite in parallel test shards beside packing, and its attestation,
  publication, and Cloud handoff jobs all require every shard to pass. Fix the
  cause with a normal pull request on `main`, then dispatch **Full release**
  again. That promotes a new record with the next patch versions; the
  versions named by the failed record are never published and are simply
  skipped.
- **The controller could not read GitHub while watching the starter.** It
  retries with backoff. If it still cannot tell whether the starter
  synchronization succeeded, it fails without cancelling the promotion, which
  merges only if the selected starter commit is on starter `main`. Check both
  runs, then dispatch **Full release** again.

### Pull-request CI

**CI** runs independent jobs side by side, and one gate job, `Test · Build`,
carries the required check and fails unless every other job succeeded:

- `Content · Release contracts` checks the release disposition, builds the
  workspace packages, validates authored content, and runs the workflow
  contract tests, for every pull request;
- four `Test` shards split the unit suite by recorded test time
  (`.github/scripts/test-shards.mjs`);
- `Test release-record consumers` runs the record subset described below;
- `Managed Worker build` builds and size-checks the managed Worker;
- `Windows · Starter updates` runs the starter updater tests with Windows
  line endings.

Each job that depends on the change computes the same plan itself (`full`,
`content`, or `record`; see `.github/scripts/plan-public-ci.mjs`) and skips
its remaining steps when the plan does not need them. A plan is chosen only
from the content of the two commits, so every job that succeeds agrees on
it. A pull request with no base commit (a manual dispatch) plans `full`. If
git cannot compare the commits in a job (missing objects, shallow history),
that job's plan step fails instead of choosing a plan, the required check
fails, and re-running the failed jobs recovers. A plan step that somehow
writes no plan runs everything.

Linux jobs restore installed dependencies from a cache keyed on the exact
lockfile. Only `Content · Release contracts` saves a missed entry, and not on
a record pull request. A pull request's cache cannot seed another pull
request, so **Warm CI dependency cache** seeds the shared entry from `main`
whenever the lockfile or the install action changes there. That includes
merging the change that introduces it and every merged release record. A
pull request whose CI runs before that warming run finishes pays a cold
install. Record pull requests always change the lockfile, so each of their
Linux jobs that installs pays a cold `npm ci`.

### Release-record pull requests use a lighter CI plan

A record pull request changes only package versions, exact pins between the
workspace packages, the lockfile entries for those packages, and the two
scaffold record files. CI selects its `record` plan only after proving that
from the content of the diff; changed paths alone never qualify. The proof
rebuilds the expected bytes of each file from the base commit and requires the
candidate to match exactly:

- only `create-thally-docs` and the publishable packages that depend on it are
  bumped, each by exactly one patch version, with exact pins on each other;
- the lockfile differs only in those workspace entries;
- the new record is the outgoing record with only its release id, commit and
  tree identifiers, archive URL, and manifest digest replaced, and the
  outgoing record is prepended to the retained list;
- every changed file is a regular, non-executable file.

The proof establishes the shape of the change. It does not check that the
commits named by the record exist or match the starter; the promotion workflow
and the publication gates do that.

The `record` plan skips the Windows job, the managed Worker build, and the
test shards. Instead, its own job runs a subset of the unit suite: the tests
of every workspace a promotion versions and of every workspace that depends
on one (`packages/create-thally-docs`, `packages/mcp`, `packages/cli`,
`packages/agent`). Those are the tests that read the record files, the bumped
manifests, or the packages built from them, so a record the suite would
reject fails the required check. A structural test fails if a test outside
those directories can reach the record files. The contracts job still
installs, checks the release disposition, builds the packages, validates
authored content, and runs the workflow contract tests. **Publish packages**
still runs the whole suite on the merged record commit, and attests and
publishes nothing unless every test shard passed.

Any other difference falls back to the full plan. That includes a lockfile
refresh that also rewrites a third-party entry, as happened in several past
promotions; such a release still completes, on the slower full plan.

### Deployment order for the starter fast-forward

The controller in this repository requires the starter's **Sync Thally
runtime** workflow to fast-forward. Merge the starter workflow change before
the controller change in this repository. If the order is reversed, the
starter squash-merges, the selected commit never reaches starter `main`, and
the release stops with an error naming the fast-forward requirement before any
record is merged. Dispatching **Full release** again then binds the merged
starter `main` and completes.

Before a candidate record PR is opened, the shared updater must upgrade the
outgoing stable scaffold and the oldest retained scaffold to the candidate.
The gate verifies framework and package parity, exact provenance, and owner
content preservation using immutable archives without executing their code.
The package verification job repeats this check before packing and attestation,
so manual recovery and directly reviewed record changes also fail before npm
publication when existing projects cannot upgrade safely.

The separate **Sync Thally runtime**, **Promote release**, and **Publish
packages** dispatches remain break-glass recovery tools.

## One-time coordinator setup

Create a GitHub App named `Thally Release Coordinator` and install it on the
repositories the release touches. Grant these repository permissions and
nothing else:

- Actions: read and write
- Contents: read and write
- Metadata: read-only
- Pull requests: read and write
- Issues: read and write (the release-record label only)

Generate one private key. Then configure the no-review `release-control`
environment in `thally` and `starter`, restricted to the `main` branch. Each
job mints a token narrowed to only the permissions it needs; the controller
cannot write source, and destination PR jobs cannot dispatch other workflows.
The branch restriction is the security boundary: workflow revisions on feature
branches cannot receive the App key. The platform release authorizes production publication for the tested set.

```bash
export RELEASE_APP_CLIENT_ID='<github-app-client-id>'
export RELEASE_APP_KEY_FILE='/absolute/path/to/release-coordinator.private-key.pem'
export RELEASE_APP_ACTOR='thally-release-coordinator[bot]'

for repo in thally starter; do
  gh api --method PUT \
    "repos/thallylabs/$repo/environments/release-control" \
    --input - <<'JSON'
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON

  if ! gh api \
    "repos/thallylabs/$repo/environments/release-control/deployment-branch-policies" \
    --jq '.branch_policies[] | select(.name == "main") | .id' | grep -q .; then
    gh api --method POST \
      "repos/thallylabs/$repo/environments/release-control/deployment-branch-policies" \
      -f name=main -f type=branch
  fi

  gh variable set RELEASE_COORDINATOR_CLIENT_ID \
    --repo "thallylabs/$repo" \
    --env release-control \
    --body "$RELEASE_APP_CLIENT_ID"

  gh secret set RELEASE_COORDINATOR_PRIVATE_KEY \
    --repo "thallylabs/$repo" \
    --env release-control \
    < "$RELEASE_APP_KEY_FILE"

  gh variable set RELEASE_COORDINATOR_ACTOR \
    --repo "thallylabs/$repo" \
    --env release-control \
    --body "$RELEASE_APP_ACTOR"
done
```

Keep npm trusted publishing bound to `publish-packages.yml` and the
main-only `npm-production` environment. This name identifies the existing
OIDC publisher for both channels. Leave required reviewers disabled. The
workflow enforces separate version formats, tags and promotion conditions.
Keep the package publisher free of long-lived registry credentials. The
coordinator uses short-lived repository-scoped tokens for staging sync,
read-only release verification and the managed scaffold handoff.
