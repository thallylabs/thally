/** Black-box coverage for informational and invalid root CLI arguments. */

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

function runCli(...args: Array<string>): Promise<CliResult> {
  return new Promise<CliResult>((resolve, reject) => {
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
}

describe('thally version', () => {
  it.concurrent('opens a short welcome without the command reference when run without arguments', async () => {
    const result = await runCli()

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('THALLY')
    expect(result.stdout).toContain('thally init my-docs')
    expect(result.stdout).toContain('thally --help for all commands')
    expect(result.stdout).not.toContain('Usage: thally')
    expect(result.stdout).not.toContain('Keep knowledge current:')
    expect(result.stderr).toBe('')
  })

  it.concurrent.each(['--version', '-v', '-V', 'version'])('prints the package version for %s', async (argument) => {
    const result = await runCli(argument)

    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`${packageMetadata.version}\n`)
    expect(result.stderr).toBe('')
  })

  it.concurrent('preserves root help behavior', async () => {
    const result = await runCli('--help')

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: thally <command> [options]')
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain(`thally v${packageMetadata.version}`)
    expect(result.stdout).toContain('Product knowledge, kept in step with your code.')
    expect(result.stdout).not.toContain('\u001b[')
  })

  it.concurrent('preserves unknown-command behavior', async () => {
    const result = await runCli('unknown')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown command: unknown')
    expect(result.stdout).toContain('Usage: thally <command> [options]')
  })

  it.concurrent.each(['deploy', 'build', 'mcp'])('prints "%s --help" without running the command', async (command) => {
    const result = await runCli(command, '--help')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Usage: thally ${command}`)
    expect(result.stderr).not.toContain('Not a Thally project')
  })

  it.concurrent('rejects unknown command options before checking for a project', async () => {
    const result = await runCli('deploy', '--prdo')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown option "--prdo" for "thally deploy"')
  })
})
