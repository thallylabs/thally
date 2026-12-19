/**
 * CLI surface for ownership-aware starter updates.
 *
 * The package-level updater owns release resolution and filesystem safety. The
 * CLI deliberately adds no mutation policy: dry-run is the default and the
 * explicit `--apply` flag is the confirmation boundary.
 */

import {
  updateStarterProject,
  type StarterUpdateResult,
} from 'create-thally-docs/starter-update'

import type { ParsedArgs } from '../router.js'

function formatPaths(label: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return []
  return [`  ${label}:`, ...paths.map((path) => `    - ${path}`)]
}

/** Render the complete review surface before an update can be applied. */
export function formatStarterUpdateResult(result: StarterUpdateResult): string {
  const review = result.plan.ownerReviewPaths ?? []
  const refresh = result.plan.pristineRefreshPaths ?? []
  if (result.isUpToDate && !review.length) {
    return `\n  Starter release ${result.targetRelease.starterVersion} is already current.\n\n`
  }
  const lines = [
    '',
    `  Starter ${result.previousRelease.starterVersion} → ${result.targetRelease.starterVersion}`,
    `  ${result.plan.copyPaths.length} copy/update · ${result.plan.deletePaths.length} delete · ${result.plan.conflictPaths.length} conflict · ${result.plan.manualReviewPaths.length} manual review`,
    '',
    ...(result.recoveredProvenance ? ['  Verified published framework baseline; canonical provenance will advance.', ''] : []),
    ...formatPaths('Copy/update', result.plan.copyPaths),
    ...formatPaths('Merged source', Object.keys(result.plan.mergedContents ?? {}).sort()),
    ...formatPaths('Merged configuration', result.resolvedManualPaths ?? []),
    ...(result.manualConflicts ?? []).flatMap((conflict) => conflict.fields.map((field) => `    - ${conflict.path}${field}`)),
    ...formatPaths('Delete', result.plan.deletePaths),
    ...formatPaths('Conflicts', result.plan.conflictPaths),
    ...formatPaths('Manual review', result.plan.manualReviewPaths),
    ...formatPaths(result.applied ? 'Refreshed owner files' : 'Planned owner file refreshes', refresh),
    ...formatPaths('Owner files requiring review (different or missing)', review),
    '',
  ]
  if (review.length) {
    const { repository, commitSha } = result.targetRelease.source
    lines.push(
      '  No files changed. The recorded release cannot prove these files are safe to replace.',
      '  Compare your tracked files with the pinned starter from the project root:',
      `    git fetch --no-tags https://github.com/${repository}.git ${commitSha}`,
      `    git diff -R FETCH_HEAD -- ${review.map(path => "'" + path.replaceAll("'", "'\\''") + "'").join(' ')}`,
      '  Check untracked files separately. Review the upstream copies here:',
      ...review.map(path => `    https://github.com/${repository}/blob/${commitSha}/${path.split('/').map(encodeURIComponent).join('/')}`),
      '  Keep a copy of your customizations. Reconcile the listed files on a branch,',
      '  rerun the update, then review and test the combined diff before merging.', '',
    )
  } else if (result.applied) {
    lines.push('  Starter update applied and provenance advanced.', '')
  } else if (result.plan.conflictPaths.length > 0) {
    lines.push('  Dry run only. Resolve conflicts before applying.', '')
  } else {
    lines.push('  Dry run only. Review the plan, then run "thally starter update --apply".', '')
  }
  if (refresh.some(path => path.startsWith('.github/workflows/'))) {
    lines.push(
      '  Publishing this update requires permission to write GitHub workflows.',
      '  If the weekly push fails, run "thally starter update --apply --require-complete"',
      '  on a local branch with the latest CLI. Review the full diff, push with an',
      '  authorized account and confirm the pull request passes CI before merging.', '',
    )
  }
  return lines.join('\n')
}

/** Run `thally starter update`; all other starter subcommands fail closed. */
export async function runStarterCommand(args: ParsedArgs): Promise<number> {
  const allowedFlags = new Set(['--apply', '--require-complete', '--help', '-h'])
  if ([...args.flags].some((flag) => !allowedFlags.has(flag))) {
    throw new Error('Unknown starter update option.')
  }
  const subcommand = args.positionals[0]
  if (subcommand !== 'update' || args.hasFlag('--help', '-h')) {
    process.stdout.write('\n  Usage: thally starter update [--apply] [--require-complete]\n\n')
    return subcommand && subcommand !== 'update' ? 1 : 0
  }
  const apply = args.hasFlag('--apply')
  const result = await updateStarterProject({
    targetDir: process.cwd(),
    apply,
    confirmed: apply,
  })
  process.stdout.write(formatStarterUpdateResult(result))
  return result.plan.conflictPaths.length || result.plan.ownerReviewPaths?.length ? 1 : 0
}
