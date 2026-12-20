/** Exercise the staging command with a real local npm tarball and no registry dependencies. */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./stage-release.mjs', import.meta.url))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function fixture(t, { version = '1.2.3', help = '[--require-complete]', checkExit = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'thally-stage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'download')
  const manifestPath = join(directory, 'manifest.json')
  const filename = 'test-cli.tgz'
  const tarball = join(directory, filename)
  const cli = { workspace: 'packages/cli', name: '@thallylabs/cli', version: '1.2.3' }
  await mkdir(directory)
  await mkdir(join(root, 'package/dist'), { recursive: true })
  await writeFile(join(root, 'package/package.json'), JSON.stringify({
    name: cli.name, version, bin: { thally: 'dist/index.js' },
    scripts: { postinstall: 'node -e "process.exit(1)"' },
  }))
  await writeFile(join(root, 'package/dist/index.js'), `#!/usr/bin/env node
    if (process.env.GITHUB_OUTPUT || process.env.GITHUB_STEP_SUMMARY || process.env.NODE_AUTH_TOKEN) process.exit(1)
    if (process.argv.slice(2).join(' ') === 'starter update --help') {
      console.log(${JSON.stringify(help)})
    } else if (process.argv.slice(2, 4).join(' ') === 'check --ci') {
      const fixture = process.argv[4]
      if (!require('node:fs').existsSync(fixture + '/src/content/quickstart.mdx')) process.exit(1)
      process.exit(${checkExit})
    } else process.exit(1)
  `)
  execFileSync('tar', ['-czf', tarball, 'package'], { cwd: root })
  const integrity = 'sha512-' + createHash('sha512').update(await readFile(tarball)).digest('base64')
  const plan = {
    schemaVersion: 1, sourceSha: 'a'.repeat(40),
    dispositions: [{ ...cli, disposition: 'publish' }], packages: [cli],
  }
  const planSha256 = sha256(`${JSON.stringify(plan, null, 2)}\n`)
  const manifest = { schemaVersion: 2, planSha256, plan, packages: [{ ...cli, filename, integrity }] }
  await writeFile(manifestPath, JSON.stringify(manifest))
  const env = {
    PATH: process.env.PATH, HOME: root, NODE_AUTH_TOKEN: 'test-only',
    RELEASE_SHA: plan.sourceSha, ARTIFACT_ID: '12345',
    GITHUB_STEP_SUMMARY: join(root, 'summary'), GITHUB_OUTPUT: join(root, 'output'),
  }
  const run = () => spawnSync(process.execPath, [script, manifestPath, planSha256], { cwd: root, env, encoding: 'utf8' })
  function rejects(pattern) {
    const result = run()
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, pattern)
    assert.equal(existsSync(env.GITHUB_OUTPUT), false)
    assert.equal(existsSync(env.GITHUB_STEP_SUMMARY), false)
  }
  return { run, rejects, directory, manifest, manifestPath, tarball, env }
}

test('stages a clean installation, exercises the installed binary and binds the exact manifest bytes', async t => {
  const { run, manifestPath, manifest, env } = await fixture(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const hash = sha256(await readFile(manifestPath))
  assert.equal(await readFile(env.GITHUB_OUTPUT, 'utf8'), `manifest_sha256=${hash}\n`)
  const summary = await readFile(env.GITHUB_STEP_SUMMARY, 'utf8')
  for (const expected of [hash, env.RELEASE_SHA, env.ARTIFACT_ID, '@thallylabs/cli', '1.2.3',
    manifest.packages[0].integrity, 'thally starter update --help', 'thally check --ci']) assert.ok(summary.includes(expected))
})

test('rejects a different source, altered plan or mismatched artifact identity before installation', async t => {
  const { rejects, env, manifestPath, manifest } = await fixture(t)
  env.RELEASE_SHA = 'b'.repeat(40)
  rejects(/source differs/)
  env.RELEASE_SHA = manifest.plan.sourceSha
  await writeFile(manifestPath, JSON.stringify({ ...manifest, plan: { ...manifest.plan, baseSha: 'c'.repeat(40) } }))
  rejects(/trusted planning job/)
  await writeFile(manifestPath, JSON.stringify({ ...manifest, packages: [] }))
  rejects(/artifact set is incomplete/)
  manifest.packages[0].version = '9.9.9'
  await writeFile(manifestPath, JSON.stringify(manifest))
  rejects(/allowlist does not match/)
})

test('rejects extra downloads, symlinks and changed tarball bytes', async t => {
  const { rejects, directory, tarball } = await fixture(t)
  const extra = join(directory, 'extra.tgz')
  await writeFile(extra, 'unexpected')
  rejects(/file set differs/)
  await rm(extra)
  await symlink(tarball, extra)
  rejects(/regular release files/)
  await rm(extra)
  await writeFile(tarball, 'tampered')
  rejects(/integrity changed/)
})

test('checks the package version inside the tarball even with matching integrity', async t => {
  const { rejects } = await fixture(t, { version: '1.2.4' })
  rejects(/unexpected package identity/)
})

test('refuses an executable that omits complete update support and emits no review evidence', async t => {
  const { rejects } = await fixture(t, { help: '--apply --require-complete-unsupported' })
  rejects(/smoke test failed/)
})

test('stops promotion when the executable rejects the starter navigation fixture', async t => {
  const { rejects } = await fixture(t, { checkExit: 1 })
  rejects(/smoke test failed for thally check --ci/)
})
