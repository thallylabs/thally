/** Exercise staging with real executable tar entries and a dependency-ordered plan. */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createStagingPackages } from './staging-packages.mjs'
import { publishReleaseArtifacts, validateReleaseArtifacts } from './publish-release-artifacts.mjs'

const source = '1'.repeat(40)
const prerelease = version => `${version}-staging.g${source}`
const hash = data => createHash('sha256').update(data).digest('hex')
const sri = data => 'sha512-' + createHash('sha512').update(data).digest('base64')
const json = obj => JSON.stringify(obj, null, 2) + '\n'
const tar = (file, ...args) => execFileSync('tar', [args[0], file, ...args.slice(1)], { encoding: 'utf8' })

async function fixture(t, { sourceSha = source, link = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'staging-versions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stable = join(root, 'stable')
  const path = join(stable, 'manifest.json')
  const out = join(root, 'staging')
  await mkdir(stable)
  const packages = [
    { name: 'lib', version: '1.0.0', workspace: 'packages/lib' },
    { name: '@docs/tool', version: '2.0.1', workspace: 'packages/tool' },
  ]
  const plan = {
    schemaVersion: 1, sourceSha, packages,
    dispositions: [
      ...packages.map(pkg => ({ ...pkg, disposition: 'publish' })),
      { workspace: 'packages/other', name: 'other', version: '1.0.0', disposition: 'unchanged' },
    ],
  }
  const manifest = { schemaVersion: 2, plan, planSha256: hash(json(plan)), packages: [] }
  for (const pkg of packages) {
    const folder = join(root, pkg.workspace)
    await mkdir(join(folder, 'package/dist'), { recursive: true })
    const metadata = {
      name: pkg.name, version: pkg.version,
      bin: { tool: 'dist/tool.js' }, scripts: { prepack: 'exit 1', postinstall: 'exit 1' },
    }
    if (pkg.name === '@docs/tool') {
      // Force the staged package.json to occupy an additional tar block.
      metadata.description = 'x'.repeat(100)
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        metadata[field] = { lib: '1.0.0', other: '^1.0.0' }
      }
    }
    await writeFile(join(folder, 'package/package.json'), json(metadata))
    const bin = join(folder, 'package/dist/tool.js')
    if (link) await symlink('../package.json', bin)
    else await writeFile(bin, '#!/usr/bin/env node\nprocess.exit(1)\n', { mode: 0o755 })
    const filename = `${pkg.workspace.split('/')[1]}-${pkg.version}.tgz`
    const archive = join(stable, filename)
    execFileSync('tar', ['--format=ustar', '-czf', archive, 'package/package.json', 'package/dist/tool.js'], {
      cwd: folder, env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    manifest.packages.push({ ...pkg, filename, integrity: sri(await readFile(archive)) })
  }
  await writeFile(path, json(manifest))
  return { root, stable, out, path, manifest }
}

test('rewrites only staged versions and selected pins, preserving binaries, modes and stable artifacts', async t => {
  const { path, out, manifest, stable } = await fixture(t)
  const staged = await createStagingPackages(path, out, manifest.planSha256)
  const accepted = await validateReleaseArtifacts(staged.manifestPath, staged.planSha256, undefined, 'staging')
  assert.deepEqual(accepted.manifest, staged.manifest)
  await assert.rejects(validateReleaseArtifacts(staged.manifestPath, staged.planSha256), /allowlist/)
  assert.equal(staged.manifestPath, join(out, 'manifest.json'))
  assert.equal(staged.manifestSha256, hash(await readFile(staged.manifestPath)))
  assert.equal(staged.planSha256, hash(json(staged.manifest.plan)))
  assert.deepEqual(JSON.parse(await readFile(staged.manifestPath)), staged.manifest)
  assert.deepEqual(staged.manifest.plan.dispositions.at(-1), manifest.plan.dispositions.at(-1))
  assert.deepEqual(await readdir(out).then(entries => entries.sort()),
    ['manifest.json', ...staged.manifest.packages.map(p => p.filename)].sort())
  for (const [index, original] of manifest.packages.entries()) {
    const pkg = staged.manifest.packages[index]
    const file = join(out, pkg.filename)
    const before = join(stable, original.filename)
    assert.equal(pkg.version, prerelease(original.version))
    assert.equal(staged.manifest.plan.packages[index].version, pkg.version)
    assert.equal(staged.manifest.plan.dispositions[index].version, pkg.version)
    assert.equal(pkg.integrity, sri(await readFile(file)))
    assert.equal(original.integrity, sri(await readFile(before)))
    const embedded = JSON.parse(tar(file, '-xOf', 'package/package.json'))
    assert.equal(embedded.version, pkg.version)
    if (index === 1) {
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        assert.deepEqual(embedded[field], { lib: prerelease('1.0.0'), other: '^1.0.0' })
      }
    }
    assert.equal(tar(file, '-tf'), tar(before, '-tf'))
    assert.equal(tar(file, '-xOf', 'package/dist/tool.js'), tar(before, '-xOf', 'package/dist/tool.js'))
    assert.match(tar(file, '-tvf', 'package/dist/tool.js'), /^-rwxr-xr-x/)
  }
  assert.equal(await readFile(path, 'utf8'), json(manifest))
})

test('the CLI deterministically regenerates identical tarballs and emits both digests', async t => {
  const { path, out, root, manifest } = await fixture(t)
  const first = await createStagingPackages(path, out)
  const second = join(root, 'other')
  const output = join(root, 'output')
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./staging-packages.mjs', import.meta.url)), path, second, manifest.planSha256,
  ], { env: { ...process.env, GITHUB_OUTPUT: output } })
  assert.equal(await readFile(output, 'utf8'),
    `staging_plan_sha256=${first.planSha256}\nstaging_manifest_sha256=${first.manifestSha256}\n`)
  for (const name of await readdir(out)) assert.deepEqual(await readFile(join(out, name)), await readFile(join(second, name)))
  await assert.rejects(createStagingPackages(path, out), /must be empty/)
})

test('rejects a substituted plan or tampered stable bytes before generating any packages', async t => {
  const { path, out, stable, manifest } = await fixture(t)
  await assert.rejects(createStagingPackages(path, out, 'f'.repeat(64)), /trusted planning job/)
  await writeFile(join(stable, manifest.packages.at(-1).filename), 'changed')
  await assert.rejects(createStagingPackages(path, out), /integrity changed/)
  await assert.rejects(readdir(out), { code: 'ENOENT' })
})

test('refuses abbreviated source commits and symlink entries', async t => {
  const abbreviated = await fixture(t, { sourceSha: 'abcd1234' })
  await assert.rejects(createStagingPackages(abbreviated.path, abbreviated.out), /full source commit/)
  const linked = await fixture(t, { link: true })
  await assert.rejects(createStagingPackages(linked.path, linked.out), /Unsupported npm tar entry/)
  assert.deepEqual(await readdir(linked.out), [])
})

test('staging and stable publication have disjoint tags, tarballs and version formats', async t => {
  const { path, out, manifest } = await fixture(t)
  const staged = await createStagingPackages(path, out, manifest.planSha256)
  for (const [channel, file, set, tag] of [
    ['production', path, manifest, 'latest'],
    ['staging', staged.manifestPath, staged.manifest, 'staging'],
  ]) {
    const writes = []
    const runCommand = (cmd, args) => {
      if (cmd === 'tar') return spawnSync(cmd, args, { encoding: 'utf8' })
      assert.equal(cmd, 'npm')
      if (args[0] === 'view') {
        const pkg = set.packages.find(item => item.name + '@' + item.version === args[1])
        assert.ok(pkg)
        if (!writes.includes(pkg.filename)) return { status: 1, stderr: 'E404' }
        return { status: 0, stdout: JSON.stringify({ integrity: pkg.integrity, tarball: pkg.filename }) }
      }
      assert.equal(args[0], 'publish')
      assert.deepEqual(args.slice(2), ['--tag', tag, '--access', 'public', '--ignore-scripts', '--provenance'])
      const pkg = set.packages[writes.length]
      assert.ok(args[1].endsWith(pkg.filename))
      writes.push(pkg.filename)
      return { status: 0 }
    }
    await assert.rejects(publishReleaseArtifacts(file, set.planSha256, {
      channel: channel === 'staging' ? 'production' : 'staging', runCommand,
    }), /allowlist/)
    assert.deepEqual(writes, [])
    await publishReleaseArtifacts(file, set.planSha256, { channel, runCommand })
    assert.deepEqual(writes, set.packages.map(p => p.filename))
  }
})
