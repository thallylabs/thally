/**
 * Publish prebuilt, attested npm tarballs without running repository code.
 *
 * The OIDC-enabled job executes only this dependency-free script. It validates
 * the artifact manifest, real tarball hashes, and embedded package identities,
 * then publishes those exact bytes. Same-version retries skip only when the
 * registry tarball has the same verified tar payload; gzip encodings can vary
 * across npm/zlib versions even when the package files are byte-for-byte equal.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'

function run(command, argumentsList, inherit = false) {
  const result = spawnSync(command, argumentsList, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  // Preserve npm's publish diagnostics while retaining its exact conflict
  // response for the narrow same-version recovery below.
  if (inherit) {
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
  }
  return result
}

async function sha512Integrity(path) {
  const bytes = await readFile(path)
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

/**
 * npm can acknowledge a publish before its metadata reaches every registry reader.
 * Allow 590 seconds of capped backoff: asynchronous processing can exceed five
 * minutes, but a missing version must still fail within a bounded release window.
 */
export const REGISTRY_SETTLE_ATTEMPTS = 33

/** Retry only absent metadata; malformed or unrelated registry failures remain fatal. */
export async function registryMetadata(spec, attempts, {
  runCommand = run,
  sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
} = {}) {
  let delayMs = 2_000
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = runCommand('npm', ['view', spec, 'dist', '--json'])
    if (result.status === 0) {
      const value = JSON.parse(result.stdout || 'null')
      if (typeof value?.integrity !== 'string' || !value.integrity || typeof value.tarball !== 'string') {
        throw new Error(`npm returned incomplete registry metadata for ${spec}.`)
      }
      return value
    }
    if (!result.stderr.includes('E404')) {
      throw new Error(`Unable to inspect ${spec}: ${result.stderr.trim()}`)
    }
    if (attempt < attempts - 1) {
      await sleep(delayMs)
      delayMs = Math.min(delayMs * 2, 20_000)
    }
  }
  return null
}

const MAX_REGISTRY_TARBALL_BYTES = 50 * 1024 * 1024
const MAX_UNPACKED_TARBALL_BYTES = 100 * 1024 * 1024

/** A compressed-byte mismatch is safe to skip only when npm's real tar payload matches. */
export function tarPayloadSha256(bytes) {
  return createHash('sha256')
    .update(gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_TARBALL_BYTES }))
    .digest('hex')
}

async function registryTarball(metadata) {
  const url = new URL(metadata.tarball)
  if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.port || url.username || url.password) {
    throw new Error('npm returned an unexpected registry tarball URL.')
  }
  const response = await fetch(url, { redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('Unable to read the published npm tarball.')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_REGISTRY_TARBALL_BYTES) throw new Error('The published npm tarball is too large.')
    chunks.push(Buffer.from(chunk))
  }
  const bytes = Buffer.concat(chunks)
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (integrity !== metadata.integrity) throw new Error('The published npm tarball did not match registry metadata.')
  return bytes
}

/** A generic E403 can mean missing permission; recover only npm's version-exists response. */
function isVersionExistsConflict(result, version) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const exactVersion = version.replaceAll('.', '\\.')
  return /\bE403\b/.test(output) &&
    new RegExp(`cannot publish over the previously published versions?:\\s*${exactVersion}(?:\\W|$)`, 'i').test(output)
}

/** Compare registry bytes with the already-attested local tarball before accepting a retry. */
async function verifyExistingPackage(spec, artifact, tarball, metadata, fetchRegistryTarball) {
  if (metadata.integrity === artifact.integrity) return
  const localPayload = tarPayloadSha256(await readFile(tarball))
  const publishedPayload = tarPayloadSha256(await fetchRegistryTarball(metadata))
  if (localPayload !== publishedPayload) {
    throw new Error(`${spec} exists with different package content.`)
  }
}

/** Verify release identity, contents and dependency order without registry access. */
export async function validateReleaseArtifacts(manifestPath, expectedPlanSha256, runCommand = run, channel = 'production') {
  const bytes = await readFile(manifestPath)
  const manifest = JSON.parse(bytes.toString('utf8'))
  if (
    manifest.schemaVersion !== 2 ||
    !manifest.plan ||
    manifest.plan.schemaVersion !== 1 ||
    !Array.isArray(manifest.plan.packages) ||
    !Array.isArray(manifest.plan.dispositions) ||
    !Array.isArray(manifest.packages) ||
    !/^[0-9a-f]{64}$/.test(expectedPlanSha256 ?? '')
  ) {
    throw new Error('The npm release artifact manifest is invalid.')
  }
  const actualPlanSha256 = createHash('sha256')
    .update(`${JSON.stringify(manifest.plan, null, 2)}\n`)
    .digest('hex')
  if (manifest.planSha256 !== expectedPlanSha256 || actualPlanSha256 !== expectedPlanSha256) {
    throw new Error('The npm release plan differs from the trusted planning job.')
  }
  if (!['production', 'staging'].includes(channel)) throw new Error('Unknown npm channel.')
  const expected = manifest.plan.packages
  const dispositions = manifest.plan.dispositions.filter((entry) => entry.disposition === 'publish')
  if (
    expected.length === 0 ||
    manifest.packages.length !== expected.length ||
    dispositions.length !== expected.length ||
    new Set(expected.map((entry) => entry.name)).size !== expected.length ||
    expected.some((entry) => !dispositions.some((item) =>
      item.workspace === entry.workspace && item.name === entry.name && item.version === entry.version,
    ))
  ) {
    throw new Error('The npm release artifact set is incomplete.')
  }

  const selectedNames = new Set(expected.map((entry) => entry.name))
  const validatedNames = new Set()
  for (const [index, artifact] of manifest.packages.entries()) {
    const { workspace, name: packageName, version } = expected[index]
    if (
      artifact.workspace !== workspace ||
      artifact.name !== packageName ||
      artifact.version !== version ||
      !/^packages\/[a-z0-9-]+$/.test(workspace) ||
      !/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(packageName) ||
      !(channel === 'production'
        ? /^\d+\.\d+\.\d+$/.test(version)
        : /^\d+\.\d+\.\d+-staging\.g[a-f0-9]{40}$/.test(version) &&
          version.endsWith('-staging.g' + manifest.plan.sourceSha)) ||
      !/^[a-zA-Z0-9@._+-]+\.tgz$/.test(artifact.filename) ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(artifact.integrity)
    ) {
      throw new Error('The npm release artifact allowlist does not match.')
    }
    const tarball = join(dirname(manifestPath), artifact.filename)
    if ((await sha512Integrity(tarball)) !== artifact.integrity) {
      throw new Error(`${artifact.name} tarball integrity changed after packing.`)
    }
    const embedded = runCommand('tar', ['-xOf', tarball, 'package/package.json'])
    if (embedded.status !== 0) {
      throw new Error(`Unable to read ${artifact.filename}.`)
    }
    const packageManifest = JSON.parse(embedded.stdout)
    if (
      packageManifest.name !== artifact.name ||
      packageManifest.version !== artifact.version ||
      packageManifest.private === true
    ) {
      throw new Error(`${artifact.filename} embeds unexpected package identity.`)
    }
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, range] of Object.entries(packageManifest[field] ?? {})) {
        if (!selectedNames.has(name)) continue
        const dependency = expected.find((entry) => entry.name === name)
        if (range !== dependency.version || !validatedNames.has(name)) {
          throw new Error(`${artifact.name} has an unpublished or out-of-order dependency on ${name}.`)
        }
      }
    }

    validatedNames.add(artifact.name)
  }
  return { manifest, manifestSha256: createHash('sha256').update(bytes).digest('hex') }
}

/** Validate and publish every tarball in topological order. */
export async function publishReleaseArtifacts(manifestPath, expectedPlanSha256, {
  channel = 'production',
  verifyOnly = false,
  runCommand = run,
  sleep,
  fetchRegistryTarball = registryTarball,
} = {}) {
  const { manifest } = await validateReleaseArtifacts(manifestPath, expectedPlanSha256, runCommand, channel)
  const verifiedArtifacts = []
  for (const artifact of manifest.packages) {
    const tarball = join(dirname(manifestPath), artifact.filename)
    const spec = `${artifact.name}@${artifact.version}`
    // A new version is expected to be absent. Waiting for repeated E404s
    // before its first publish only delays the dependency-ordered release.
    // Verify-only mode still waits for metadata from an earlier publish.
    const existing = await registryMetadata(spec, verifyOnly ? 6 : 1, {
      runCommand,
      sleep,
    })
    if (existing) await verifyExistingPackage(spec, artifact, tarball, existing, fetchRegistryTarball)
    verifiedArtifacts.push({ artifact, tarball, spec, existing })
  }

  // Validate every artifact and pre-existing npm version before the first
  // irreversible publish. Runtime failures can still leave a partial release,
  // but a malformed later tarball cannot.
  if (verifyOnly) {
    for (const { spec, existing } of verifiedArtifacts) {
      if (!existing) throw new Error(`${spec} is not published.`)
    }
    console.info(`Verified ${verifiedArtifacts.length} existing npm package(s) without publishing.`)
    return
  }
  for (const { artifact, tarball, spec, existing } of verifiedArtifacts) {
    let settled
    let expectedIntegrity = existing?.integrity ?? artifact.integrity
    if (!existing) {
      const published = runCommand(
        'npm',
        ['publish', tarball, '--tag', channel === 'staging' ? 'staging' : 'latest', '--access', 'public', '--ignore-scripts', '--provenance'],
        true,
      )
      if (published.status !== 0) {
        if (!isVersionExistsConflict(published, artifact.version)) {
          throw new Error(`Publishing ${spec} failed.`)
        }
        // Another publisher may win after the single absent preflight lookup.
        // The same version is safe to accept only after its exact registry
        // metadata and tar payload match this attested artifact.
        settled = await registryMetadata(spec, REGISTRY_SETTLE_ATTEMPTS, { runCommand, sleep })
        if (!settled) throw new Error(`Publishing ${spec} failed: conflicting version is unavailable.`)
        await verifyExistingPackage(spec, artifact, tarball, settled, fetchRegistryTarball)
        expectedIntegrity = settled.integrity
      }
    }
    settled ??= await registryMetadata(spec, REGISTRY_SETTLE_ATTEMPTS, { runCommand, sleep })
    if (settled?.integrity !== expectedIntegrity) {
      throw new Error(`${spec} did not settle with the expected integrity.`)
    }
    console.info(`${spec} verified at ${artifact.integrity}.`)
  }
}

if (process.argv[1]?.endsWith('publish-release-artifacts.mjs')) {
  await publishReleaseArtifacts(process.argv[2], process.argv[3], {
    channel: process.argv.includes('--staging') ? 'staging' : 'production',
    verifyOnly: process.argv.includes('--verify-only'),
  })
}
