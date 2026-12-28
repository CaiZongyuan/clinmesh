import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyBuiltDiseasePackExam } from './verify-disease-pack-exam-artifact.ts'
import { verifyBuiltRuntimeExternals } from './verify-runtime-externals-artifact.ts'
import { verifyBuiltVoice } from './verify-voice-artifact.ts'

export interface ReleaseArtifactViolation {
  readonly target: 'server'
  readonly file: string
  readonly category: 'invalid-disease-pack-exam' | 'invalid-voice-adapters' | 'invalid-runtime-externals'
  readonly detail: string
}

export interface ReleaseArtifactVerificationResult {
  readonly violations: ReleaseArtifactViolation[]
}

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

export async function verifyReleaseArtifacts(
  rootDir = DEFAULT_REPO_ROOT,
): Promise<ReleaseArtifactVerificationResult> {
  const violations: ReleaseArtifactViolation[] = []

  try {
    verifyBuiltDiseasePackExam(rootDir)
  } catch (error) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/disease-pack-exam.js',
      category: 'invalid-disease-pack-exam',
      detail: error instanceof Error ? error.message : String(error),
    })
  }

  try {
    await verifyBuiltVoice(rootDir)
  } catch (error) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/index.js',
      category: 'invalid-voice-adapters',
      detail: error instanceof Error ? error.message : String(error),
    })
  }

  try {
    await verifyBuiltRuntimeExternals(rootDir)
  } catch (error) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/runtime.js',
      category: 'invalid-runtime-externals',
      detail: error instanceof Error ? error.message : String(error),
    })
  }

  return { violations }
}

async function main(): Promise<void> {
  const result = await verifyReleaseArtifacts(DEFAULT_REPO_ROOT)
  if (result.violations.length > 0) {
    console.error(`Release build artifact verification failed (${result.violations.length} violation(s)):`)
    for (const violation of result.violations) {
      console.error(`  - [${violation.category}] ${violation.file}: ${violation.detail}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    'Release build artifacts verified cleanly (isolated artifact exam: 8 scenarios, zero model calls; isolated live voice: FunASR + CosyVoice, cloud/browser closed; isolated runtime externals: HTTP/2 proxy + PDF + OpenJPEG WASM + DRG CLI).',
  )
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
