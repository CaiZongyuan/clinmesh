import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { BoundaryVerificationResult } from '../../../../scripts/verify/verify-package-boundaries.ts'

const boundaryReportSchema = z.object({
  errors: z.array(z.string()),
  checkedFiles: z.number().int().nonnegative(),
})

export function verifyRepositoryPackageBoundaries(rootDir: string): BoundaryVerificationResult {
  const verifierUrl = pathToFileURL(resolve(rootDir, 'scripts/verify/verify-package-boundaries.ts')).href
  // The TypeScript AST walker runs much faster outside Vitest's module runner.
  const output = execFileSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '--eval',
    'const { verifyPackageBoundaries } = await import(process.argv[1]); process.stdout.write(JSON.stringify(verifyPackageBoundaries(process.argv[2])))',
    verifierUrl, rootDir,
  ], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return boundaryReportSchema.parse(JSON.parse(output))
}
