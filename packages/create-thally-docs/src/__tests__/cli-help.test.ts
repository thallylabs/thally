/** Black-box coverage for help and invalid-option behavior in the published CLI. */

import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const cliPath = fileURLToPath(new URL('../../dist/index.js', import.meta.url))
const packageMetadata = createRequire(import.meta.url)('../../package.json') as {
  version: string
}

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

const cliResultCache = new Map<string, Promise<CliResult>>()

function runCli(...args: Array<string>): Promise<CliResult> {
  const key = JSON.stringify(args)
  const cached = cliResultCache.get(key)
  if (cached) return cached

  const pending = new Promise<CliResult>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cliPath, ...args],
      { encoding: 'utf8', timeout: 15_000 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout, stderr })
          return
        }
        const exitCode = (error as NodeJS.ErrnoException & { code?: number | string }).code
        if (typeof exitCode === 'number') {
          resolve({ status: exitCode, stdout, stderr })
          return
        }
        reject(error)
      },
    )
    child.stdin?.end()
  })

  cliResultCache.set(key, pending)
  return pending
}

describe('migrate --source-ref', () => {
  it.concurrent('lists the flag in migrate help', async () => {
    expect((await runCli('migrate', '--help')).stdout).toContain('--source-ref <owner/repo>=<path>')
  })

  it.concurrent.each(['A/b=../x', 'A/b=/abs', 'A/b=a/../b', 'noequals'])('rejects %s before any network access', async (value) => {
    const result = await runCli('migrate', 'https://github.com/example/docs', '--source-ref', value, '--yes')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--source-ref')
  })
})

describe('migrate --source-ref without a value', () => {
  it.concurrent.each([[['--source-ref']], [['--source-ref', '--yes']]])('fails clearly for %j', async (extra) => {
    const result = await runCli('migrate', 'https://github.com/example/docs', ...extra)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--source-ref needs a value')
  })
})

describe('migrate --max-pages', () => {
  it.concurrent.each(['1001', '10000'])('accepts %s without starting a crawl', async (value) => {
    // A later invalid source-ref stops execution before migrateDocs. Reaching
    // that guard proves the actual CLI parser accepted the explicit page limit.
    const result = await runCli('migrate', 'https://github.com/example/docs', '--max-pages', value, '--source-ref', 'noequals', '--yes')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--source-ref')
    expect(result.stderr).not.toContain('--max-pages must')
  })

  it.concurrent.each(['0', '10001', '1.5', 'invalid'])('rejects %s before migration', async (value) => {
    const result = await runCli('migrate', 'https://github.com/example/docs', '--max-pages', value, '--yes')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--max-pages must be an integer between 1 and 10000')
  })

  it.concurrent('documents the existing compiler limit and unchanged default', async () => {
    expect((await runCli('migrate', '--help')).stdout).toContain('1-10000 pages (default: 1000)')
  })
})

describe('create-thally-docs help', () => {
  it.concurrent.each(['--version', '-v', '-V', 'version'])('prints the package version for %s', async (argument) => {
    const result = await runCli(argument)

    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`${packageMetadata.version}\n`)
    expect(result.stderr).toBe('')
  })

  it.concurrent.each(['--help', '-h'])('prints root help without prompting for %s', async (flag) => {
    const result = await runCli(flag)

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage:')
    expect(result.stdout).toContain('create-thally-docs <command>')
    expect(result.stdout).not.toContain('Project directory:')
    expect(result.stderr).toBe('')
  })

  it.concurrent.each([
    ['migrate', '<github-or-docs-url-or-directory>', '--max-pages <count>'],
    ['check', '[project-dir]', '--external'],
    ['translate', '--locale <code>', '--pages <ids>'],
  ])('prints scoped %s help without prompting', async (command, usage, option) => {
    const result = await runCli(command, '--help')

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`create-thally-docs ${command}`)
    expect(result.stdout).toContain(usage)
    expect(result.stdout).toContain(option)
    expect(result.stdout).not.toContain('Project directory:')
    expect(result.stderr).toBe('')
  })

  it.concurrent('rejects unknown scaffold options with a useful error', async () => {
    const result = await runCli('--unknown')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown option "--unknown"')
    expect(result.stderr).toContain('create-thally-docs --help')
    expect(result.stdout).not.toContain('Project directory:')
  })
  it.concurrent('documents an explicit website OpenAPI source in migration help', async () => {
    const result = await runCli('migrate', '--help')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--openapi <https-url>')
    expect(result.stdout).toContain('Import an explicit OpenAPI spec for a docs website')
  })
  it.concurrent('requires no additional source-trust option for migration', async () => {
    const result = await runCli('migrate', '--help')
    expect(result.stdout).not.toContain('--trust-source')
    expect(result.stdout).toContain('--skip-validation')
  })

  it.concurrent('rejects options outside a subcommand scope', async () => {
    const result = await runCli('check', '--install')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown option "--install"')
    expect(result.stderr).toContain('create-thally-docs check --help')
  })
})
