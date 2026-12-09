import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { KnowledgeAnchorCitation } from '@clinmesh/contracts/knowledge-claims'
import { verifyKnowledgeAnchor } from '@clinmesh/core/knowledge-claims'
import { z } from 'zod'
import { defaultGuidelineReleaseOverlay } from './infrastructure/guidelines/guideline-release-overlay.ts'
import { GuidelineCorpus } from './infrastructure/sqlite/guideline-corpus.ts'
import {
  createRequestScopedPassageVerifier,
  DiseasePackRegistry,
  fingerprintCoordinates,
  guidelineAnchorFingerprintManifestSchema,
  guidelineQuoteSha256,
  type GuidelineAnchorFingerprint,
} from './modules/clinical-evidence/index.ts'

const manifests = resolve(import.meta.dirname, '../../../data/manifests')
const manifestPath = resolve(manifests, 'guideline-anchor-fingerprints.json')
const releaseSourcesSchema = z.object({
  sources: z.array(z.object({
    source: z.object({ id: z.string(), sha256: z.string(), version: z.string(), status: z.string() }),
  })),
})

function collectOfficialAnchors() {
  const release = releaseSourcesSchema.parse(JSON.parse(readFileSync(resolve(manifests, 'guideline-release-manifest.json'), 'utf8')))
  const sources = new Map(release.sources.map(({ source }) => [source.id, source]))
  const unique = new Map<string, { anchor: KnowledgeAnchorCitation; fingerprint: GuidelineAnchorFingerprint }>()
  for (const { pack, contentHash } of new DiseasePackRegistry().listEffective()) {
    for (const snapshot of pack.knowledgeSnapshots ?? []) {
      const anchors = [
        ...snapshot.claims.map(claim => claim.anchor),
        ...snapshot.topics.flatMap(topic => topic.references),
      ]
      for (const anchor of anchors) {
        const source = sources.get(anchor.sourceId)
        const population = defaultGuidelineReleaseOverlay.sources[anchor.sourceId]?.population
        if (source?.sha256 !== anchor.sha256 || source.version !== anchor.version || source.status !== 'active' || population === undefined) {
          throw new Error(`官方包锚点未对应锁定指南来源 ${anchor.sourceId}#${anchor.page}`)
        }
        const fingerprint = { ...fingerprintCoordinates(anchor), packContentHash: contentHash, quoteSha256: guidelineQuoteSha256(anchor), population }
        unique.set(JSON.stringify(fingerprint), { anchor, fingerprint })
      }
    }
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, entry]) => entry)
}

export function buildGuidelineAnchorFingerprintManifest() {
  return guidelineAnchorFingerprintManifestSchema.parse({
    schemaVersion: 1,
    anchors: collectOfficialAnchors().map(({ fingerprint }) => fingerprint),
  })
}

function regenerate(databasePath: string) {
  const corpus = new GuidelineCorpus({
    databasePath,
    readOnly: true,
    deploymentPolicy: 'internal-testing',
  })
  try {
    const anchors = collectOfficialAnchors()
    for (const { anchor, fingerprint } of anchors) {
      const verifySource = createRequestScopedPassageVerifier({
        guidelines: corpus,
        population: fingerprint.population === 'all' ? 'all-only' : fingerprint.population,
      })
      const verified = verifyKnowledgeAnchor(anchor, verifySource)
      if (!verified.valid) {
        throw new Error(`指南锚点原文核验失败 ${anchor.sourceId}#${anchor.page} (${verified.reason})`)
      }
    }
    return guidelineAnchorFingerprintManifestSchema.parse({ schemaVersion: 1, anchors: anchors.map(entry => entry.fingerprint) })
  } finally {
    corpus.close()
  }
}

export function checkGuidelineAnchorFingerprintManifest() {
  const checkedIn = guidelineAnchorFingerprintManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')))
  const expected = buildGuidelineAnchorFingerprintManifest()
  if (JSON.stringify(checkedIn) !== JSON.stringify(expected)) {
    throw new Error('锚点指纹清单与官方专病包或锁定指南来源不一致')
  }
  return expected.anchors.length
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: { check: { type: 'boolean' }, database: { type: 'string' } },
  })
  if (values.check && values.database === undefined) {
    console.log(`官方指南锚点指纹一致，共 ${checkGuidelineAnchorFingerprintManifest()} 条`)
  } else if (!values.check && values.database !== undefined) {
    const manifest = regenerate(resolve(values.database))
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(`已从原文库核验并写入 ${manifest.anchors.length} 条锚点指纹`)
  } else {
    throw new Error('用法：guidelines:anchors --check | --database <指南库路径>')
  }
}
