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
  resolveServerPackageAsset,
  type GuidelineAnchorFingerprint,
} from './modules/clinical-evidence/index.ts'
import { GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH } from './runtime-asset-paths.ts'

const manifestPath = resolveServerPackageAsset(GUIDELINE_ANCHOR_FINGERPRINT_MANIFEST_PATH)
const regenerateCommand = "pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server guidelines:anchors --database '<指南库路径>'"
const releaseSourcesSchema = z.object({
  sources: z.array(z.object({
    source: z.object({ id: z.string(), sha256: z.string(), version: z.string(), status: z.string() }),
  })),
})

function collectOfficialAnchors() {
  const release = releaseSourcesSchema.parse(JSON.parse(readFileSync(resolveServerPackageAsset('data/manifests/guideline-release-manifest.json'), 'utf8')))
  const sources = new Map(release.sources.map(({ source }) => [source.id, source]))
  const unique = new Map<string, { anchor: KnowledgeAnchorCitation; fingerprint: GuidelineAnchorFingerprint; references: string[] }>()
  for (const { pack, contentHash } of new DiseasePackRegistry().listEffective()) {
    for (const snapshot of pack.knowledgeSnapshots ?? []) {
      const anchors = [
        ...snapshot.claims.map(claim => ({ anchor: claim.anchor, label: `主张 ${claim.id}` })),
        ...snapshot.topics.flatMap(topic => topic.references.map(anchor => ({ anchor, label: `主题 ${topic.id}` }))),
      ]
      for (const { anchor, label } of anchors) {
        const reference = `${pack.manifest.id} / ${snapshot.snapshotVersion} / ${label}`
        const source = sources.get(anchor.sourceId)
        const population = defaultGuidelineReleaseOverlay.sources[anchor.sourceId]?.population
        if (source?.sha256 !== anchor.sha256 || source.version !== anchor.version || source.status !== 'active' || population === undefined) {
          throw new Error(`${reference} 的来源、版本、状态、哈希或适用人群与锁定指南不一致 ${anchor.sourceId}#${anchor.page}`)
        }
        const fingerprint = { ...fingerprintCoordinates(anchor), packContentHash: contentHash, quoteSha256: guidelineQuoteSha256(anchor), population }
        const key = JSON.stringify(fingerprint)
        const existing = unique.get(key)
        if (existing === undefined) unique.set(key, { anchor, fingerprint, references: [reference] })
        else existing.references.push(reference)
      }
    }
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, entry]) => entry)
}

function regenerate(databasePath: string) {
  const corpus = new GuidelineCorpus({
    databasePath,
    readOnly: true,
    deploymentPolicy: 'internal-testing',
  })
  try {
    const anchors = collectOfficialAnchors()
    for (const { anchor, fingerprint, references } of anchors) {
      const verifySource = createRequestScopedPassageVerifier({
        guidelines: corpus,
        population: fingerprint.population === 'all' ? 'all-only' : fingerprint.population,
      })
      const verified = verifyKnowledgeAnchor(anchor, verifySource)
      if (!verified.valid) {
        throw new Error(`${references.join("、")} 原文核验失败 ${anchor.sourceId}#${anchor.page} (${verified.reason})`)
      }
    }
    return guidelineAnchorFingerprintManifestSchema.parse({ schemaVersion: 1, anchors: anchors.map(entry => entry.fingerprint) })
  } finally {
    corpus.close()
  }
}

const fingerprintFields = [
  'sourceId', 'version', 'sha256', 'page', 'locator', 'packContentHash', 'quoteSha256', 'population',
] as const satisfies readonly (keyof GuidelineAnchorFingerprint)[]

export function checkGuidelineAnchorFingerprintManifest(path = manifestPath) {
  try {
    const checkedIn = guidelineAnchorFingerprintManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    const expected = collectOfficialAnchors()
    const unmatched = new Map(checkedIn.anchors.map(item => [JSON.stringify(item), item]))
    const missing = expected.filter(({ fingerprint }) => !unmatched.delete(JSON.stringify(fingerprint)))
    const differences = missing.map(({ fingerprint, references }) => {
      const candidates = [...unmatched.values()]
        .filter(item => item.sourceId === fingerprint.sourceId || item.quoteSha256 === fingerprint.quoteSha256)
        .map(item => ({ item, fields: fingerprintFields.filter(field => item[field] !== fingerprint[field]) }))
        .sort((a, b) => a.fields.length - b.fields.length)
      const closest = candidates[0]
      const location = `${references.join('、')} (${fingerprint.sourceId}#${fingerprint.page})`
      if (closest === undefined || closest.fields.length === candidates[1]?.fields.length) {
        return `${location} 缺少对应锚点指纹`
      }
      unmatched.delete(JSON.stringify(closest.item))
      const details = closest.fields.map(field => (
        `${field} 实际 ${JSON.stringify(closest.item[field])}，预期 ${JSON.stringify(fingerprint[field])}`
      ))
      return `${location} ${details.join('、')}`
    })
    for (const item of unmatched.values()) differences.push(`多余的锚点指纹 ${item.sourceId}#${item.page} (${item.packContentHash})`)
    if (checkedIn.anchors.length !== new Set(checkedIn.anchors.map(item => JSON.stringify(item))).size) {
      differences.push('清单包含重复锚点指纹')
    }
    if (differences.length > 0) throw new Error(differences.join('\n'))
    return expected.length
  } catch (error) {
    throw new Error(`锚点指纹清单校验失败 (${path})\n${error instanceof Error ? error.message : String(error)}\n从已准备的指南库重算：${regenerateCommand}`)
  }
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
