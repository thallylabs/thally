/** Regression tests for per-package content-addressed caching in build-packages.mjs. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildAllPackages } from './build-packages.mjs'

const temporaryRoots: string[] = []

function createWorkspaceFixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'thally-pkg-cache-'))
  temporaryRoots.push(root)

  writeFileSync(path.join(root, 'package.json'), '{"name":"fixture"}\n')
  writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n')
  writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}\n')
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  writeFileSync(path.join(root, 'scripts/build-packages.mjs'), '// fixture\n')

  for (const pkg of ['core', 'migrate', 'create-thally-docs', 'mcp', 'agent', 'cli']) {
    mkdirSync(path.join(root, `packages/${pkg}/src`), { recursive: true })
    writeFileSync(path.join(root, `packages/${pkg}/package.json`), `{"name":"${pkg}"}\n`)
    writeFileSync(path.join(root, `packages/${pkg}/src/index.ts`), `export const name = "${pkg}"\n`)
  }
  return root
}

function fakeBuilder(root: string) {
  const calls: string[] = []
  const runBuild = async (workspace: string) => {
    calls.push(workspace)
    const distDir = path.join(root, workspace, 'dist')
    mkdirSync(distDir, { recursive: true })
    writeFileSync(path.join(distDir, 'index.js'), `// built ${workspace} #${calls.length}\n`)
  }
  return { calls, runBuild }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('buildAllPackages caching', () => {
  it('builds all packages on a cold tree and skips every package on an unchanged rerun', async () => {
    const root = createWorkspaceFixture()
    const { calls, runBuild } = fakeBuilder(root)

    const first = await buildAllPackages({ root, force: false, runBuild })
    expect(first.built).toHaveLength(6)
    expect(first.skipped).toHaveLength(0)

    const second = await buildAllPackages({ root, force: false, runBuild })
    expect(second.built).toHaveLength(0)
    expect(second.skipped).toHaveLength(6)
    expect(calls).toHaveLength(6)
  })

  it('rebuilds only a changed leaf package without touching upstream packages', async () => {
    const root = createWorkspaceFixture()
    const { runBuild } = fakeBuilder(root)

    await buildAllPackages({ root, force: false, runBuild })
    writeFileSync(path.join(root, 'packages/cli/src/index.ts'), 'export const name = "cli-v2"\n')

    const second = await buildAllPackages({ root, force: false, runBuild })
    expect(second.built).toEqual(['packages/cli'])
    expect(second.skipped).toHaveLength(5)
  })

  it('invalidates downstream dependents when an upstream package changes while skipping independent siblings', async () => {
    const root = createWorkspaceFixture()
    const { runBuild } = fakeBuilder(root)

    await buildAllPackages({ root, force: false, runBuild })
    writeFileSync(path.join(root, 'packages/migrate/src/index.ts'), 'export const name = "migrate-v2"\n')

    const second = await buildAllPackages({ root, force: false, runBuild })
    expect(second.built).toEqual([
      'packages/migrate',
      'packages/create-thally-docs',
      'packages/mcp',
      'packages/agent',
      'packages/cli',
    ])
    expect(second.skipped).toEqual(['packages/core'])
  })

  it('rebuilds when a dist output is deleted or tampered with', async () => {
    const root = createWorkspaceFixture()
    const { runBuild } = fakeBuilder(root)

    await buildAllPackages({ root, force: false, runBuild })
    rmSync(path.join(root, 'packages/core/dist'), { recursive: true, force: true })
    writeFileSync(path.join(root, 'packages/cli/dist/index.js'), '// tampered\n')

    const second = await buildAllPackages({ root, force: false, runBuild })
    expect(second.built.sort()).toEqual(['packages/cli', 'packages/core'])
    expect(second.skipped).toHaveLength(4)
  })

  it('bypasses the cache when force is enabled', async () => {
    const root = createWorkspaceFixture()
    const { runBuild } = fakeBuilder(root)

    await buildAllPackages({ root, force: false, runBuild })
    const forced = await buildAllPackages({ root, force: true, runBuild })
    expect(forced.built).toHaveLength(6)
    expect(forced.skipped).toHaveLength(0)
  })
})
