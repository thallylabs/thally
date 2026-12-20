/** CLI confirmation-boundary coverage for immutable starter updates. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ScaffoldRelease } from 'create-thally-docs/release'
import type { StarterUpdateResult } from 'create-thally-docs/starter-update'

import { formatStarterUpdateResult, runStarterCommand } from '../commands/starter.js'
import { parseArgs } from '../router.js'

const updateStarterProject = vi.hoisted(() => vi.fn())

vi.mock('create-thally-docs/starter-update', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('create-thally-docs/starter-update')
  >()
  return { ...original, updateStarterProject }
})

const release = {
  starterVersion: 2,
} as ScaffoldRelease

const result: StarterUpdateResult = {
  previousRelease: { starterVersion: 1 } as ScaffoldRelease,
  targetRelease: release,
  plan: {
    copyPaths: ['framework/runtime.ts'],
    deletePaths: [],
    conflictPaths: [],
    manualReviewPaths: [],
    preservedPaths: [],
    unchangedPaths: [],
    targetPreconditions: {
      'framework/runtime.ts': { kind: 'file', sha256: '0'.repeat(64) },
    },
  },
  isUpToDate: false,
  applied: false,
}

afterEach(() => {
  vi.restoreAllMocks()
  updateStarterProject.mockReset()
})

describe('thally starter update', () => {
  it('reports merged source paths without exposing source payloads', () => {
    const sentinel = 'private-source-content-sentinel'
    const output = formatStarterUpdateResult({
      ...result,
      plan: { ...result.plan, mergedContents: { 'framework/runtime.ts': sentinel } },
    })
    expect(output).toContain('Merged source:')
    expect(output).toContain('framework/runtime.ts')
    expect(output).not.toContain(sentinel)
  })
  it('ships an unpublished-version-safe exact toolchain dependency chain', () => {
    const readPackage = (name: string) => JSON.parse(
      readFileSync(join(process.cwd(), 'packages', name, 'package.json'), 'utf8'),
    ) as { version: string; dependencies?: Record<string, string> }
    const createPackage = readPackage('create-thally-docs')
    const mcpPackage = readPackage('mcp')
    const cliPackage = readPackage('cli')

    // Assert the lockstep chain relationally rather than by literal version:
    // the promote-release workflow patch-bumps all three packages and must
    // never need a test edit to stay green. Exact-pin format still matters —
    // a semver range here would let a stale published dependency satisfy it.
    const exactVersion = /^\d+\.\d+\.\d+$/
    expect(createPackage.version).toMatch(exactVersion)
    expect(mcpPackage.version).toMatch(exactVersion)
    expect(cliPackage.version).toMatch(exactVersion)
    expect(mcpPackage.dependencies?.['create-thally-docs']).toBe(
      createPackage.version,
    )
    expect(cliPackage.dependencies).toMatchObject({
      '@thallylabs/mcp': mcpPackage.version,
      'create-thally-docs': createPackage.version,
    })
  })

  it('is a dry run unless --apply explicitly confirms mutation', async () => {
    updateStarterProject.mockResolvedValue(result)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await expect(
      runStarterCommand(parseArgs(['starter', 'update'])),
    ).resolves.toBe(0)
    expect(updateStarterProject).toHaveBeenLastCalledWith({
      targetDir: process.cwd(),
      apply: false,
      confirmed: false,
    })

    updateStarterProject.mockResolvedValue({ ...result, applied: true })
    await expect(
      runStarterCommand(parseArgs(['starter', 'update', '--apply'])),
    ).resolves.toBe(0)
    expect(updateStarterProject).toHaveBeenLastCalledWith({
      targetDir: process.cwd(),
      apply: true,
      confirmed: true,
    })
  })

  it('returns a non-zero dry-run result when customer conflicts need review', async () => {
    updateStarterProject.mockResolvedValue({
      ...result,
      plan: {
        ...result.plan,
        conflictPaths: ['framework/runtime.ts'],
      },
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await expect(
      runStarterCommand(parseArgs(['starter', 'update'])),
    ).resolves.toBe(1)
  })
})

describe('complete update capability', () => {
  it('advertises complete update support without invoking the updater', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await runStarterCommand(parseArgs(['starter', 'update', '--help']))
    expect(output.mock.calls.map(([value]) => value).join('')).toContain('--require-complete')
    expect(updateStarterProject).not.toHaveBeenCalled()
  })

  it('accepts the complete-update capability flag with explicit apply', async () => {
    updateStarterProject.mockResolvedValue({ ...result, applied: true })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(await runStarterCommand(parseArgs(['starter', 'update', '--apply', '--require-complete']))).toBe(0)
    expect(updateStarterProject).toHaveBeenCalledWith({ targetDir: process.cwd(), apply: true, confirmed: true })
  })

  it('blocks a complete update and offers a pinned diff even at the recorded release', async () => {
    const sha = 'a'.repeat(40)
    const current = { ...release, source: { ...release.source, repository: 'thallylabs/starter', commitSha: sha } }
    updateStarterProject.mockResolvedValue({
      ...result, previousRelease: current, targetRelease: current,
      plan: { ...result.plan, copyPaths: [], ownerReviewPaths: ['.github/workflows/ci.yml'] },
    })
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(await runStarterCommand(parseArgs(['starter', 'update', '--apply', '--require-complete']))).toBe(1)
    const message = output.mock.calls.map(([value]) => value).join('')
    expect(message).toContain('No files changed')
    expect(message).toContain(`git fetch --no-tags https://github.com/thallylabs/starter.git ${sha}`)
    expect(message).toContain("git diff -R FETCH_HEAD -- '.github/workflows/ci.yml'")
    expect(message).not.toMatch(/already current|provenance advanced/)
  })

  it('distinguishes planned from applied refreshes and explains workflow push recovery', () => {
    const plan = { ...result.plan, pristineRefreshPaths: ['.github/workflows/ci.yml'] }
    expect(formatStarterUpdateResult({ ...result, plan })).toContain('Planned owner file refreshes')
    const applied = formatStarterUpdateResult({ ...result, plan, applied: true })
    expect(applied).toContain('Refreshed owner files')
    expect(applied).toContain('permission to write GitHub workflows')
    expect(applied).toContain('thally starter update --apply --require-complete')
  })

  it('rejects unknown flags even when invoked directly before any mutation', async () => {
    await expect(runStarterCommand(parseArgs(['starter', 'update', '--apply', '--unknown']))).rejects.toThrow('Unknown starter update option')
    expect(updateStarterProject).not.toHaveBeenCalled()
  })
})
