/**
 * Build workspace packages in dependency order with per-package content-addressed
 * caching so unchanged packages skip redundant tsup/tsc rebuilds.
 *
 * The graph (from each package's tsup config and dependencies):
 * - core, migrate, and agent-scan have no @thallylabs/* build-time dependencies
 *   and build concurrently.
 * - create-thally-docs imports @thallylabs/migrate and its declaration build
 *   needs migrate's generated types, so it builds next.
 * - mcp consumes the canonical create-thally-docs scaffold and release
 *   declarations, so it builds after create-thally-docs.
 * - agent marks @thallylabs/mcp external at runtime, but its `dts: true`
 *   type build reads mcp's generated declarations — it builds after mcp.
 * - cli sets `noExternal: ['@thallylabs/agent']`, bundling agent's dist into
 *   the CLI at build time — it must build last.
 *
 * Cache invariants:
 * - Each package fingerprint hashes shared root build config, the lockfile,
 *   this script, Node/platform identity, all source/config files in the
 *   package, and the fingerprints of its upstream workspace dependencies.
 * - A cached package is skipped only when its stored fingerprint matches AND
 *   every recorded file under `dist/` still exists with the exact recorded
 *   SHA-256 digest.
 * - Pass `--force` or set `THALLY_PACKAGES_BUILD_FORCE=1` to bypass the cache.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CACHE_SCHEMA_VERSION = 1
const CACHE_SUBDIR = path.join('node_modules', '.cache', 'thally-packages-build')
const EXCLUDED_INPUT_NAMES = new Set(['dist', 'node_modules', '.turbo', '.DS_Store'])

export const WORKSPACE_BUILD_STAGES = [
  [
    { workspace: 'packages/core', deps: [] },
    { workspace: 'packages/migrate', deps: [] },
    { workspace: 'packages/agent-scan', deps: [] },
  ],
  [{ workspace: 'packages/create-thally-docs', deps: ['packages/migrate'] }],
  [{ workspace: 'packages/mcp', deps: ['packages/create-thally-docs'] }],
  [{ workspace: 'packages/agent', deps: ['packages/mcp'] }],
  [{ workspace: 'packages/cli', deps: ['packages/agent'] }],
]

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function collectFiles(root, relativeDir, excludedNames) {
  const absoluteDir = path.resolve(root, relativeDir)
  if (!existsSync(absoluteDir)) return []
  if (lstatSync(absoluteDir).isSymbolicLink()) return []

  const results = []
  const entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (excludedNames.has(entry.name) || entry.name.endsWith('.tsbuildinfo')) {
      continue
    }
    const rel = `${relativeDir}/${entry.name}`
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      results.push(...collectFiles(root, rel, excludedNames))
    } else if (entry.isFile()) {
      results.push(rel)
    }
  }
  return results
}

function hashFileList(root, relativePaths) {
  const hashes = {}
  for (const rel of relativePaths) {
    hashes[rel] = sha256(readFileSync(path.resolve(root, rel)))
  }
  return hashes
}

function computeSharedRootDigest(root, runtime) {
  const rootConfigs = readdirSync(root)
    .filter(
      (name) =>
        name === 'package.json' ||
        name.endsWith('-lock.json') ||
        /^tsconfig(?:\.[^/]+)?\.json$/.test(name),
    )
    .sort()
  const sharedPaths = [...rootConfigs, 'scripts/build-packages.mjs'].filter((rel) =>
    existsSync(path.resolve(root, rel)),
  )

  return sha256(
    JSON.stringify([
      CACHE_SCHEMA_VERSION,
      runtime,
      sharedPaths.map((rel) => [rel, sha256(readFileSync(path.resolve(root, rel)))]),
    ]),
  )
}

/**
 * Compute a deterministic SHA-256 fingerprint for a workspace package from its
 * own inputs, shared root configuration, and upstream dependency fingerprints.
 */
export function computePackageFingerprint(root, workspace, sharedRootDigest, depDigests) {
  const inputFiles = collectFiles(root, workspace, EXCLUDED_INPUT_NAMES)
  const fileEntries = inputFiles.map((rel) => [rel, sha256(readFileSync(path.resolve(root, rel)))])
  return sha256(JSON.stringify([sharedRootDigest, workspace, depDigests, fileEntries]))
}

function cacheFilePath(root, workspace) {
  const safeName = workspace.replaceAll('/', '__')
  return path.join(root, CACHE_SUBDIR, `${safeName}.json`)
}

function isCacheValid(root, workspace, expectedFingerprint) {
  const stampPath = cacheFilePath(root, workspace)
  if (!existsSync(stampPath)) return false

  let record
  try {
    record = JSON.parse(readFileSync(stampPath, 'utf8'))
  } catch {
    return false
  }

  if (
    !record ||
    record.schemaVersion !== CACHE_SCHEMA_VERSION ||
    record.fingerprint !== expectedFingerprint ||
    !record.outputs ||
    typeof record.outputs !== 'object'
  ) {
    return false
  }

  const distDir = `${workspace}/dist`
  const actualDistFiles = collectFiles(root, distDir, new Set(['.DS_Store']))
  const expectedDistFiles = Object.keys(record.outputs).sort()
  if (actualDistFiles.length === 0 || actualDistFiles.length !== expectedDistFiles.length) {
    return false
  }

  for (let i = 0; i < expectedDistFiles.length; i += 1) {
    const rel = expectedDistFiles[i]
    if (actualDistFiles[i] !== rel) return false
    const abs = path.resolve(root, rel)
    if (!existsSync(abs)) return false
    if (sha256(readFileSync(abs)) !== record.outputs[rel]) return false
  }

  return true
}

function writeCacheRecord(root, workspace, fingerprint) {
  const distDir = `${workspace}/dist`
  const distFiles = collectFiles(root, distDir, new Set(['.DS_Store']))
  if (distFiles.length === 0) return

  const outputs = hashFileList(root, distFiles)
  const stampPath = cacheFilePath(root, workspace)
  mkdirSync(path.dirname(stampPath), { recursive: true })
  const tmpPath = `${stampPath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(
      tmpPath,
      `${JSON.stringify({ schemaVersion: CACHE_SCHEMA_VERSION, fingerprint, outputs })}\n`,
      'utf8',
    )
    renameSync(tmpPath, stampPath)
  } finally {
    rmSync(tmpPath, { force: true })
  }
}

function resolveNpmInvocation(workspace) {
  const npmArgs = ['run', 'build', '-w', workspace]
  const npmExecPath = process.env.npm_execpath
  if (npmExecPath && /\.[cm]?js$/i.test(npmExecPath) && existsSync(npmExecPath)) {
    return { command: process.execPath, args: [npmExecPath, ...npmArgs] }
  }
  if (process.platform === 'win32') {
    const bundledNpmCli = path.join(
      path.dirname(process.execPath),
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    )
    if (existsSync(bundledNpmCli)) {
      return { command: process.execPath, args: [bundledNpmCli, ...npmArgs] }
    }
    return { command: 'npm.cmd', args: npmArgs }
  }
  return { command: 'npm', args: npmArgs }
}

function defaultRunWorkspaceBuild(workspace, root) {
  return new Promise((resolve, reject) => {
    const { command, args } = resolveNpmInvocation(workspace)
    const child = spawn(command, args, {
      cwd: root,
      stdio: 'inherit',
      shell: false,
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else
        reject(
          new Error(`${workspace} build failed (${signal ?? `exit ${code}`})`),
        )
    })
  })
}

/**
 * Build every workspace package whose inputs or outputs are stale, preserving
 * dependency ordering and skipping verified up-to-date packages.
 */
export async function buildAllPackages({
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  force = process.argv.includes('--force') || process.env.THALLY_PACKAGES_BUILD_FORCE === '1',
  runtime = `${process.version}:${process.platform}:${process.arch}`,
  runBuild = defaultRunWorkspaceBuild,
  stages = WORKSPACE_BUILD_STAGES,
} = {}) {
  const sharedRootDigest = computeSharedRootDigest(root, runtime)
  const fingerprints = new Map()
  const built = []
  const skipped = []

  for (const stage of stages) {
    await Promise.all(
      stage.map(async ({ workspace, deps }) => {
        const depDigests = deps.map((dep) => [dep, fingerprints.get(dep) ?? ''])
        const fingerprint = computePackageFingerprint(root, workspace, sharedRootDigest, depDigests)
        fingerprints.set(workspace, fingerprint)

        if (!force && isCacheValid(root, workspace, fingerprint)) {
          skipped.push(workspace)
          return
        }

        await runBuild(workspace, root)
        writeCacheRecord(root, workspace, fingerprint)
        built.push(workspace)
      }),
    )
  }

  return { built, skipped }
}

const entryPoint = process.argv[1]
if (entryPoint && import.meta.url === pathToFileURL(path.resolve(entryPoint)).href) {
  const { built, skipped } = await buildAllPackages()
  if (built.length === 0 && skipped.length > 0) {
    console.log(`[packages:build] all ${skipped.length} workspace packages up to date (cached).`)
  }
}
