/** Authorization is tied to the deployment, not a dispatch input or a dist-tag. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { releaseReceipt, verifyPromotion } from './npm-release-channel.mjs'

const releaseSha = 'a'.repeat(40)
const cloud = 'b'.repeat(40)
const parent = 'c'.repeat(40)
const stable = { plan: { sourceSha: releaseSha }, packages: [
  { name: '@thallylabs/mcp', version: '1.0.0', integrity: 'stable' },
] }
const candidate = { plan: stable.plan, packages: [
  { name: '@thallylabs/mcp', version: '1.0.0-staging.g' + releaseSha, integrity: 'staged' },
] }
const receipt = releaseReceipt(stable, candidate, '43')
const actor = 'coordinator[bot]'

function fixture() {
  const jobs = ['Approve latest release candidate', 'Preflight approved release compatibility',
    'Verify approved public toolchain'].map(name => ({ name, conclusion: 'success', run_attempt: 1 }))
  jobs.push({ name: 'Promote staged npm packages', status: 'in_progress', run_attempt: 2 })
  const paths = {
    'actions/runs/42': { head_branch: 'main', head_sha: cloud, status: 'in_progress', run_attempt: 2,
      event: 'push', path: '.github/workflows/capture-platform-release.yml' },
    'git/ref/heads/main': { object: { sha: cloud } },
    'actions/runs/42/jobs?filter=latest&per_page=100': { jobs },
    ['contents/.github/npm-stage.json?ref=' + cloud]: { content: Buffer.from(JSON.stringify(receipt)).toString('base64') },
    ['git/commits/' + cloud]: { parents: [{ sha: parent }] },
    ['contents/packages/create-thally-docs/src/stable-scaffold-release.json?ref=' + cloud]: { sha: releaseSha },
    ['contents/packages/create-thally-docs/src/stable-scaffold-release.json?ref=' + parent]: { sha: parent },
  }
  const args = { actor, expectedActor: actor, releaseSha, stagingRunId: '43', requestId: 'platform-42-2',
    managed: key => paths[key],
    staged: { repository: { full_name: 'thallylabs/thally' }, head_branch: 'main', event: 'push', head_sha: releaseSha,
      path: '.github/workflows/publish-packages.yml', conclusion: 'success', id: 43 } }
  return { paths, args, jobs }
}

test('matches the two integrity values and rejects mixed sources or channels', () => {
  assert.equal(receipt.packages[0].stagingIntegrity, 'staged')
  assert.equal(receipt.packages[0].integrity, 'stable')
  assert.throws(() => releaseReceipt(stable, stable, '43'))
  assert.throws(() => releaseReceipt(stable, { ...candidate, plan: { sourceSha: cloud } }, '43'))
  assert.throws(() => releaseReceipt(stable, { ...candidate, packages: [] }, '43'))
})

test('retries reuse completed deployment checks and retain the cumulative scaffold handoff', () => {
  const { paths, args } = fixture()
  assert.deepEqual(verifyPromotion(args), { receipt, handoff: true })
  paths['contents/packages/create-thally-docs/src/stable-scaffold-release.json?ref=' + parent].sha = releaseSha
  assert.deepEqual(verifyPromotion(args), { receipt, handoff: false })
})

test('rejects a manual, stale, unverified or mismatched production request', () => {
  for (const change of [
    f => { f.args.actor = 'maintainer' },
    f => { f.args.requestId = 'platform-42-1' },
    f => { f.args.releaseSha = parent },
    f => { f.paths['actions/runs/42'].event = 'pull_request' },
    f => { f.paths['git/ref/heads/main'].object.sha = parent },
    f => { f.jobs[0].conclusion = 'skipped' },
    f => { f.jobs.at(-1).run_attempt = 1 },
    f => { f.jobs.at(-1).status = 'completed' },
    f => { f.args.staged.id++ },
    f => { f.args.staged.conclusion = 'failure' },
    f => { f.args.staged.head_sha = parent },
    f => { f.args.staged.event = 'pull_request' },
  ]) {
    const f = fixture()
    change(f)
    assert.throws(() => verifyPromotion(f.args), String(change))
  }
})
