/**
 * Install the exact packed release set outside the monorepo before attestation.
 *
 * A workspace install can hide missing npm dependencies behind local links. This
 * clean project instead resolves the selected tarballs and every non-selected
 * dependency through normal registry rules, with lifecycle scripts disabled.
 */

import { spawnSync } from 'node:child_process'
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { isMainModule } from './main-module.mjs'

function entryTargets(value) {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(value).flatMap(entryTargets)
}

/** npm resolves local install arguments from the temporary project, not this checkout. */
export function releaseTarballSpecs(manifestPath, artifacts) {
  return artifacts.map((artifact) =>
    pathToFileURL(resolve(dirname(manifestPath), artifact.filename)).href,
  )
}

/**
 * Prove the tarballs install without workspace links and expose real entrypoints.
 * Staging supplies the already validated manifest and a probe to run before cleanup.
 */
export async function verifyReleaseInstall(manifestPath, { manifest, smoke, registry = false } = {}) {
  manifest ??= JSON.parse(await readFile(manifestPath, 'utf8'))
  if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error('A non-empty release artifact manifest is required.')
  }
  for (const artifact of manifest.packages) {
    if (
      !/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(artifact.name ?? '') ||
      !/^[a-zA-Z0-9@._+-]+\.tgz$/.test(artifact.filename ?? '')
    ) {
      throw new Error('The release artifact contains an invalid npm package path.')
    }
  }
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'thally-package-install-'))
  try {
    await writeFile(join(directory, 'package.json'), '{"name":"thally-release-install","version":"1.0.0","private":true}\n')
    const tarballs = registry
      ? manifest.packages.map(pkg => pkg.name + '@' + pkg.version)
      : releaseTarballSpecs(manifestPath, manifest.packages)
    // Staging must never pass Actions file commands or credentials into a package.
    const env = smoke ? { PATH: process.env.PATH, HOME: directory, CI: 'true' } : process.env
    const installed = spawnSync('npm', [
      'install', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs,
    ], { cwd: directory, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (installed.status !== 0) {
      throw new Error(`The release tarballs did not clean-install: ${installed.stderr.trim()}`)
    }
    const lock = smoke && JSON.parse(await readFile(join(directory, 'package-lock.json'), 'utf8'))
    for (const artifact of manifest.packages) {
      if (lock) {
        const entry = lock.packages[`node_modules/${artifact.name}`]
        if (!entry?.resolved?.startsWith(registry ? 'https://registry.npmjs.org/' : 'file:') || entry.integrity !== artifact.integrity) {
          throw new Error(`${artifact.name} did not install from its staged tarball.`)
        }
      }
      const packageRoot = join(directory, 'node_modules', artifact.name)
      const packageManifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
      if (packageManifest.name !== artifact.name || packageManifest.version !== artifact.version) {
        throw new Error(`${artifact.name} resolved to a different package in the clean install.`)
      }
      for (const target of [...entryTargets(packageManifest.exports), ...Object.values(packageManifest.bin ?? {})]) {
        if (typeof target !== 'string' || !/^(?:\.\/)?(?:dist\/|package\.json$)/.test(target) || target.includes('..')) {
          throw new Error(`${artifact.name} contains an invalid public entrypoint.`)
        }
        await access(join(packageRoot, target))
      }
    }
    console.info(`Clean-installed ${manifest.packages.length} release package(s).`)
    if (smoke) return await smoke(directory, env)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (isMainModule(import.meta.url)) {
  await verifyReleaseInstall(process.argv[2])
}
