/**
 * Derive an npm prerelease from each verified stable artifact. No workspace,
 * package lifecycle hook or installed package participates in this operation.
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { isMainModule } from './main-module.mjs'
import { validateReleaseArtifacts } from './publish-release-artifacts.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const blockSize = 512
const padded = size => Math.ceil(size / blockSize) * blockSize

// npm pack emits a portable tar. Replace just the package.json record in
// memory, retaining every other header, file, permission and timestamp. Reject
// links and format extensions instead of interpreting alternate names or sizes.
function rewritePackage(bytes, artifact, versions) {
  if (integrity(bytes) !== artifact.integrity) throw new Error('Stable tarball changed during staging.')
  const tar = gunzipSync(bytes, { maxOutputLength: 100 * 1024 * 1024 })
  let record
  let offset = 0
  while (offset < tar.length && tar[offset] !== 0) {
    const header = tar.subarray(offset, offset + blockSize)
    const name = header.toString('utf8', 0, 100).split('\0')[0]
    const prefix = header.toString('utf8', 345, 500).split('\0')[0]
    const path = prefix ? `${prefix}/${name}` : name
    const octal = header.toString('ascii', 124, 136).replace(/[\0 ]+$/, '').trimStart()
    const size = Number.parseInt(octal, 8)
    const start = offset + blockSize
    const end = start + padded(size)
    if (header.toString('ascii', 257, 262) !== 'ustar' || ![0, 48, 53].includes(header[156]) ||
        !/^[0-7]+$/.test(octal) || end > tar.length || !path.startsWith('package/') ||
        path.includes('\\') || path.includes('//') || path.split('/').some(part => part === '..' || part === '.')) {
      throw new Error('Unsupported npm tar entry.')
    }
    if (path === 'package/package.json') {
      if (record || header[156] === 53) throw new Error('Expected exactly one regular package manifest.')
      record = { offset, header, end, contents: tar.subarray(start, start + size) }
    }
    offset = end
  }
  if (!record || tar.length - offset < 2 * blockSize || tar.subarray(offset).some(byte => byte !== 0)) {
    throw new Error('Invalid npm tar manifest or trailer.')
  }

  const pkg = JSON.parse(record.contents.toString('utf8'))
  if (pkg.name !== artifact.name || pkg.version !== artifact.version) throw new Error('Unexpected package identity.')
  pkg.version = versions.get(pkg.name)
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (versions.has(name)) pkg[field][name] = versions.get(name)
    }
  }

  const body = json(pkg)
  const { header } = record
  header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  // The tar checksum is the sum of header bytes with its own field blanked.
  header.fill(32, 148, 156)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return gzipSync(Buffer.concat([
    tar.subarray(0, record.offset + blockSize), body, Buffer.alloc(padded(body.length) - body.length),
    tar.subarray(record.end),
  ]))
}

/**
 * Generate a separate version-2 manifest and immutable prerelease tarballs.
 * The workflow supplies its trusted plan digest. A local rehearsal can use
 * the embedded digest for consistency checking without publishing authority.
 */
export async function createStagingPackages(manifestPath, outputDir, expectedPlanSha256) {
  const expected = expectedPlanSha256 ?? JSON.parse(await readFile(manifestPath, 'utf8')).planSha256
  const { manifest: stable } = await validateReleaseArtifacts(manifestPath, expected)
  if (!/^[a-f0-9]{40}$/.test(stable.plan.sourceSha)) throw new Error('Staging requires a full source commit.')
  const suffix = `-staging.g${stable.plan.sourceSha}`
  const versions = new Map(stable.packages.map(pkg => [pkg.name, pkg.version + suffix]))
  const plan = structuredClone(stable.plan)
  for (const pkg of [...plan.packages, ...plan.dispositions]) {
    if (versions.has(pkg.name)) pkg.version = versions.get(pkg.name)
  }
  const planSha256 = sha256(json(plan))
  const manifest = { schemaVersion: 2, planSha256, plan, packages: [] }

  // Publish the output directory in one rename only after all inputs passed.
  const destination = resolve(outputDir)
  await mkdir(destination, { recursive: true })
  if ((await readdir(destination)).length) throw new Error('Staging output directory must be empty.')
  const temporary = await mkdtemp(join(dirname(destination), '.npm-staging-'))
  try {
    for (const artifact of stable.packages) {
      const bytes = await readFile(join(dirname(manifestPath), artifact.filename))
      const staging = rewritePackage(bytes, artifact, versions)
      const filename = artifact.filename.slice(0, -4) + suffix + '.tgz'
      await writeFile(join(temporary, filename), staging, { flag: 'wx' })
      manifest.packages.push({
        ...artifact, version: versions.get(artifact.name), filename, integrity: integrity(staging),
      })
    }
    const manifestBytes = json(manifest)
    await writeFile(join(temporary, 'manifest.json'), manifestBytes)
    await rename(temporary, destination)
    return {
      manifest, manifestPath: join(destination, 'manifest.json'), planSha256, manifestSha256: sha256(manifestBytes),
    }
  } finally {
    await rm(temporary, { force: true, recursive: true })
  }
}

if (isMainModule(import.meta.url)) {
  const [, , manifestPath, outputDir, expectedPlanSha256] = process.argv
  if (!expectedPlanSha256) throw new Error('Pass a stable manifest, staging output directory and trusted plan SHA-256.')
  const result = await createStagingPackages(manifestPath, outputDir, expectedPlanSha256)
  const output = `staging_plan_sha256=${result.planSha256}\nstaging_manifest_sha256=${result.manifestSha256}\n`
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, output)
  else process.stdout.write(output)
}
