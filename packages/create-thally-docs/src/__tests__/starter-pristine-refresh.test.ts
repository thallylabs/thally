/**
 * Pristine refresh of owner files.
 *
 * `.github/**` and similar paths are userOwnedNeverOverwrite, so a starter fix
 * to CI never reaches existing sites and their framework updates can fail
 * indefinitely. A release may mark such paths pristineRefreshEligible: the
 * updater then refreshes a file only while it is byte-identical to the recorded
 * starter's copy (or absent on both sides), and reports edited files instead.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import { STABLE_SCAFFOLD_RELEASE, type ScaffoldOwnershipContract } from '../release.js'
import {
  applyStarterRuntimeSyncPlan,
  captureTargetPrecondition,
  isPristineRefreshPath,
  mergeStarterOwnershipContracts,
  parseStarterOwnershipContract,
  planStarterRuntimeSync,
} from '../starter-sync.js'

// Mutate the real fixture immediately after a target observation so the two
// planning windows are deterministic without a timer or production test hook.
let beforeLink: ((file: unknown) => void) | undefined
let afterObservation: ((path: unknown, event: 'read' | 'missing') => void) | undefined
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    linkSync(...args: Parameters<typeof fs.linkSync>) {
      beforeLink?.(args[1])
      fs.linkSync(...args)
    },
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const bytes = fs.readFileSync(...args)
      afterObservation?.(args[0], 'read')
      return bytes
    },
    lstatSync(...args: Parameters<typeof fs.lstatSync>) {
      const entry = fs.lstatSync(...args)
      if (!entry) afterObservation?.(args[0], 'missing')
      return entry
    },
  }
})

const directories: string[] = []

const BASE: ScaffoldOwnershipContract = {
  frameworkSyncEligible: ['src/components/**'],
  userOwnedNeverOverwrite: ['.github/**', 'src/content/**'],
  manualReview: [],
}

const REFRESHABLE: ScaffoldOwnershipContract = {
  ...BASE,
  pristineRefreshEligible: ['.github/workflows/ci.yml', '.github/scripts/verify.mjs', '.github/scripts/new-check.mjs'],
}

function directory(prefix: string): string {
  const result = mkdtempSync(join(tmpdir(), prefix))
  directories.push(result)
  return result
}

function write(root: string, path: string, content: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), 'utf8')
}

/** Old starter, new starter and a customer tree created from the old starter. */
function fixture() {
  const old = directory('thally-pristine-old-')
  const next = directory('thally-pristine-next-')
  const target = directory('thally-pristine-target-')
  for (const root of [old, target]) {
    write(root, '.github/workflows/ci.yml', 'ci: v1\n')
    write(root, '.github/scripts/verify.mjs', 'verify: v1\n')
  }
  write(next, '.github/workflows/ci.yml', 'ci: v2\n')
  write(next, '.github/scripts/verify.mjs', 'verify: v2\n')
  return { old, next, target }
}

afterEach(() => {
  beforeLink = undefined
  afterObservation = undefined
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('pristine owner-file refresh', () => {
  it('leaves owner files untouched when no rule opts in (existing behaviour)', () => {
    const { old, next, target } = fixture()
    const plan = planStarterRuntimeSync(old, next, target, BASE)
    expect(plan.pristineRefreshPaths).toBeUndefined()
    expect(plan.ownerReviewPaths).toBeUndefined()
    applyStarterRuntimeSyncPlan(next, target, plan, BASE, { confirmed: true })
    expect(read(target, '.github/workflows/ci.yml')).toBe('ci: v1\n')
  })

  it('refreshes owner files that are byte-identical to the recorded starter', () => {
    const { old, next, target } = fixture()
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).toEqual(['.github/scripts/verify.mjs', '.github/workflows/ci.yml'])
    expect(plan.copyPaths).toEqual([])
    // Plans cross the CLI boundary as ordinary JSON.
    applyStarterRuntimeSyncPlan(next, target, JSON.parse(JSON.stringify(plan)), REFRESHABLE, { confirmed: true, oldStarterDir: old })
    expect(read(target, '.github/workflows/ci.yml')).toBe('ci: v2\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v2\n')
  })

  it('reports edited owner files and never writes them', () => {
    const { old, next, target } = fixture()
    write(target, '.github/workflows/ci.yml', 'ci: v1\ncustom: step\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).toEqual(['.github/scripts/verify.mjs'])
    expect(plan.ownerReviewPaths).toEqual(['.github/workflows/ci.yml'])
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('Resolve starter owner')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
    expect(read(target, '.github/workflows/ci.yml')).toBe('ci: v1\ncustom: step\n')
  })

  it('adds a new upstream owner file only when it is absent on both sides', () => {
    const { old, next, target } = fixture()
    write(next, '.github/scripts/new-check.mjs', 'new: v2\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).toContain('.github/scripts/new-check.mjs')
    applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old })
    expect(read(target, '.github/scripts/new-check.mjs')).toBe('new: v2\n')
  })

  it('never deletes owner files and never recreates files the customer removed', () => {
    const { old, next, target } = fixture()
    rmSync(join(next, '.github/scripts/verify.mjs'))
    rmSync(join(target, '.github/workflows/ci.yml'))
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).toBeUndefined()
    expect(plan.ownerReviewPaths).toEqual(['.github/workflows/ci.yml'])
    expect(plan.deletePaths).toEqual([])
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('Resolve starter owner')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
    expect(existsSync(join(target, '.github/workflows/ci.yml'))).toBe(false)
  })

  it('ignores files outside the eligible rules, even in the same owner directory', () => {
    const { old, next, target } = fixture()
    for (const root of [old, target]) write(root, '.github/workflows/deploy.yml', 'deploy: v1\n')
    write(next, '.github/workflows/deploy.yml', 'deploy: v2\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).not.toContain('.github/workflows/deploy.yml')
    expect(plan.ownerReviewPaths).toBeUndefined()
  })

  it('refuses a plan that lists an ineligible owner path for refresh', () => {
    const { old, next, target } = fixture()
    write(old, 'src/content/index.mdx', 'mine\n')
    write(target, 'src/content/index.mdx', 'mine\n')
    write(next, 'src/content/index.mdx', 'theirs\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    const tampered = {
      ...plan,
      pristineRefreshPaths: [...(plan.pristineRefreshPaths ?? []), 'src/content/index.mdx'],
      targetPreconditions: { ...plan.targetPreconditions, 'src/content/index.mdx': { kind: 'file' as const, sha256: 'x' } },
    }
    expect(() => applyStarterRuntimeSyncPlan(next, target, tampered, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('refused owner path src/content/index.mdx')
    expect(read(target, 'src/content/index.mdx')).toBe('mine\n')
    expect(read(target, '.github/workflows/ci.yml')).toBe('ci: v1\n')
  })

  it('aborts without writing when a pristine file changes after planning', () => {
    const { old, next, target } = fixture()
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    write(target, '.github/workflows/ci.yml', 'ci: v1\nedited meanwhile\n')
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('changed after planning')
    expect(read(target, '.github/workflows/ci.yml')).toBe('ci: v1\nedited meanwhile\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })

  it('never treats the provenance manifest as refreshable', () => {
    const contract = {
      ...REFRESHABLE,
      pristineRefreshEligible: [STABLE_SCAFFOLD_RELEASE.source.manifestPath],
    }
    expect(() => mergeStarterOwnershipContracts(REFRESHABLE, contract)).toThrow('invalid pristineRefreshEligible')
    expect(isPristineRefreshPath(STABLE_SCAFFOLD_RELEASE.source.manifestPath, contract)).toBe(false)
  })

  it('takes refresh eligibility from the target release only', () => {
    expect(mergeStarterOwnershipContracts(REFRESHABLE, BASE).pristineRefreshEligible).toBeUndefined()
    expect(mergeStarterOwnershipContracts(BASE, REFRESHABLE).pristineRefreshEligible)
      .toEqual(['.github/workflows/ci.yml', '.github/scripts/verify.mjs', '.github/scripts/new-check.mjs'])
  })

  it('round-trips manifests with and without the optional field, and validates rules', () => {
    expect(parseStarterOwnershipContract(BASE)).toEqual(BASE)
    expect(parseStarterOwnershipContract(REFRESHABLE)).toEqual(REFRESHABLE)
    expect(() => parseStarterOwnershipContract({ ...BASE, pristineRefreshEligible: ['../ci.yml'] }))
      .toThrow('invalid pristineRefreshEligible')
  })
})

describe('protected file proof', () => {
  const path = '.github/workflows/ci.yml'

  it.each(['.github/**', '.github/scripts/*', '.github/../ci.yml', '.github/.git/config',
    '.github/node_modules/cli', 'src/components/runtime.ts', 'C:/ci.yml', '.github/ci.yml:stream'])(
    'refuses unsafe, broad or unprotected opt-in %s', candidate => {
      expect(() => parseStarterOwnershipContract({ ...BASE, pristineRefreshEligible: [candidate] }))
        .toThrow('invalid pristineRefreshEligible')
    },
  )

  it.each(['ci: v1\r\n', 'ci: v2\r\n'])('requires exact local bytes for both comparisons', source => {
    const { old, next, target } = fixture()
    write(target, path, source)
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.ownerReviewPaths).toEqual([path])
    expect(plan.pristineRefreshPaths).not.toContain(path)
    expect(read(target, path)).toBe(source)
  })

  it('treats an upstream-only line ending change as a real change', () => {
    const { old, next, target } = fixture()
    write(next, path, 'ci: v1\r\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.pristineRefreshPaths).toContain(path)
    applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old })
    expect(read(target, path)).toBe('ci: v1\r\n')
  })

  it.each(['read', 'missing'])('binds the precondition to the original %s observation', event => {
    const { old, next, target } = fixture()
    if (event === 'missing') {
      rmSync(join(old, path))
      rmSync(join(target, path))
    }
    const initial = captureTargetPrecondition(join(target, path))
    afterObservation = (file, observed) => {
      if (file === join(target, path) && observed === event) {
        afterObservation = undefined
        write(target, path, 'concurrent edit\n')
      }
    }
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(afterObservation).toBeUndefined()
    expect(plan.targetPreconditions[path]).toEqual(initial)
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('changed after planning')
    expect(read(target, path)).toBe('concurrent edit\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })

  it('refuses a forged refresh even with the exact customer hash and no reported reviews', () => {
    const { old, next, target } = fixture()
    write(target, path, 'customer\n')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    delete plan.ownerReviewPaths
    plan.pristineRefreshPaths!.push(path)
    plan.targetPreconditions[path] = captureTargetPrecondition(join(target, path))
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true }))
      .toThrow('trusted previous starter archive')
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: target }))
      .toThrow('trusted previous starter archive')
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, { confirmed: true, oldStarterDir: old }))
      .toThrow('changed after planning')
    expect(read(target, path)).toBe('customer\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })

  it('refuses an omitted owner refresh and manual precondition substitution', () => {
    const { old, next, target } = fixture()
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(() => applyStarterRuntimeSyncPlan(next, target, { ...plan, pristineRefreshPaths: [] }, REFRESHABLE,
      { confirmed: true, oldStarterDir: old })).toThrow('plan was altered')
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, {
      confirmed: true, oldStarterDir: old,
      manualMutations: { writeFiles: new Map(), deletePaths: [], targetPreconditions: { [path]: { kind: 'missing' } } },
    })).toThrow('plan was altered')
    expect(read(target, path)).toBe('ci: v1\n')
  })

  it('keeps a local file that collides with an upstream addition', () => {
    const { old, next, target } = fixture()
    rmSync(join(old, path))
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(plan.ownerReviewPaths).toEqual([path])
    expect(plan.pristineRefreshPaths).not.toContain(path)
  })

  it.each(['file', 'parent'])('rejects a dangling %s symlink as a missing file', kind => {
    const { old, next, target } = fixture()
    const link = join(target, kind === 'file' ? path : '.github/workflows')
    rmSync(link, { recursive: true })
    symlinkSync(join(target, 'missing'), link)
    expect(() => planStarterRuntimeSync(old, next, target, REFRESHABLE))
      .toThrow(/regular owner file|unsafe target parents/)
  })

  it('rolls back other mutations on an edit during apply', () => {
    const { old, next, target } = fixture()
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, {
      confirmed: true, oldStarterDir: old,
      onMutationApplied() { write(target, path, 'concurrent\n') },
    })).toThrow('changed after planning')
    expect(read(target, path)).toBe('concurrent\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })

  it('never overwrites an owner file created just before exclusive installation', () => {
    const { old, next, target } = fixture()
    rmSync(join(old, path))
    rmSync(join(target, path))
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    beforeLink = file => {
      if (file === join(target, path)) write(target, path, 'owner-created\n')
    }
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, {
      confirmed: true, oldStarterDir: old,
    })).toThrow(/EEXIST/)
    expect(read(target, path)).toBe('owner-created\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })

  it('preserves edits made to the just-installed file during rollback', () => {
    const { old, next, target } = fixture()
    write(next, 'starter-release.json', 'new release')
    write(target, 'starter-release.json', 'old release')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, {
      confirmed: true, oldStarterDir: old,
      provenance: {
        sourcePath: join(next, 'starter-release.json'),
        targetPath: join(target, 'starter-release.json'),
        expectedSha256: captureTargetPrecondition(join(target, 'starter-release.json')).sha256!,
      },
      onMutationApplied(file) {
        if (file === path) write(target, path, 'concurrent\n')
      },
    })).toThrow('changed after planning')
    expect(read(target, path)).toBe('concurrent\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
    expect(read(target, 'starter-release.json')).toBe('old release')
  })

  it('refuses to roll back through a substituted symlink parent', () => {
    const { old, next, target } = fixture()
    const outside = directory('thally-pristine-outside-')
    write(outside, 'ci.yml', 'ci: v2\n')
    const parent = join(target, '.github/workflows')
    const plan = planStarterRuntimeSync(old, next, target, REFRESHABLE)
    expect(() => applyStarterRuntimeSyncPlan(next, target, plan, REFRESHABLE, {
      confirmed: true, oldStarterDir: old,
      onMutationApplied(file) {
        if (file !== path) return
        renameSync(parent, join(target, 'moved'))
        symlinkSync(outside, parent)
      },
    })).toThrow('rollback was incomplete')
    expect(read(outside, 'ci.yml')).toBe('ci: v2\n')
    expect(read(target, '.github/scripts/verify.mjs')).toBe('verify: v1\n')
  })
})
