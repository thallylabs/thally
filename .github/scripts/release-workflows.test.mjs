/**
 * Structural tests for the release workflow's ordering and privilege boundary.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(".github/workflows/publish-packages.yml", "utf8"),
);
const promotionWorkflow = parse(
  readFileSync(".github/workflows/promote-release.yml", "utf8"),
);
const fullReleaseWorkflow = parse(
  readFileSync(".github/workflows/full-release.yml", "utf8"),
);
const ciWorkflow = parse(
  readFileSync(".github/workflows/ci.yml", "utf8"),
);

/** Every shell script of one job, joined in step order. */
const jobScript = (job) => job.steps.map((step) => step.run ?? "").join("\n");
/** Find a step by name and fail with that name when it is missing. */
function namedStep(job, name) {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `missing step: ${name}`);
  return step;
}
/** Offset of a required fragment in a script; fails when it is absent. */
function offsetOf(script, pattern) {
  const match = pattern.exec(script);
  assert.ok(match, `script is missing ${pattern}`);
  return match.index;
}

test("rejects missing package bumps in pull-request CI before a main merge", () => {
  // The disposition lives in the always-run contracts job, and the required
  // gate cannot pass unless that job succeeded.
  const contracts = ciWorkflow.jobs.contracts;
  const checkout = contracts.steps.find((step) => step.name === "Checkout");
  const disposition = contracts.steps.find(
    (step) => step.name === "Require a release disposition for changed packages",
  );
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.match(disposition.run, /release-package-plan\.mjs/);
  assert.match(disposition.env.BASE_SHA, /pull_request\.base\.sha/);
  assert.equal(disposition.if, "github.event_name != 'workflow_dispatch'");
  assert.equal(contracts.if, undefined);
  assert.equal(ciWorkflow.jobs.verify.name, "Test · Build");
  assert.ok(ciWorkflow.jobs.verify.needs.includes("contracts"));
});

test("starts only from a reviewed stable-record merge or an operator recovery", () => {
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.push.paths, [
    "packages/**",
  ]);
  assert.equal(
    workflow.on.workflow_dispatch.inputs.request_id.required,
    false,
  );
  assert.equal(
    workflow.on.workflow_dispatch.inputs.release_commit_sha.required,
    true,
  );
  assert.equal(workflow.jobs.plan.outputs.release_sha, "${{ steps.source.outputs.sha }}");
  assert.equal(workflow.jobs.plan.outputs.has_packages, "${{ steps.package-plan.outputs.has_packages }}");
  assert.equal(workflow.jobs.plan.outputs.plan_sha256, "${{ steps.package-plan.outputs.plan_sha256 }}");
  assert.deepEqual(workflow.jobs.publish.needs, ["plan", "verify", "test", "stage", "attest"]);
  assert.match(workflow.jobs.plan.steps[0].run, /refs\/heads\/main/);
  const sourceStep = workflow.jobs.plan.steps.find(
    (step) => step.name === "Resolve immutable release source",
  );
  assert.match(sourceStep.run, /authoritative_sha/);
  assert.match(sourceStep.run, /log -1 --format=%H origin\/main/);
  assert.match(sourceStep.run, /selected_sha.*authoritative_sha/);
  const packagePlan = workflow.jobs.plan.steps.find(
    (step) => step.name === "Derive dependency-aware package plan",
  );
  assert.match(packagePlan.run, /release-package-plan\.mjs/);
  assert.match(packagePlan.run, /sha256sum/);
});

test("packs once, without privilege, before the minimal OIDC publish job", () => {
  const verify = workflow.jobs.verify;
  const attest = workflow.jobs.attest;
  const publish = workflow.jobs.publish;
  assert.equal(verify.name, "Pack once");
  assert.equal(verify.needs, "plan");
  assert.equal(verify.permissions, undefined);
  assert.equal(verify.environment, undefined);
  assert.deepEqual(attest.permissions, {
    attestations: "write",
    contents: "read",
    "id-token": "write",
  });
  assert.equal(workflow.jobs.publish.environment, "npm-production");
  assert.equal(workflow.jobs.publish.permissions["id-token"], "write");
  assert.equal(verify.if, "needs.plan.outputs.has_packages == 'true'");
  assert.equal(publish.if, "needs.plan.outputs.has_packages == 'true' && (github.event_name == 'push' || inputs.channel == 'staging')");
  assert.deepEqual(
    verify.steps.map((step) => step.name).slice(-3),
    ["Pack immutable release artifacts", "Clean-install the selected tarballs", "Upload immutable release artifacts"],
  );
  // The suite moved to the parallel `test` job, taking the `pretest` build
  // with it. The packed `dist` output must still be compiled here, from the
  // release source, after a clean install and before packing.
  const names = verify.steps.map((step) => step.name);
  const build = verify.steps.find((step) => step.name === "Build workspace packages");
  assert.equal(build.run, "npm run packages:build");
  assert.equal(build["working-directory"], "release-source");
  assert.equal(build.if, undefined);
  assert.ok(names.indexOf("Install dependencies") < names.indexOf("Build workspace packages"));
  assert.ok(names.indexOf("Build workspace packages") < names.indexOf("Pack immutable release artifacts"));
  assert.doesNotMatch(verify.steps.map((step) => step.run ?? "").join("\n"), /npm (?:run )?test\b|vitest|test-shards/);
  const uploadStep = verify.steps.find(
    (step) => step.name === "Upload immutable release artifacts",
  );
  assert.equal(uploadStep.with["include-hidden-files"], true);
  const publishScript = publish.steps.map((step) => step.run ?? "").join("\n");
  assert.match(publishScript, /publish-release-artifacts\.mjs/);
  assert.doesNotMatch(publishScript, /npm ci|npm test|npm pack|--workspace/);
  assert.match(publishScript, /"\$PLAN" --staging/);
});

test("runs the release suite beside packing, on the same source and toolchain", () => {
  const job = workflow.jobs.test;
  const pack = workflow.jobs.verify;
  const named = (candidate, name) => candidate.steps.find((step) => step.name === name);

  // It starts with the pack job rather than ahead of it.
  assert.equal(job.needs, pack.needs);
  assert.equal(job.if, pack.if);
  assert.equal(job["runs-on"], pack["runs-on"]);
  assert.ok(Number.isInteger(job["timeout-minutes"]));

  // Same checkouts, selected commit, Node version, and clean install as the
  // job whose bytes are published.
  const shared = ["Checkout trusted release policy", "Checkout immutable release source",
    "Select the authorized immutable release source", "Set up Node", "Install dependencies"];
  for (const name of shared) assert.deepEqual(named(job, name), named(pack, name), name);
  assert.deepEqual(job.steps.map((step) => step.name), [...shared, "Build workspace packages", "Run test shard"]);
  assert.equal(named(job, "Select the authorized immutable release source").env.RELEASE_SHA,
    "${{ needs.plan.outputs.release_sha }}");
  assert.equal(named(job, "Install dependencies").run, "npm ci");
  assert.equal(named(job, "Install dependencies")["working-directory"], "release-source");
  assert.deepEqual(named(job, "Build workspace packages"), named(pack, "Build workspace packages"));

  // Every shard of one matrix runs, so together they cover the whole suite.
  // The trusted runner executes inside the release source it tests.
  assert.equal(job.strategy["fail-fast"], false);
  assert.deepEqual(job.strategy.matrix, { shard: [1, 2, 3, 4] });
  assert.equal(named(job, "Run test shard").run.trim(), [
    "cd release-source",
    "node ../.github/scripts/test-shards.mjs run ${{ matrix.shard }}/${{ strategy.job-total }}",
  ].join("\n"));
  for (const step of job.steps) {
    assert.equal(step.if, undefined, step.name);
    assert.equal(step["continue-on-error"], undefined, step.name);
  }
  assert.equal(job["continue-on-error"], undefined);
});

test("the release suite holds no privilege and contributes no release bytes", () => {
  const job = workflow.jobs.test;
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(job.permissions, undefined);
  assert.equal(job.environment, undefined);
  assert.equal(job.outputs, undefined);
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|vars\.|id-token|GH_TOKEN|NODE_AUTH_TOKEN/);
  assert.deepEqual(
    job.steps.filter((step) => step.uses).map((step) => step.uses.split("@")[0]),
    ["actions/checkout", "actions/checkout", "actions/setup-node"],
  );
  for (const step of job.steps.filter((candidate) => /actions\/checkout@/.test(candidate.uses))) {
    assert.equal(step.with["persist-credentials"], false);
  }
});

test("no release job restores a dependency or build cache", () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps) {
      assert.doesNotMatch(step.uses ?? "", /actions\/cache|\.github\/actions\/install/, `${id}: ${step.name}`);
      if (/actions\/setup-node@/.test(step.uses ?? "")) {
        assert.equal(step.with["package-manager-cache"], false, `${id}: ${step.name}`);
        assert.equal(step.with.cache, undefined, `${id}: ${step.name}`);
        assert.equal(step.with["node-version"], 24, `${id}: ${step.name}`);
      }
    }
  }
});

test("attestation and publication both require the pack job and every test shard", () => {
  const { attest, publish } = workflow.jobs;
  assert.deepEqual(attest.needs, ["plan", "verify", "test", "stage"]);
  assert.deepEqual(publish.needs, ["plan", "verify", "test", "stage", "attest"]);
  // A status function such as always() would let a job run past a failed or
  // skipped dependency; the plain condition keeps the implicit success().
  for (const job of [attest, publish]) {
    assert.equal(job.if, "needs.plan.outputs.has_packages == 'true' && (github.event_name == 'push' || inputs.channel == 'staging')");
  }
  assert.doesNotMatch(workflow.jobs.handoff.if, /always\(\)|failure\(\)|cancelled\(\)/);
  assert.ok(workflow.jobs.handoff.needs.includes("production"));
});

test("no job after packing can act unless every test shard passed", () => {
  // Before the suite moved beside packing, everything downstream of `verify`
  // inherited its test gate. Now each job that attests, publishes, hands off,
  // or consumes the packed artifact must reach `test` through its own needs,
  // and none may use a status function that runs past a failed dependency.
  const needsOf = (id) => [workflow.jobs[id].needs ?? []].flat();
  const ancestors = (id, seen = new Set()) => {
    for (const parent of needsOf(id)) if (!seen.has(parent)) { seen.add(parent); ancestors(parent, seen); }
    return seen;
  };
  const gated = Object.keys(workflow.jobs).filter((id) => !["plan", "test", "verify", "authorize", "production", "handoff"].includes(id));
  assert.deepEqual(gated.sort(), ["attest", "publish", "registry", "stage", "sync"]);
  for (const id of gated) {
    assert.ok(ancestors(id).has("test"), id);
    assert.doesNotMatch(workflow.jobs[id].if ?? "", /always\(\)|failure\(\)|cancelled\(\)|success\(\)/, id);
  }
  // The test job itself must cover the suite: every shard of one matrix.
  assert.equal(workflow.jobs.test.strategy["fail-fast"], false);
});

test("the shard runner reads its timings from beside the trusted script", async () => {
  // The release job runs the policy checkout's runner with the release source
  // as the working directory, so a path relative to that directory would read
  // (or miss) the source's copy instead.
  const { TIMINGS_PATH } = await import("./test-shards.mjs");
  assert.equal(TIMINGS_PATH, fileURLToPath(new URL("../ci/test-timings.json", import.meta.url)));
});

test("mints a narrowed Cloud workflow token only after publish succeeds", () => {
  const handoff = workflow.jobs.handoff;
  assert.deepEqual(handoff.needs, ["authorize", "production"]);
  assert.equal(handoff.if, "needs.authorize.outputs.should_handoff == 'true'");
  assert.equal(handoff.environment, "release-control");
  assert.deepEqual(handoff.permissions, { contents: "read" });

  const tokenStep = handoff.steps.find(
    (step) => step.name === "Mint the Cloud workflow token",
  );
  assert.equal(tokenStep.with.repositories, "thally-cloud");
  assert.equal(tokenStep.with["permission-actions"], "write");
  assert.equal(tokenStep.with["permission-contents"], "read");
  const dispatchStep = handoff.steps.find(
    (step) => step.name === "Dispatch the cloud release tail",
  );
  assert.match(dispatchStep.run, /workflow run promote-scaffold-release\.yml/);
  assert.match(dispatchStep.run, /-f automated=true/);
  assert.match(dispatchStep.run, /request_id="handoff-\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}"/);
});

test("recovers immutable sources with the current trusted release policy", () => {
  const planSteps = workflow.jobs.plan.steps;
  const verifySteps = workflow.jobs.verify.steps;
  const handoffSteps = workflow.jobs.handoff.steps;
  assert.ok(planSteps.some((step) => step.name === "Checkout trusted release policy"));
  assert.ok(planSteps.some((step) => step.name === "Checkout immutable release source"));
  assert.ok(verifySteps.some((step) => step.name === "Checkout trusted release policy"));
  assert.ok(verifySteps.some((step) => step.name === "Checkout immutable release source"));
  assert.ok(
    verifySteps.some(
      (step) => step.name === "Select the authorized immutable release source",
    ),
  );
  const testSteps = workflow.jobs.test.steps;
  for (const name of ["Checkout trusted release policy", "Checkout immutable release source",
    "Select the authorized immutable release source"]) {
    assert.ok(testSteps.some((step) => step.name === name), name);
  }
  assert.ok(handoffSteps.some((step) => step.name === "Checkout trusted handoff policy"));
  const prepare = handoffSteps.find(
    (step) => step.name === "Validate and prepare the immutable locator",
  );
  assert.equal(prepare.env.RELEASE_SOURCE_DIRECTORY, "release-source");
});

test("bumps the scaffold package graph before refreshing the lockfile", () => {
  const bumpStep = promotionWorkflow.jobs.promote.steps.find(
    (step) => step.name === "Bump package patch versions",
  );

  assert.match(bumpStep.run, /bump-release-packages\.mjs/);
  assert.match(
    bumpStep.run,
    /npm install --package-lock-only --ignore-scripts/,
  );
  assert.doesNotMatch(bumpStep.run, /npm version/);
});

test("keeps the one-click coordinator on main with a short-lived App token", () => {
  const releaseJob = fullReleaseWorkflow.jobs.release;
  assert.equal(releaseJob.environment, "release-control");
  assert.deepEqual(fullReleaseWorkflow.permissions, { contents: "read" });
  assert.match(
    releaseJob.steps.find((step) => step.name === "Reject non-main dispatches")
      .run,
    /refs\/heads\/main/,
  );

  const tokenStep = releaseJob.steps.find(
    (step) => step.name === "Mint the release coordinator token",
  );
  assert.match(tokenStep.uses, /actions\/create-github-app-token@[0-9a-f]{40}/);
  assert.match(tokenStep.with.repositories, /thally\nstarter\nthally-cloud/);
  assert.equal(
    tokenStep.with["private-key"],
    "${{ secrets.RELEASE_COORDINATOR_PRIVATE_KEY }}",
  );
  assert.equal(
    tokenStep.with["client-id"],
    "${{ vars.RELEASE_COORDINATOR_CLIENT_ID }}",
  );
  assert.equal(tokenStep.with["permission-actions"], "write");
  assert.equal(tokenStep.with["permission-contents"], "read");
});

test("coordinates the exact starter, package, and Cloud release workflows", () => {
  const script = [
    jobScript(fullReleaseWorkflow.jobs.release),
    jobScript(fullReleaseWorkflow.jobs.publication),
  ].join("\n");
  assert.match(script, /workflow run sync-runtime\.yml/);
  assert.match(script, /-f runtime_ref="\$RUNTIME_SHA"/);
  assert.match(script, /workflow run promote-release\.yml/);
  assert.match(script, /-f starter_sha="\$STARTER_SHA"/);
  assert.match(script, /-f release_base_sha="\$RUNTIME_SHA"/);
  assert.match(script, /workflow publish-packages\.yml/);
  assert.match(script, /actions\/workflows\/promote-scaffold-release\.yml\/runs/);
  assert.match(script, /gh run watch/);
});

test("recovers the current stable record before selecting another runtime", () => {
  const steps = fullReleaseWorkflow.jobs.release.steps;
  const detectIndex = steps.findIndex(
    (step) => step.name === "Detect an already-stable release before selecting new work",
  );
  const syncIndex = steps.findIndex(
    (step) => step.name === "Start the standalone starter synchronization",
  );
  const detect = steps[detectIndex];
  const sync = steps[syncIndex];
  assert.ok(detectIndex >= 0 && detectIndex < syncIndex);
  assert.match(detect.run, /runtime_head.*record_sha/);
  assert.match(detect.run, /starter_head.*source\.commitSha/);
  assert.match(detect.run, /current_stable=true/);
  assert.equal(sync.if, "steps.release.outputs.current_stable != 'true'");
});

test("auto-merges release records only after the exact PR CI run succeeds", () => {
  assert.equal(promotionWorkflow.jobs.promote.environment, "release-control");
  const mergeStep = promotionWorkflow.jobs.promote.steps.find(
    (step) => step.name === "Merge after CI succeeds",
  );
  assert.equal(
    mergeStep.if,
    "inputs.auto_merge && github.actor == vars.RELEASE_COORDINATOR_ACTOR",
  );
  assert.match(mergeStep.run, /--workflow ci\.yml/);
  assert.match(mergeStep.run, /ci_conclusion="\$\(run_conclusion "\$GITHUB_REPOSITORY" "\$run_id"\)"/);
  assert.match(mergeStep.run, /if \[\[ "\$ci_conclusion" != "success" \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/);
  assert.match(mergeStep.run, /base_sha.*EXPECTED_BASE_SHA/);
  assert.match(mergeStep.run, /current_base.*commits\/main/);
  assert.match(mergeStep.run, /current_base.*EXPECTED_BASE_SHA/);
  assert.match(mergeStep.run, /final_base.*EXPECTED_BASE_SHA/);
  assert.match(mergeStep.run, /--match-head-commit "\$head_sha"/);
});

test("computes and correlates releases from frozen source commits", () => {
  const sourceStep = promotionWorkflow.jobs.promote.steps.find(
    (step) => step.name === "Prove the selected sources are on main",
  );
  const computeStep = promotionWorkflow.jobs.promote.steps.find(
    (step) => step.name === "Compute the new scaffold release record",
  );
  assert.match(sourceStep.run, /starter_sha=\$selected_sha/);
  assert.match(sourceStep.run, /runtime_sha=\$selected_runtime_sha/);
  assert.match(sourceStep.run, /RELEASE_BASE_SHA.*selected_release_base/);
  assert.match(sourceStep.run, /release_base_sha=\$selected_release_base/);
  assert.equal(
    computeStep.env.STARTER_SHA_INPUT,
    "${{ steps.sources.outputs.starter_sha }}",
  );
  assert.equal(
    computeStep.env.RUNTIME_SHA_INPUT,
    "${{ steps.sources.outputs.runtime_sha }}",
  );

  const controllerScript = [
    jobScript(fullReleaseWorkflow.jobs.release),
    jobScript(fullReleaseWorkflow.jobs.publication),
  ].join("\n");
  assert.match(controllerScript, /commits\?path=.*stable-scaffold-release\.json/);
  assert.match(controllerScript, /candidate_record/);
  assert.match(controllerScript, /-f release_commit_sha="\$RECORD_SHA"/);
  assert.match(controllerScript, /displayTitle == .*Publish packages · \$REQUEST_ID/);
  assert.match(controllerScript, /actor\.login == \$actor/);
  assert.match(controllerScript, /scaffold-production · automated/);
  assert.match(controllerScript, /event=repository_dispatch/);
  assert.match(controllerScript, /LEGACY_RELEASE_ACTOR/);
  assert.match(controllerScript, /legacy_log/);
  // An expired legacy run log must not abort the resume check.
  assert.match(controllerScript, /if ! legacy_log="\$\(/);
  assert.match(controllerScript, /--log 2>\/dev\/null\s*\)"; then\s+echo "::notice::[^\n]*\n\s+continue/);
});

test("overlaps the starter synchronization with the release-record promotion", () => {
  const job = fullReleaseWorkflow.jobs.release;
  const order = [
    "Detect an already-stable release before selecting new work",
    "Start the standalone starter synchronization",
    "Freeze and verify the starter selection",
    "Check whether this pair is already stable",
    "Start the immutable release-record promotion",
    "Require the starter synchronization to succeed",
    "Wait for the merged release record",
    "Resolve the published release record",
  ].map((name) => {
    namedStep(job, name);
    return job.steps.findIndex((step) => step.name === name);
  });
  assert.deepEqual(order, [...order].sort((left, right) => left - right));

  // The first wait ends when the starter pull request exists, not when the
  // starter run does; the whole run is watched only after promotion started.
  const sync = namedStep(job, "Start the standalone starter synchronization");
  assert.doesNotMatch(sync.run, /gh run watch/);
  assert.match(sync.run, /select\(\.name == "Open synchronization pull request" and \.status == "completed"\)/);
  assert.match(sync.run, /"\$pr_step" != "success"/);
  assert.match(sync.run, /ended .* before opening its pull request/);
  assert.match(sync.run, /run_id=\$run_id/);

  const promotion = namedStep(job, "Start the immutable release-record promotion");
  assert.equal(promotion.if, "steps.stable.outputs.needed == 'true'");
  assert.doesNotMatch(promotion.run, /gh run watch/);
  assert.match(promotion.run, /run_id=\$run_id/);

  const wait = namedStep(job, "Wait for the merged release record");
  assert.equal(wait.if, "steps.stable.outputs.needed == 'true'");
  assert.match(wait.run, /conclusion="\$\(run_conclusion thallylabs\/thally "\$PROMOTION_RUN_ID"\)"/);
  assert.match(wait.run, /if \[\[ "\$conclusion" != "success" \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/);
  assert.equal(wait.env.PROMOTION_RUN_ID, "${{ steps.promotion.outputs.run_id }}");
});

test("selects the starter commit its own synchronization run produced", () => {
  const job = fullReleaseWorkflow.jobs.release;
  const selection = namedStep(job, "Freeze and verify the starter selection");
  assert.equal(selection.if, "steps.release.outputs.current_stable != 'true'");
  assert.equal(selection.env.SYNC_RUN_ID, "${{ steps.sync.outputs.run_id }}");
  // The run's merge step decides between starter main and the pull request,
  // so a pull request left open by an earlier attempt is never selected when
  // this run changed nothing.
  assert.match(selection.run, /select\(\.name == "Merge after CI succeeds"\)/);
  const unchanged = offsetOf(selection.run, /\n\s+skipped\)\n\s+starter_sha="\$\(gh api repos\/thallylabs\/starter\/commits\/main --jq \.sha\)"/);
  const changed = offsetOf(selection.run, /\n\s+in_progress\|success\)/);
  const unknown = offsetOf(selection.run, /\n\s+\*\)\n\s+echo "::error::[^\n]*\n\s+exit 1/);
  assert.ok(unchanged < changed && changed < unknown);
  assert.match(selection.run, /sync_branch="automation\/runtime-\$\{RUNTIME_SHA:0:12\}"/);
  assert.match(selection.run, /git\/ref\/heads\/\$sync_branch/);
  assert.match(selection.run, /pulls\?state=open&base=main&head=thallylabs:\$sync_branch/);
  assert.match(selection.run, /"\$branch_sha" == "\$pr_head_sha"/);
  // Whichever commit is selected must pin the runtime being released.
  const pin = offsetOf(selection.run, /contents\/starter-release\.json\?ref=\$starter_sha/);
  const mismatch = offsetOf(selection.run, /"\$pinned_runtime" != "\$RUNTIME_SHA"/);
  const output = offsetOf(selection.run, /starter_sha=\$starter_sha" >> "\$GITHUB_OUTPUT"/);
  assert.ok(unknown < pin && pin < mismatch && mismatch < output);
});

test("the blocking stage fails unless the starter synchronization succeeds", () => {
  const job = fullReleaseWorkflow.jobs.release;
  const required = namedStep(job, "Require the starter synchronization to succeed");
  // Not conditional on a promotion: an already-recorded pair still requires it.
  assert.equal(required.if, "steps.release.outputs.current_stable != 'true'");
  assert.equal(required["continue-on-error"], undefined);
  assert.equal(required.env.SYNC_RUN_ID, "${{ steps.sync.outputs.run_id }}");
  assert.equal(required.env.STARTER_SHA, "${{ steps.starter.outputs.starter_sha }}");

  // The run's result is read from its recorded conclusion, with retries; a
  // failing `gh run watch` alone (for example a network error) decides nothing.
  assert.match(required.run, /gh run watch "\$SYNC_RUN_ID" --repo thallylabs\/starter >&2 \|\| true/);
  assert.doesNotMatch(required.run, /--exit-status/);
  assert.match(required.run, /--json status,conclusion \\\n\s+--jq 'select\(\.status == "completed"\) \| \.conclusion'/);
  // The selected commit itself, not just some synchronization, reached main,
  // and "not on main" needs two agreeing reads.
  assert.match(required.run, /compare\/\$\{STARTER_SHA\}\.\.\.main" --jq \.status/);
  assert.match(required.run, /ahead\|identical\)\n\s+echo landed/);
  assert.match(required.run, /behind\|diverged\)\n\s+missing=\$\(\(missing \+ 1\)\)\n\s+if \[\[ "\$missing" -ge 2 \]\]; then\n\s+echo missing/);
  assert.equal(required.run.match(/delay=\$\(\(delay \* 2\)\)/g).length, 2);

  // Success is exactly: the run succeeded and the commit landed. Everything
  // else exits non-zero.
  const success = offsetOf(required.run, /if \[\[ "\$conclusion" == "success" && "\$state" == "landed" \]\]; then\n\s+exit 0\nfi/);
  assert.ok(success < offsetOf(required.run, /case "\$\{conclusion:-unobserved\}\/\$state" in/));
  assert.match(required.run, /esac\nexit 1\n?$/);
  assert.equal(required.run.match(/exit 0/g).length, 1);

  // The promotion is cancelled only when the commit will definitely not
  // land, or the run failed and the commit is not known to have landed.
  const branches = Object.fromEntries(
    [...required.run.matchAll(/\n {2}(\S+)\)\n([\s\S]*?)\n {4};;/g)].map((match) => [match[1], match[2]]),
  );
  assert.deepEqual(Object.keys(branches), [
    "success/missing", "success/unknown", "unobserved/landed", "unobserved/*", "*/landed", "*/missing", "*",
  ]);
  const cancels = Object.entries(branches)
    .filter(([, body]) => /\bstop_promotion\b/.test(body))
    .map(([pattern]) => pattern);
  assert.deepEqual(cancels, ["success/missing", "*/missing", "*"]);
  // Only the case that really is a non-fast-forward merge says so.
  const blamesSquash = Object.entries(branches)
    .filter(([, body]) => /squash/.test(body))
    .map(([pattern]) => pattern);
  assert.deepEqual(blamesSquash, ["success/missing"]);
  assert.ok(Object.values(branches).every((body) => /::error::/.test(body)));
  assert.match(required.run, /gh run cancel "\$PROMOTION_RUN_ID" --repo thallylabs\/thally/);
});

test("ends the controller at verified staging with a read-only observer", () => {
  assert.deepEqual(Object.keys(fullReleaseWorkflow.jobs), ["release", "publication"]);
  const blocking = fullReleaseWorkflow.jobs.release;
  const tail = fullReleaseWorkflow.jobs.publication;
  assert.deepEqual(blocking.steps.map(step => step.name).slice(-4), [
    "Resolve the published release record",
    "Re-drive an interrupted stable release",
    "Resolve the active release",
    "Write blocking-stage summary",
  ]);
  const resume = namedStep(blocking, "Re-drive an interrupted stable release");
  assert.equal(resume.if, "steps.stable.outputs.needed == 'false' && steps.stable.outputs.cloud_complete != 'true'");
  assert.match(resume.run, /gh workflow run publish-packages\.yml/);
  assert.match(resume.run, /--ref main/);
  assert.match(resume.run, /-f request_id="\$REQUEST_ID"/);
  assert.match(resume.run, /-f channel=staging/);
  assert.match(resume.run, /-f release_commit_sha="\$RECORD_SHA"/);
  assert.doesNotMatch(jobScript(blocking), /--workflow publish-packages\.yml|stage_only|channel=production|Publish packages ·/);
  assert.match(namedStep(blocking, "Write blocking-stage summary").run, /Verify npm staging/);

  assert.equal(tail.needs, "release");
  assert.equal(tail.name, "Verify npm staging");
  assert.equal(tail.if, undefined);
  assert.equal(tail.environment, undefined);
  assert.deepEqual(tail.permissions, { actions: "read", contents: "read" });
  assert.doesNotMatch(JSON.stringify(tail), /secrets\.|create-github-app-token|thally-cloud|sync-public-toolchain|promote-scaffold-release|npm-production/);
  for (const job of [blocking, tail]) {
    assert.equal(job["continue-on-error"], undefined);
    assert.ok(job.steps.every(step => step["continue-on-error"] === undefined));
    assert.match(namedStep(job, "Reject non-main dispatches").run, /refs\/heads\/main/);
  }
  assert.deepEqual(tail.steps.map(step => [step.name, step.if]), [
    ["Reject non-main dispatches", undefined],
    ["Wait for npm staging", "needs.release.outputs.needed == 'true' || needs.release.outputs.cloud_complete != 'true'"],
    ["Write release summary", undefined],
  ]);
  assert.deepEqual(blocking.outputs, {
    needed: "${{ steps.stable.outputs.needed }}",
    cloud_complete: "${{ steps.stable.outputs.cloud_complete }}",
    record_sha: "${{ steps.active-release.outputs.record_sha }}",
    release_id: "${{ steps.active-release.outputs.release_id }}",
    new_release_id: "${{ steps.published.outputs.release_id }}",
    existing_release_id: "${{ steps.stable.outputs.release_id }}",
    request_id: "${{ steps.release.outputs.request_id }}",
    runtime_sha: "${{ steps.release.outputs.runtime_sha }}",
    starter_sha: "${{ steps.release.outputs.stable_starter_sha || steps.starter.outputs.starter_sha }}",
  });
  assert.doesNotMatch(JSON.stringify(blocking.outputs), /token/i);
  const wait = namedStep(tail, "Wait for npm staging");
  assert.deepEqual(wait.env, {
    GH_TOKEN: "${{ github.token }}",
    IS_NEW_RELEASE: "${{ needs.release.outputs.needed }}",
    RECORD_SHA: "${{ needs.release.outputs.record_sha }}",
    REQUEST_ID: "${{ needs.release.outputs.request_id }}",
  });
  assert.ok(wait["timeout-minutes"] > 0 && wait["timeout-minutes"] < tail["timeout-minutes"]);
});

test("observes the exact staging run and requires its managed sync dispatch", t => {
  const wait = namedStep(fullReleaseWorkflow.jobs.publication, "Wait for npm staging");
  const root = mkdtempSync(join(tmpdir(), "staging-observer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const sha = "a".repeat(40);
  // Execute the real jq filters against competing push and dispatch runs.
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "run list --repo thallylabs/thally --workflow publish-packages.yml --branch main --event "*)
    if [[ ! -f "$HOME/looked-up" ]]; then touch "$HOME/looked-up"; exit 1; fi
    [[ "$*" == *"--event $EVENT "* ]] || exit 2
    jq -r "\${!#}" <<< "$RUNS" ;;
  "run watch "*)
    echo "$3" >> "$HOME/watched"
    exit 1 ;;
  "run view "*" --json status,conclusion "*)
    echo "completed/$CONCLUSION" ;;
  "run view "*" --json jobs "*)
    jq -r "\${!#}" <<< "$JOBS" ;;
  *) exit 3 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  function execute({ event = "push", conclusion = "success", sync = "success" } = {}) {
    const output = join(root, "output");
    rmSync(output, { force: true });
    const result = spawnSync("bash", ["-c", wait.run], {
      encoding: "utf8", timeout: 10_000,
      env: {
        HOME: root, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output,
        GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "thallylabs/thally",
        IS_NEW_RELEASE: String(event === "push"), RECORD_SHA: sha, REQUEST_ID: "full-123-1",
        EVENT: event, CONCLUSION: conclusion,
        RUNS: JSON.stringify([
          { databaseId: 9, headSha: "b".repeat(40), displayTitle: "Publish packages · full-123-10" },
          { databaseId: 10, headSha: sha, displayTitle: "Publish packages" },
          { databaseId: 11, headSha: "c".repeat(40), displayTitle: "Publish packages · full-123-1" },
        ]),
        JOBS: JSON.stringify({ jobs: [
          { name: "Plan package release", conclusion: "success" },
          { name: "Start managed staging sync", conclusion: sync },
        ] }),
      },
    });
    return { ...result, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
  }
  for (const [event, runId] of [["push", 10], ["workflow_dispatch", 11]]) {
    const result = execute({ event });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `publish_run=${runId}\n`);
  }
  assert.equal(readFileSync(join(root, "watched"), "utf8"), "10\n11\n");
  for (const options of [{ conclusion: "failure" }, { sync: "skipped" }, { sync: "failure" }]) {
    const result = execute(options);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.output, "");
    assert.match(result.stdout, /::error::/);
  }
});

test("the release summary separates staged packages from completed production", t => {
  const summary = namedStep(fullReleaseWorkflow.jobs.publication, "Write release summary");
  const root = mkdtempSync(join(tmpdir(), "staging-summary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function render(complete) {
    const output = join(root, String(complete));
    const result = spawnSync("bash", ["-c", summary.run], {
      encoding: "utf8",
      env: {
        GITHUB_STEP_SUMMARY: output, EXISTING_CLOUD_COMPLETE: String(complete),
        NEW_RELEASE_ID: complete ? "" : "new-id", EXISTING_RELEASE_ID: "existing-id",
        RUNTIME_SHA: "runtime", STARTER_SHA: "starter", STAGING_RUN: complete ? "" : "42",
        GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "thallylabs/thally",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(output, "utf8");
  }
  const staged = render(false);
  assert.match(staged, /new-id/);
  assert.match(staged, /npm staging passed.*actions\/runs\/42.*continues asynchronously/);
  assert.match(staged, /production promotion/i);
  const live = render(true);
  assert.match(live, /existing-id/);
  assert.match(live, /already promoted to production/);
  assert.doesNotMatch(live, /npm staging passed|actions\/runs/);
});

test("accepts a pending starter commit only for the controller's merging dispatch", () => {
  const sources = namedStep(promotionWorkflow.jobs.promote, "Prove the selected sources are on main");
  assert.equal(
    sources.env.ALLOW_PENDING_STARTER,
    "${{ inputs.auto_merge && github.actor == vars.RELEASE_COORDINATOR_ACTOR }}",
  );
  // The runtime must always be on main; only the starter rule is relaxed.
  assert.match(sources.run, /git -C runtime-source merge-base --is-ancestor "\$selected_runtime_sha" origin\/main\n/);
  const offMain = offsetOf(sources.run, /if ! git -C starter-source merge-base --is-ancestor "\$selected_sha" origin\/main; then/);
  const strict = offsetOf(
    sources.run,
    /if \[\[ "\$ALLOW_PENDING_STARTER" != "true" \|\| -z "\$STARTER_SHA_INPUT" \]\]; then\n[^\n]*is not on starter main[^\n]*\n\s+exit 1/,
  );
  const pullRequest = offsetOf(sources.run, /pulls\?state=open&base=main&head=thallylabs:\$\{sync_branch\}/);
  const missing = offsetOf(sources.run, /if \[\[ -z "\$starter_pending_pr" \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/);
  const parent = offsetOf(
    sources.run,
    /"\$pending_parents" != "\$\(git -C starter-source rev-parse origin\/main\)" \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/,
  );
  assert.ok(offMain < strict && strict < pullRequest && pullRequest < missing && missing < parent);
  assert.match(sources.run, /sync_branch="automation\/runtime-\$\{selected_runtime_sha:0:12\}"/);
  assert.match(
    sources.run,
    /select\(\.head\.repo\.full_name == "thallylabs\/starter" and \.head\.ref == \$branch and \.head\.sha == \$sha\)/,
  );
  assert.match(sources.run, /starter_pending_pr=\$starter_pending_pr" >> "\$GITHUB_OUTPUT"/);
});

test("never merges a release record before its starter commit is on starter main", () => {
  const merge = namedStep(promotionWorkflow.jobs.promote, "Merge after CI succeeds");
  assert.equal(merge.env.STARTER_SHA, "${{ steps.sources.outputs.starter_sha }}");
  assert.match(
    merge.run,
    /starter_is_on_main\(\) \{\n\s+git -C starter-source fetch --no-tags --quiet origin main &&\n\s+git -C starter-source merge-base --is-ancestor "\$STARTER_SHA" FETCH_HEAD\n\}/,
  );
  const ci = offsetOf(merge.run, /if \[\[ "\$ci_conclusion" != "success" \]\]; then/);
  const wait = offsetOf(merge.run, /for attempt in \{1\.\.120\}; do\n\s+if starter_is_on_main; then/);
  const timeout = offsetOf(merge.run, /if \[\[ "\$starter_landed" != "true" \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/);
  const base = offsetOf(merge.run, /"\$current_base" != "\$EXPECTED_BASE_SHA" \|\| "\$final_base" != "\$EXPECTED_BASE_SHA"/);
  const gate = offsetOf(merge.run, /if ! starter_is_on_main; then\n[^\n]*::error::[^\n]*\n\s+exit 1\nfi\ngh pr merge "\$PR_NUMBER"/);
  assert.ok(ci < wait && wait < timeout && timeout < base && base < gate);
  assert.equal(merge.run.match(/gh pr merge/g).length, 1);

  // A starter merged by squash, or a superseded pull request, stops the
  // promotion with an actionable error instead of waiting for the timeout.
  assert.match(merge.run, /"\$starter_pr_head" != "\$STARTER_SHA" \]\]; then\n[^\n]*superseded[^\n]*\n\s+exit 1/);
  assert.match(merge.run, /"\$starter_pr_state" == "closed"[\s\S]*?fast-forward[^\n]*squash[^\n]*\n\s+exit 1/);

});

test("a failed controller promotion closes its record so a re-dispatch starts fresh", () => {
  const promote = promotionWorkflow.jobs.promote;
  const steps = promote.steps;
  const merge = namedStep(promote, "Merge after CI succeeds");
  const cleanup = namedStep(promote, "Close an unmerged release record after a failed promotion");
  assert.equal(steps.indexOf(cleanup), steps.indexOf(merge) + 1);
  assert.equal(steps.indexOf(cleanup), steps.length - 1);
  // Keyed on the computed release, not the pull request number, so it also
  // runs when the failure came before that number was recorded.
  assert.equal(
    cleanup.if,
    "(failure() || cancelled()) && inputs.auto_merge && github.actor == vars.RELEASE_COORDINATOR_ACTOR && steps.record.outputs.release_id != ''",
  );
  assert.equal(cleanup.env.RELEASE_ID, "${{ steps.record.outputs.release_id }}");
  assert.match(cleanup.run, /branch="release\/promote-\$\{RELEASE_ID\}"/);
  assert.match(cleanup.run, /"\$branch" =~ \^release\/promote-\[0-9\]\{4\}/);
  // Fail closed: nothing about the starter has to be proven before closing.
  assert.doesNotMatch(cleanup.run, /starter-source|merge-base|git fetch|exit 0/);
  assert.match(cleanup.run, /--state open \\\n\s+--json number,isCrossRepository/);
  assert.match(cleanup.run, /gh pr close "\$number"/);
  assert.match(cleanup.run, /\[\[ "\$failed" == "false" \]\]\n?$/);
  assert.doesNotMatch(cleanup.run, /gh pr merge/);
  // A merged record's branch is never deleted by cleanup.
  assert.ok(
    offsetOf(cleanup.run, /"\$merged_count" == "0" \|\| "\$merged_count" == "unknown" \]\] &&/) <
      offsetOf(cleanup.run, /--method DELETE "repos\/\$GITHUB_REPOSITORY\/git\/refs\/heads\/\$branch"/),
  );
  // A failed listing or close still removes the branch, which closes the
  // pull request on GitHub, and still fails the step.
  assert.match(cleanup.run, /if ! open_numbers="\$\(/);
  assert.match(cleanup.run, /\)" \|\| merged_count="unknown"/);

  // The next dispatch must not adopt the pull request this step closed.
  const open = namedStep(promote, "Open the release-record PR");
  assert.doesNotMatch(open.run, /gh pr view/);
  assert.match(open.run, /--state open \\\n\s+--json number,url,isCrossRepository/);
  assert.match(open.run, /map\(select\(\.isCrossRepository == false\)\) \| \.\[0\] \/\/ empty/);
  const lookup = offsetOf(open.run, /pr_json="\$\(open_pull_request\)"\nif \[\[ -z "\$pr_json" \]\]; then\n\s+gh pr create/);
  const guard = offsetOf(open.run, /if \[\[ ! "\$pr_number" =~ \^\[0-9\]\+\$ \]\]; then\n[^\n]*::error::[^\n]*\n\s+exit 1/);
  const output = offsetOf(open.run, /number=\$pr_number" >> "\$GITHUB_OUTPUT"/);
  assert.ok(lookup < guard && guard < output);
});

test("does not bump runtime packages after the starter source is frozen", () => {
  const openPullRequest = promotionWorkflow.jobs.promote.steps.find(
    (step) => step.name === "Open the release-record PR",
  );
  assert.doesNotMatch(openPullRequest.run, /packages\/core\/package\.json/);
  assert.doesNotMatch(openPullRequest.run, /packages\/migrate\/package\.json/);
});


test("proves historical upgrades before opening any immutable release record PR", () => {
  const steps = promotionWorkflow.jobs.promote.steps;
  const freeze = steps.findIndex(step => step.name === "Freeze outgoing stable upgrade baseline");
  const compute = steps.findIndex(step => step.name === "Compute the new scaffold release record");
  const gate = steps.findIndex(step => step.name === "Verify complete historical scaffold upgrades");
  const open = steps.findIndex(step => step.name === "Open the release-record PR");
  assert.ok(freeze >= 0 && freeze < compute && compute < gate && gate < open);
  assert.equal(steps[gate].if, undefined);
  assert.match(steps[gate].run, /verify-scaffold-upgrades\.mts/);
  assert.match(steps[gate].run, /starter-source/);
  assert.match(steps[gate].run, /outgoing-scaffold-release\.json/);
});

test("rechecks complete historical upgrades before artifact attestation and npm authority", () => {
  const steps = workflow.jobs.verify.steps;
  const gate = steps.findIndex(step => step.name === "Verify complete historical scaffold upgrades before packing");
  const pack = steps.findIndex(step => step.name === "Pack immutable release artifacts");
  assert.ok(gate >= 0 && gate < pack);
  assert.equal(steps[gate].if, undefined);
  assert.equal(steps[gate]["working-directory"], "release-source");
  assert.match(steps[gate].run, /BASE_SHA/);
  assert.match(steps[gate].run, /download/);
  assert.deepEqual(workflow.jobs.attest.needs, ["plan", "verify", "test", "stage"]);
  assert.deepEqual(workflow.jobs.publish.needs, ["plan", "verify", "test", "stage", "attest"]);
});

test("waits on other workflow runs without failing on a transient GitHub error", () => {
  // `gh run watch --exit-status` also exits non-zero when one API read fails,
  // which once failed a release whose publication went on to succeed. Every
  // wait reads the run's conclusion separately, and every lookup treats a
  // failed read as "not found yet".
  const helper = /run_conclusion\(\) \{\n\s+local repo="\$1" run="\$2" failures=0 state\n\s+while \[\[ "\$failures" -lt 10 \]\]; do\n\s+gh run watch "\$run" --repo "\$repo" >&2 \|\| true\n/;
  const waits = [
    [fullReleaseWorkflow.jobs.release, "Wait for the merged release record"],
    [fullReleaseWorkflow.jobs.publication, "Wait for npm staging"],
    [promotionWorkflow.jobs.promote, "Merge after CI succeeds"],
  ];
  for (const [job, name] of waits) {
    const { run } = namedStep(job, name);
    assert.match(run, helper, name);
    // The helper never fails the step itself; an empty answer is handled
    // by the caller's explicit success check.
    assert.match(run, /sleep 30\n\s+done\n\s+return 0\n\s*\}/, name);
  }
  for (const workflow of [fullReleaseWorkflow, promotionWorkflow]) {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (typeof step.run !== "string") continue;
        assert.doesNotMatch(step.run, /gh run watch[^\n]*--exit-status/, step.name);
        // Each polling lookup assigned inside a retry loop survives a failed read.
        for (const variable of ["run_id", "publish_run", "cloud_run", "publish_attempt"]) {
          const assignments = step.run.match(new RegExp(`\\b${variable}="\\$\\(\\n[\\s\\S]*?\\n\\s*\\)"[^\\n]*`, "g")) ?? [];
          for (const assignment of assignments) {
            assert.match(assignment, new RegExp(`\\)" \\|\\| ${variable}=""$`), `${step.name}: ${variable}`);
          }
        }
      }
    }
  }
});

test("rehearsal smoke tests both package sets without publishing", () => {
  const { stage, plan, verify } = workflow.jobs;
  const channel = workflow.on.workflow_dispatch.inputs.channel;
  assert.equal(channel.default, "rehearsal");
  assert.deepEqual(channel.options, ["rehearsal", "staging", "production"]);
  assert.deepEqual(stage.needs, ["plan", "verify", "test"]);
  assert.deepEqual(stage.permissions, { contents: "read" });
  assert.equal(stage.environment, undefined);
  assert.equal(namedStep(stage, "Download staging candidate").with["artifact-ids"], "${{ needs.verify.outputs.artifact_id }}");
  assert.equal(namedStep(stage, "Exercise staged CLI and MCP together").env.NPM_CHANNEL, "staging");
  for (const job of [plan, verify]) assert.match(jobScript(job), /--include-pending/);
  assert.equal(jobScript(stage).match(/stage-release\.mjs/g).length, 2);
  assert.doesNotMatch(jobScript(stage), /npm publish|gh workflow/);
});

test("staging checks exact bytes, registry smoke and unchanged production before dispatch", () => {
  const { publish, registry, sync } = workflow.jobs;
  assert.equal(namedStep(publish, "Download exact prereleases").with["artifact-ids"], "${{ needs.stage.outputs.staging_id }}");
  assert.equal(namedStep(publish, "Match the staged manifest").env.STAGED_SHA256, "${{ needs.stage.outputs.staging_digest }}");
  assert.match(jobScript(publish), /sha256sum -c -/);
  assert.deepEqual(registry.needs, ["plan", "verify", "stage", "publish"]);
  assert.equal(registry.environment, undefined);
  assert.match(jobScript(registry), /npm-release-channel\.mjs verify/);
  assert.match(jobScript(workflow.jobs.production), /npm-release-channel\.mjs stable/);
  assert.deepEqual(sync.needs, ["plan", "registry"]);
  assert.match(jobScript(sync), /sync-public-toolchain\.yml/);
  assert.match(jobScript(sync), /staging_run_id=.*GITHUB_RUN_ID/);
  assert.match(jobScript(sync), /staging_receipt=.*RECEIPT/);
});

test("only the managed production release restores tested stable bytes, with no npm approval", () => {
  const { authorize, production } = workflow.jobs;
  assert.equal(authorize.if, "github.event_name == 'workflow_dispatch' && inputs.channel == 'production' && github.ref == 'refs/heads/main'");
  assert.equal(authorize.environment, "release-control");
  assert.match(jobScript(authorize), /npm-release-channel\.mjs authorize/);
  assert.equal(production.needs, "authorize");
  assert.equal(production.permissions["id-token"], "write");
  assert.equal(production.environment, "npm-production");
  for (const job of [authorize, production]) {
    assert.doesNotMatch(jobScript(job), /npm (ci|test|pack)|pending_deployments|approval|--staging/);
    const restored = job.steps.filter(step => step.uses?.startsWith("actions/download-artifact"));
    assert.equal(restored.length, job === authorize ? 3 : 1);
    for (const step of restored) {
      assert.equal(step.with["run-id"], "${{ inputs.staging_run_id }}");
      assert.equal(step.with["digest-mismatch"], "error");
    }
  }
  assert.equal(namedStep(production, "Match the staged manifest").env.STAGED_SHA256, "${{ needs.authorize.outputs.manifest_sha256 }}");
  assert.match(jobScript(production), /sha256sum -c -/);
  assert.match(jobScript(production), /publish-release-artifacts\.mjs .release-artifacts/);
});
