import { describe, expect, it } from 'vitest'
import { guidelineSourceIdSchema, guidelineTopicEvidenceSchema } from '@clinmesh/contracts/guideline-topics'
import { excludedHisRoutes, listHisOperations } from '@clinmesh/contracts/his-operations'

const baseEvidence = {
  documentType: 'guideline' as const,
  id: 'evidence-1',
  locator: 'PDF 物理第 12 页；提取文本第 1–10 行',
  publisher: '中华医学会心血管病学分会',
  scope: '成人冠心病诊断与治疗',
  sourceHash: 'a'.repeat(64),
  text: '建议所有无禁忌证患者尽早接受阿司匹林负荷治疗。',
  title: '慢性冠脉综合征诊断与治疗指南',
  url: 'https://example.org/guideline.pdf',
  version: '2024',
}

describe('guideline topic evidence & PDF route contract', () => {
  it('defaults pdfAvailable to false for backward compatibility and validates optional pageNumber/sourceId', () => {
    const legacy = guidelineTopicEvidenceSchema.parse(baseEvidence)
    expect(legacy.pdfAvailable).toBe(false)
    expect(legacy.pageNumber).toBeUndefined()
    expect(legacy.sourceId).toBeUndefined()

    const withPdf = guidelineTopicEvidenceSchema.parse({
      ...baseEvidence,
      pageNumber: 12,
      pdfAvailable: true,
      sourceId: 'csc-ccs-2024',
    })
    expect(withPdf.pdfAvailable).toBe(true)
    expect(withPdf.pageNumber).toBe(12)
    expect(withPdf.sourceId).toBe('csc-ccs-2024')

    for (const invalidPage of [0, -1, 1.5, '12']) {
      expect(guidelineTopicEvidenceSchema.safeParse({
        ...baseEvidence,
        pageNumber: invalidPage,
      }).success).toBe(false)
    }

    for (const invalidSourceId of ['', '../secret', 'a/b', 'a\\b', 'has space']) {
      expect(guidelineSourceIdSchema.safeParse(invalidSourceId).success).toBe(false)
    }
    expect(guidelineSourceIdSchema.parse('csc-ccs_2024.v1')).toBe('csc-ccs_2024.v1')
  })

  it('registers the guideline PDF endpoint in excludedHisRoutes and never exposes it to CLI or Agent operations', () => {
    const pdfPath = '/api/his/v1/doctor/cases/:caseId/guideline-sources/:sourceId/pdf'
    expect(excludedHisRoutes).toContainEqual(expect.objectContaining({
      method: 'GET',
      ownerModule: 'cds',
      path: pdfPath,
    }))
    expect(listHisOperations().some(op => op.http.path === pdfPath)).toBe(false)
    expect(listHisOperations().some(op => op.http.path.includes('guideline-sources'))).toBe(false)
  })
})
