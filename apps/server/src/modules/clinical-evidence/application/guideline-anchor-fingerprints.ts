import { createHash } from 'node:crypto'
import { knowledgeAnchorCitationSchema, type KnowledgeAnchorCitation } from '@clinmesh/contracts/knowledge-claims'
import { normalizeAnchorText, type KnowledgePassageVerifier } from '@clinmesh/core/knowledge-claims'
import { z } from 'zod'
import type { PatientGuidelinePopulation } from '../../../kernel/index.ts'

const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const coordinatesSchema = knowledgeAnchorCitationSchema.pick({
  sourceId: true,
  version: true,
  sha256: true,
  page: true,
  locator: true,
})

const fingerprintSchema = coordinatesSchema.extend({
  packContentHash: sha256,
  quoteSha256: sha256,
  population: z.enum(['all', 'adult', 'pediatric']),
}).strict()

export const guidelineAnchorFingerprintManifestSchema = z.object({
  schemaVersion: z.literal(1),
  anchors: z.array(fingerprintSchema).min(1),
}).strict()

export type GuidelineAnchorFingerprintManifest = z.infer<typeof guidelineAnchorFingerprintManifestSchema>

export type GuidelineAnchorFingerprint = z.infer<typeof fingerprintSchema>

export function fingerprintCoordinates(anchor: KnowledgeAnchorCitation) {
  return coordinatesSchema.parse({
    sourceId: anchor.sourceId,
    version: anchor.version,
    sha256: anchor.sha256,
    page: anchor.page,
    ...(anchor.locator === undefined ? {} : { locator: anchor.locator }),
  })
}

export function guidelineQuoteSha256(anchor: KnowledgeAnchorCitation): string {
  return createHash('sha256').update(normalizeAnchorText(anchor.quoteFragment)).digest('hex')
}

function fingerprintKey(anchor: z.infer<typeof coordinatesSchema>, packContentHash: string, quoteSha256: string): string {
  return JSON.stringify([packContentHash, anchor.sourceId, anchor.version, anchor.sha256, anchor.page, anchor.locator ?? null, quoteSha256])
}

export function createGuidelineAnchorFingerprintIndex(manifest: GuidelineAnchorFingerprintManifest) {
  const entries = new Map<string, GuidelineAnchorFingerprint['population']>()
  for (const anchor of manifest.anchors) {
    const key = fingerprintKey(anchor, anchor.packContentHash, anchor.quoteSha256)
    if (entries.has(key)) throw new Error('Duplicate guideline anchor fingerprint')
    entries.set(key, anchor.population)
  }
  return {
    verifier(packContentHash: string, population: PatientGuidelinePopulation): KnowledgePassageVerifier {
      return anchor => {
        const allowed = entries.get(fingerprintKey(anchor, packContentHash, guidelineQuoteSha256(anchor)))
        if (allowed === undefined) return { valid: false, reason: 'anchor-fingerprint-mismatch' }
        if (allowed !== 'all' && allowed !== population) return { valid: false, reason: 'population-mismatch' }
        return { valid: true, evidence: 'anchor-fingerprint' }
      }
    },
  }
}

export type GuidelineAnchorFingerprintIndex = ReturnType<typeof createGuidelineAnchorFingerprintIndex>
