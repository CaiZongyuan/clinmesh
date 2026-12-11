import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { syntheticGuidelineDocument } from './fixtures/guideline-corpus.ts'

it.each(['open', 'non-commercial', 'unverified', 'local-evaluation', 'missing-parent', 'withdrawn-parent', 'damaged-parent', 'unreadable', 'empty'] as const)(
  '可用指南发行标识遵循真实读取的许可、部署、来源链及正文合同：%s', scenario => {
    const root = mkdtempSync(join(tmpdir(), 'clinmesh-available-guidelines-'))
    const databasePath = join(root, 'guidelines.sqlite')
    const writer = new GuidelineCorpus({ databasePath })
    const releaseId = 'synthetic-available-release'
    const parent = { ...syntheticGuidelineDocument, source: { ...syntheticGuidelineDocument.source, id: 'synthetic-parent' } }
    const hasParent = scenario.endsWith('parent')
    const document = { ...syntheticGuidelineDocument, source: { ...syntheticGuidelineDocument.source,
      id: scenario === 'local-evaluation' ? 'local-evaluation-synthetic-copy' : 'synthetic-child',
      sha256: 'b'.repeat(64),
      ...(hasParent ? { derivedFromSourceId: parent.source.id } : {}),
      license: { ...syntheticGuidelineDocument.source.license,
        usage: scenario === 'non-commercial' || scenario === 'empty' ? 'non-commercial' as const : scenario === 'unverified' ? 'unverified' as const : 'open' as const },
      distribution: { packageId: 'synthetic', releaseId, textStatus: 'verified' as const, verificationRecord: 'synthetic-verification' },
    }, passages: scenario === 'empty' ? [] : [{ locator: 'PDF 物理第 1 页', text: scenario === 'unreadable' ? 'Unreadable \uFFFD text' : 'Synthetic guideline original text.' }] }
    try {
      writer.importDocuments([...(hasParent && scenario !== 'missing-parent' ? [parent] : []), document])
      if (scenario === 'withdrawn-parent') writer.importDocument({ ...parent, source: { ...parent.source, status: 'withdrawn' }, passages: [] })
      if (scenario === 'damaged-parent') {
        const maintenance = new Database(databasePath)
        try { maintenance.prepare('UPDATE guideline_passage SET text=? WHERE body_id=(SELECT body_id FROM guideline_source WHERE id=?)').run('Damaged original text', parent.source.id) }
        finally { maintenance.close() }
      }
      for (const permitted of [false, true]) {
        const reader = new GuidelineCorpus({ databasePath, readOnly: true, allowNonCommercial: permitted,
          deploymentPolicy: permitted ? 'internal-testing' : 'default', allowLocalEvaluation: permitted })
        try {
          const expected = scenario === 'open' || (permitted && ['non-commercial', 'unverified', 'local-evaluation'].includes(scenario))
          expect(reader.availableReleaseIds()).toEqual(expected ? [releaseId] : [])
          const read = reader.readReferences([{ sourceId: document.source.id, version: document.source.version, sha256: document.source.sha256, page: 1 }])
          expect(read.guidelines.length > 0).toBe(expected)
          expect(read.missing.length === 0).toBe(expected)
        } finally { reader.close() }
      }
    } finally { writer.close(); rmSync(root, { recursive: true, force: true }) }
  },
)
