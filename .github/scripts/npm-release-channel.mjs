/** Bind the immutable production set to tested npm prereleases and the managed release. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isMainModule } from './main-module.mjs'
import { validateReleaseArtifacts } from './publish-release-artifacts.mjs'
import { verifyReleaseInstall } from './verify-release-install.mjs'
import { isNewerVersion } from './release-package-plan.mjs'
import { smokePackages } from './stage-release.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n')
const source = /^[a-f0-9]{40}$/
const runId = /^[1-9][0-9]*$/

/** No latest alias is allowed in a staging receipt. Match every staged sibling by name. */
export function releaseReceipt(stable, staged, id) {
  const sourceSha = stable.plan.sourceSha
  assert.match(sourceSha, source)
  assert.match(id, runId)
  assert.equal(staged.plan.sourceSha, sourceSha)
  assert.equal(stable.packages.length, staged.packages.length)
  assert.ok(stable.packages.length)
  const packages = stable.packages.map(({ name, version, integrity }, i) => {
    const item = staged.packages[i]
    assert.equal(item.name, name)
    assert.equal(item.version, version + '-staging.g' + sourceSha)
    return { name, version, integrity, stagingVersion: item.version, stagingIntegrity: item.integrity }
  })
  return { schemaVersion: 1, sourceSha, runId: id, packages }
}

async function registryVersion(name, version) {
  const url = 'https://registry.npmjs.org/' + encodeURIComponent(name) + '/' + version
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Could not read npm version for ' + name)
  const pkg = await response.json()
  assert.equal(pkg.name, name)
  return pkg
}

/** Snapshot production tags before staging and verify the installed registry payload after staging. */
async function registryCheck(mode, env) {
  const stable = read('.release-artifacts/manifest.json')
  const staged = read('.staging-artifacts/manifest.json')
  const receipt = releaseReceipt(stable, staged, env.GITHUB_RUN_ID)
  assert.equal(receipt.sourceSha, env.RELEASE_SHA)
  const latest = {}
  for (const pkg of receipt.packages) {
    latest[pkg.name] = (await registryVersion(pkg.name, 'latest'))?.version ?? null
    if (mode === 'verify') {
      const published = await registryVersion(pkg.name, pkg.stagingVersion)
      assert.equal(published?.dist?.integrity, pkg.stagingIntegrity)
      assert.equal((await registryVersion(pkg.name, 'staging'))?.version, pkg.stagingVersion)
    }
  }
  if (mode === 'before') return output('latest', JSON.stringify(latest))
  assert.deepEqual(latest, JSON.parse(env.PREVIOUS_LATEST), 'Production npm tags changed during staging')
  await verifyReleaseInstall('.staging-artifacts/manifest.json', { manifest: staged, registry: true,
    smoke: (directory, env) => smokePackages(staged.packages, directory, env),
  })
  mkdirSync('.stage-receipt')
  writeFileSync('.stage-receipt/receipt.json', JSON.stringify(receipt, null, 2) + '\n')
  output('receipt', JSON.stringify(receipt))
}

/** Only a live production capture for the exact tested main tree may release this set. */
export function verifyPromotion({ actor, expectedActor, requestId, releaseSha, stagingRunId, managed, staged }) {
  assert.match(releaseSha, source)
  assert.match(stagingRunId, runId)
  assert.ok(expectedActor && actor === expectedActor, 'Only the release coordinator can promote packages.')
  const match = /^platform-([1-9][0-9]*)-([1-9][0-9]*)$/.exec(requestId)
  assert.ok(match, 'Expected a platform release request.')
  const run = managed('actions/runs/' + match[1])
  assert.equal(run.path, '.github/workflows/capture-platform-release.yml')
  assert.equal(run.event, 'push')
  assert.equal(run.status, 'in_progress')
  assert.equal(run.head_branch, 'main')
  assert.match(run.head_sha, source)
  assert.equal(String(run.run_attempt), match[2])
  assert.equal(run.head_sha, managed('git/ref/heads/main').object.sha)
  const jobs = managed('actions/runs/' + match[1] + '/jobs?filter=latest&per_page=100').jobs
  for (const name of ['Approve latest release candidate', 'Preflight approved release compatibility', 'Verify approved public toolchain']) {
    assert.ok(jobs.some(job => job.name === name && job.conclusion === 'success'), 'Missing platform evidence: ' + name)
  }
  assert.ok(jobs.some(job => job.name === 'Promote staged npm packages' && String(job.run_attempt) === match[2] && job.status === 'in_progress'))
  const file = managed('contents/.github/npm-stage.json?ref=' + run.head_sha)
  const receipt = JSON.parse(Buffer.from(file.content, 'base64').toString())
  assert.equal(receipt.runId, stagingRunId)
  assert.equal(receipt.sourceSha, releaseSha)
  assert.equal(staged.repository.full_name, 'thallylabs/thally')
  assert.equal(staged.head_branch, 'main')
  assert.ok(staged.event === 'workflow_dispatch' || (staged.event === 'push' && staged.head_sha === releaseSha))
  assert.equal(staged.path, '.github/workflows/publish-packages.yml')
  assert.equal(staged.conclusion, 'success')
  assert.equal(String(staged.id), stagingRunId)
  // Compare the whole promoted feature against the previous production tree.
  // A later package-only change may have inherited a pending scaffold release.
  const parent = managed('git/commits/' + run.head_sha).parents[0].sha
  assert.match(parent, source)
  const record = sha => {
    const blob = managed('contents/packages/create-thally-docs/src/stable-scaffold-release.json?ref=' + sha)
    assert.match(blob.sha, source)
    return blob.sha
  }
  return { receipt, handoff: record(run.head_sha) !== record(parent) }
}

/** Check the artifacts from the original workflow without rebuilding or running package code. */
async function authorize(env) {
  const get = (path, token) => JSON.parse(execFileSync('gh', ['api', 'repos/thallylabs/' + path],
    { env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: token }, encoding: 'utf8' }))
  assert.match(env.STAGING_RUN_ID, runId)
  const { receipt, handoff } = verifyPromotion({
    actor: env.GITHUB_ACTOR, expectedActor: env.COORDINATOR_ACTOR, requestId: env.REQUEST_ID,
    releaseSha: env.RELEASE_SHA, stagingRunId: env.STAGING_RUN_ID,
    managed: path => get('thally-cloud/' + path, env.CLOUD_TOKEN),
    staged: get('thally/actions/runs/' + env.STAGING_RUN_ID, env.GH_TOKEN),
  })
  const stablePath = '.release-artifacts/manifest.json'
  const stagePath = '.staging-artifacts/manifest.json'
  const stable = await validateReleaseArtifacts(stablePath, read(stablePath).planSha256)
  const staged = await validateReleaseArtifacts(stagePath, read(stagePath).planSha256, undefined, 'staging')
  assert.deepEqual(releaseReceipt(stable.manifest, staged.manifest, env.STAGING_RUN_ID), receipt)
  assert.deepEqual(read('.stage-receipt/receipt.json'), receipt)
  for (const pkg of receipt.packages) {
    const metadata = await registryVersion(pkg.name, pkg.stagingVersion)
    assert.equal(metadata?.dist?.integrity, pkg.stagingIntegrity)
    const current = await registryVersion(pkg.name, 'latest')
    if (current) assert.ok(!isNewerVersion(current.version, pkg.version, pkg.name), 'Refusing a production downgrade.')
  }
  output('manifest_sha256', stable.manifestSha256)
  output('plan_sha256', stable.manifest.planSha256)
  output('should_handoff', String(handoff))
}

if (isMainModule(import.meta.url)) {
  const mode = process.argv[2]
  if (mode === 'authorize') await authorize(process.env)
  else if (mode === 'stable') {
    for (const pkg of read('.release-artifacts/manifest.json').packages) {
      const latest = await registryVersion(pkg.name, 'latest')
      assert.equal(latest?.version, pkg.version)
      assert.equal(latest?.dist?.integrity, pkg.integrity)
    }
  } else if (['before', 'verify'].includes(mode)) await registryCheck(mode, process.env)
  else throw new Error('Unknown package channel operation.')
}
