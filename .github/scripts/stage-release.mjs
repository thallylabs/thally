/**
 * Rehearse the uploaded npm release in a fresh, unprivileged job. Only an
 * installation that passes every probe produces a manifest digest for promotion.
 */

import { spawnSync } from 'node:child_process'
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isMainModule } from './main-module.mjs'
import { validateReleaseArtifacts } from './publish-release-artifacts.mjs'
import { verifyReleaseInstall } from './verify-release-install.mjs'

// Execute installed code only in child processes. Load the MCP library surface
// directly because the package's default entry starts an interactive server.
export async function smokePackages(packages, directory, env) {
  const names = new Set(packages.map(({ name }) => name))
  const checks = []
  function probe(label, args, expected) {
    const result = spawnSync(process.execPath, args, {
      cwd: directory, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.status !== 0 || (expected && !expected.test(result.stdout))) {
      throw new Error(`Staged package smoke test failed for ${label}.`)
    }
    checks.push(label)
  }
  if (names.has('@thallylabs/cli')) {
    const cli = 'node_modules/.bin/thally'
    probe('thally starter update --help', [cli, 'starter', 'update', '--help'], /(?:^|\s|\[)--require-complete(?:\s|\]|$)/)

    // Exercise CLI delegation to the installed content checker, including the
    // root page and grouped navigation shapes used by standalone starters.
    const fixture = join(directory, 'site')
    await mkdir(join(fixture, 'src/content'), { recursive: true })
    await mkdir(join(fixture, 'public'))
    await writeFile(join(fixture, 'docs.json'), JSON.stringify({
      tabs: [{ tab: 'Docs', pages: ['intro', { group: 'Guide', pages: ['quickstart'] }] }],
    }))
    for (const slug of ['intro', 'quickstart']) {
      await writeFile(join(fixture, 'src/content', `${slug}.mdx`), [
        '---', `title: ${slug}`, 'description: Learn how to get started.', '---', '',
        'Get started with the product and verify that your documentation works.',
      ].join('\n'))
    }
    probe('thally check --ci', [cli, 'check', '--ci', fixture])
  }
  if (names.has('create-thally-docs')) {
    probe('create-thally-docs --help', ['node_modules/.bin/create-thally-docs', '--help'], /create-thally-docs/)
  }
  for (const [name, entry, member] of [
    ['create-thally-docs', 'create-thally-docs/starter-update', 'updateStarterProject'],
    ['@thallylabs/mcp', '@thallylabs/mcp/tools', 'getTool'],
    ['@thallylabs/core', '@thallylabs/core', 'slugify'],
    ['@thallylabs/migrate', '@thallylabs/migrate', 'migrateRepository'],
  ]) {
    if (!names.has(name)) continue
    probe(entry, ['--input-type=module', '--eval',
      'if (typeof (await import(process.argv[1]))[process.argv[2]] !== "function") process.exit(1)', entry, member])
  }
  return checks
}

/** Bind the staging result to a single trusted plan, upload and source commit. */
export async function stageRelease(manifestPath, expectedPlanSha256, env = process.env) {
  const { RELEASE_SHA, ARTIFACT_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = env
  if (!/^[a-f0-9]{40}$/.test(RELEASE_SHA) || !/^[1-9][0-9]*$/.test(ARTIFACT_ID) || !GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY) {
    throw new Error('Staging requires a release commit, artifact ID and Actions output paths.')
  }
  const files = await readdir(dirname(manifestPath), { withFileTypes: true })
  if (files.some(file => !file.isFile())) throw new Error('Only regular release files may be staged.')
  const { manifest, manifestSha256 } = await validateReleaseArtifacts(manifestPath, expectedPlanSha256, undefined, env.NPM_CHANNEL ?? 'production')
  if (manifest.plan.sourceSha !== RELEASE_SHA) throw new Error('Staged source differs from the selected release.')
  const expected = new Set([basename(manifestPath), ...manifest.packages.map(pkg => pkg.filename)])
  if (expected.size !== manifest.packages.length + 1 || files.length !== expected.size || files.some(file => !expected.has(file.name))) {
    throw new Error('The staged file set differs from the release manifest.')
  }

  const checks = await verifyReleaseInstall(manifestPath, {
    manifest,
    smoke: (directory, childEnv) => smokePackages(manifest.packages, directory, childEnv),
  })
  await appendFile(GITHUB_STEP_SUMMARY, [
    '### npm staging passed',
    '',
    `Source \`${RELEASE_SHA}\` · Artifact \`${ARTIFACT_ID}\``,
    '',
    `Manifest SHA-256 \`${manifestSha256}\``,
    '',
    '| Package | Version | Tarball integrity |',
    '| --- | --- | --- |',
    ...manifest.packages.map(pkg => `| \`${pkg.name}\` | \`${pkg.version}\` | \`${pkg.integrity}\` |`),
    '',
    'Clean install, package identities and public entrypoints passed.',
    ...checks.map(label => `- Passed \`${label}\``),
    '',
  ].join('\n'))
  await appendFile(GITHUB_OUTPUT, `manifest_sha256=${manifestSha256}\n`)
}

if (isMainModule(import.meta.url)) {
  await stageRelease(process.argv[2], process.argv[3])
}
