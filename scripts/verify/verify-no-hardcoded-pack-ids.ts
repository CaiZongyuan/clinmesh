import { existsSync, globSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { z } from 'zod'
import { orderSetTemplateIds } from '../../packages/contracts/src/order-set-templates.ts'
import {
  isPackIdScanTarget as coreIsPackIdScanTarget,
  scanSourceTextForHardcodedPackIds as coreScanSourceTextForHardcodedPackIds,
  type HardcodedPackIdViolation,
} from '../../packages/core/src/disease-pack-exam.ts'

export { type HardcodedPackIdViolation }

const REPOSITORY_ROOT = resolve(import.meta.dirname, '../..')

const SERVER_EXTRA_PACK_SCAN_EXCLUSIONS: readonly RegExp[] = [
  /^apps\/server\/src\/application\/scenario-data\/pci-data\.ts$/,
  /^apps\/server\/src\/application\/scenario-data\/pci-selection-evidence\.ts$/,
  /^apps\/server\/src\/modules\/case-simulation\/domain\/pci-data\.ts$/,
  /^apps\/server\/src\/modules\/case-simulation\/domain\/pci-selection-evidence\.ts$/,
]

const packManifestIdSchema = z.object({
  id: z.string().min(1),
}).loose()

const packKnowledgeTopicsSchema = z.object({
  guidelineTopics: z.array(z.object({ id: z.string().min(1) }).loose()).optional(),
}).loose()

const packClinicalOrderSetsSchema = z.object({
  orderSets: z.array(z.object({ id: z.string().min(1) }).loose()).optional(),
}).loose()

function isExemptLine(normalized: string, trimmed: string): boolean {
  if (
    normalized === 'packages/core/src/concept-vocabulary.ts'
    && /^publicVocabularyNode\('[^']+',\s*'家族性高胆固醇血症',/.test(trimmed)
  ) {
    return true
  }
  if (
    normalized === 'packages/contracts/src/order-set-templates.ts'
    && orderSetTemplateIds.some(id => trimmed === `'${id}',`)
  ) {
    return true
  }
  return false
}

export function isPackIdScanTarget(relativePath: string): boolean {
  return coreIsPackIdScanTarget(relativePath, SERVER_EXTRA_PACK_SCAN_EXCLUSIONS)
}

/**
 * Dynamically collect all pack IDs, pack-owned guideline topic IDs, and pack-owned order-set IDs
 * declared under `apps/server/disease-packs/*` plus `'synthetic-test-syndrome'`.
 * Adding any new pack JSON directory automatically puts its IDs under this guard.
 */
export function loadForbiddenPackAndTopicIds(root: string = REPOSITORY_ROOT): readonly string[] {
  const ids = new Set<string>(['synthetic-test-syndrome'])
  const packsDir = resolve(root, 'apps/server/disease-packs')
  if (existsSync(packsDir)) {
    for (const manifestPath of globSync('*/manifest.json', { cwd: packsDir }).sort()) {
      const parsed = packManifestIdSchema.parse(JSON.parse(readFileSync(resolve(packsDir, manifestPath), 'utf8')))
      ids.add(parsed.id)
    }
    for (const knowledgePath of globSync('*/data/knowledge.json', { cwd: packsDir }).sort()) {
      const parsed = packKnowledgeTopicsSchema.parse(JSON.parse(readFileSync(resolve(packsDir, knowledgePath), 'utf8')))
      for (const topic of parsed.guidelineTopics ?? []) {
        ids.add(topic.id)
      }
    }
    for (const clinicalPath of globSync('*/data/clinical.json', { cwd: packsDir }).sort()) {
      const parsed = packClinicalOrderSetsSchema.parse(JSON.parse(readFileSync(resolve(packsDir, clinicalPath), 'utf8')))
      for (const orderSet of parsed.orderSets ?? []) {
        ids.add(orderSet.id)
      }
    }
  }
  return [...ids].sort()
}

export const FORBIDDEN_DISEASE_PACK_IDS: readonly string[] = loadForbiddenPackAndTopicIds(REPOSITORY_ROOT)

export function scanSourceTextForHardcodedPackIds(
  relativePath: string,
  content: string,
  forbiddenIds: readonly string[] = FORBIDDEN_DISEASE_PACK_IDS,
): HardcodedPackIdViolation[] {
  return coreScanSourceTextForHardcodedPackIds(
    relativePath,
    content,
    forbiddenIds,
    isExemptLine,
    SERVER_EXTRA_PACK_SCAN_EXCLUSIONS,
  )
}

export function findHardcodedPackIdViolations(root: string = REPOSITORY_ROOT): HardcodedPackIdViolation[] {
  const forbiddenIds = loadForbiddenPackAndTopicIds(root)
  const files = globSync('{apps,packages}/*/src/**/*.{ts,tsx}', { cwd: root })
    .map(item => item.split(sep).join('/'))
    .filter(isPackIdScanTarget)
    .sort()

  const violations: HardcodedPackIdViolation[] = []
  for (const relativePath of files) {
    const content = readFileSync(resolve(root, relativePath), 'utf8')
    violations.push(...scanSourceTextForHardcodedPackIds(relativePath, content, forbiddenIds))
  }
  return violations
}

const isMainEntry = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isMainEntry) {
  const root = resolve(import.meta.dirname, '../..')
  const violations = findHardcodedPackIdViolations(root)
  if (violations.length === 0) {
    console.log('verify-no-hardcoded-pack-ids: zero hardcoded disease pack or topic IDs in production sources.')
  } else {
    console.error('verify-no-hardcoded-pack-ids: violations found:')
    for (const v of violations) {
      console.error(`  ${v.path}:${v.line}: forbidden hardcoded pack/topic ID '${v.packId}'`)
    }
    process.exitCode = 1
  }
}
