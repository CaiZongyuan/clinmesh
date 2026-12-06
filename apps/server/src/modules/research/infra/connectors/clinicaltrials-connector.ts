import { z } from 'zod'
import { normalizeNctId } from '../../domain/paper-dedup.ts'
import type {
  ConnectorPaperCandidate,
  ConnectorSearchContext,
  ConnectorSearchOutcome,
  LiteratureConnector,
} from './types.ts'

const studySchema = z.object({
  protocolSection: z.object({
    identificationModule: z.object({
      nctId: z.string().optional(),
      briefTitle: z.string().optional(),
      officialTitle: z.string().optional(),
    }).optional(),
    statusModule: z.object({
      overallStatus: z.string().optional(),
      startDateStruct: z.object({ date: z.string().optional() }).optional(),
      lastUpdateSubmitDate: z.string().optional(),
    }).optional(),
    sponsorCollaboratorsModule: z.object({
      leadSponsor: z.object({ name: z.string().optional() }).optional(),
    }).optional(),
    descriptionModule: z.object({
      briefSummary: z.string().optional(),
    }).optional(),
    designModule: z.object({
      studyType: z.string().optional(),
      phases: z.array(z.string()).optional(),
    }).optional(),
  }).optional(),
})

const clinicalTrialsResponseSchema = z.object({
  studies: z.array(studySchema).default([]),
})

const CLINICALTRIALS_BASE = 'https://clinicaltrials.gov/api/v2/studies'

export class ClinicalTrialsConnector implements LiteratureConnector {
  readonly sourceKind = 'clinicaltrials' as const

  async search(context: ConnectorSearchContext): Promise<ConnectorSearchOutcome> {
    if (!context.config.clinicalTrials.enabled) {
      return { source: this.sourceKind, status: 'skipped', papers: [], message: 'ClinicalTrials.gov 已禁用' }
    }

    try {
      const params = new URLSearchParams({
        'query.term': context.query.trim(),
        pageSize: String(Math.min(Math.max(context.limit, 1), 25)),
        format: 'json',
      })

      const res = await context.fetchImpl(`${CLINICALTRIALS_BASE}?${params.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) {
        return {
          source: this.sourceKind,
          status: 'error',
          papers: [],
          message: `ClinicalTrials.gov HTTP ${res.status}`,
        }
      }

      const parsed = clinicalTrialsResponseSchema.parse(await res.json())
      const papers: ConnectorPaperCandidate[] = []

      for (const study of parsed.studies) {
        const idMod = study.protocolSection?.identificationModule
        const nctId = normalizeNctId(idMod?.nctId)
        const title = (idMod?.briefTitle ?? idMod?.officialTitle ?? '').trim()
        if (!title) continue

        const sponsor = study.protocolSection?.sponsorCollaboratorsModule?.leadSponsor?.name?.trim()
        const status = study.protocolSection?.statusModule?.overallStatus?.trim()
        const phases = study.protocolSection?.designModule?.phases ?? []
        const phaseLabel = [status, ...phases].filter(Boolean).join(' · ')
        const summary = study.protocolSection?.descriptionModule?.briefSummary?.trim() ?? ''
        const publishedDate =
          study.protocolSection?.statusModule?.startDateStruct?.date
          ?? study.protocolSection?.statusModule?.lastUpdateSubmitDate
          ?? null

        papers.push({
          pmid: null,
          doi: null,
          pmcid: null,
          arxivId: null,
          nctId,
          sourceKind: 'clinicaltrials',
          title,
          abstract: summary,
          authors: sponsor ? [sponsor] : [],
          journal: 'ClinicalTrials.gov',
          publishedDate,
          url: nctId ? `https://clinicaltrials.gov/study/${nctId}` : null,
          versionLabel: phaseLabel || 'trial-registry',
          isPreprint: false,
          retractionStatus: status?.toUpperCase() === 'WITHDRAWN' ? 'retracted' : 'active',
          citationCount: null,
          fullTextLicense: 'public-domain',
          fullTextAvailable: false,
          fullTextSections: [],
        })
      }

      return { source: this.sourceKind, status: 'ok', papers }
    } catch (error) {
      return {
        source: this.sourceKind,
        status: 'error',
        papers: [],
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
