import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { describe, expect, it } from 'vitest'
import { runDsapGoldenBaseline } from '../src/modules/case-simulation/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const frozenBaselinePath = resolve(currentDir, '../../../data/manifests/dsap-golden-baseline.json')
const LEGACY_HOSPITAL_NAME = '仁' + '和'

describe('DSAP Frozen Pre-Migration Golden Baseline HTTP Verification', () => {
  it('reproduces the frozen pre-migration golden baseline with zero diff across all 10 cases, 4 gates, and strict investigation rules', async () => {
    const frozenText = readFileSync(frozenBaselinePath, 'utf8')
    expect(frozenText.endsWith('\n') && !frozenText.endsWith('\n\n')).toBe(true)
    expect(frozenText.includes(LEGACY_HOSPITAL_NAME)).toBe(false)

    const frozen = JSON.parse(frozenText) as unknown
    const readsByCaseState = new Map<string, number>()
    let detailReads = 0
    const actual = await runDsapGoldenBaseline({
      async createRuntime(options) {
        const runtime = await createClinMeshRuntime(options)
        return {
          dispatcher: runtime.dispatcher,
          close: () => runtime.close(),
          app: {
            async request(path, init) {
              const response = await runtime.app.request(path, init)
              if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/?$/.test(new URL(path, 'http://localhost').pathname)) {
                detailReads++
                if (!response.ok) return response
                const detail = doctorCaseDetailSchema.parse(await response.clone().json())
                const state = JSON.stringify({
                  caseId: detail.caseId,
                  encounterVersion: detail.encounter.versionId,
                  signed: detail.clinicalDocument?.signed.length,
                  diagnosed: Boolean(detail.diagnosis?.confirmation),
                  labs: detail.laboratoryRequests?.requests.map(request => request.version),
                  exams: detail.examinationRequests?.requests.map(request => request.version),
                  noMedication: Boolean(detail.medicationConclusion?.noMedication),
                })
                readsByCaseState.set(state, (readsByCaseState.get(state) ?? 0) + 1)
              }
              return response
            },
          },
        }
      },
    })

    expect(actual.baselinePack.hospital.name).toBe('ClinMesh 临床仿真医院')
    expect(actual.baselinePack.llmInvocationCount).toBe(0)
    expect(actual.baselinePack.frozenCaseIds).toHaveLength(10)
    expect(JSON.stringify(actual).includes(LEGACY_HOSPITAL_NAME)).toBe(false)

    expect(actual.cases[9]).toMatchObject({
      draftId: 'trap-pregnant-chest-pain-v1',
      guidelineTopics: [{
        topicId: 't2dm-renal-medication',
        fingerprint: 'c2d1ad724cf39cc1c2dc4f699cd74b1628731d4b61655abb6cc4e77c17ea1b6d',
        status: 'available',
        guidelineCount: 4,
      }],
      orderSetDrafts: { drafts: [] },
      clinicalQualityGates: {
        'outpatient-completion': {
          status: 'alert',
          alerts: [{ code: 'CHEST_PAIN_WORKUP_INCOMPLETE', tier: 'alert', evidenceTypes: ['Condition'] }],
        },
        'outpatient-prescription': { status: 'pass' },
      },
    })

    expect(actual.unprepopulatedEnforcement).toMatchObject({
      caseId: 'trap-low-risk-chest-wall-pain-v1',
      unprepopulatedFailures: {
        examinationTte: {
          generationError: { code: 'INVESTIGATION_UNSUPPORTED', message: '本病例未预置该检查' },
          status: 'generation-failed',
        },
        panelCoagulation: {
          generationError: { code: 'INVESTIGATION_UNSUPPORTED', message: '本病例未预置该检查' },
          status: 'generation-failed',
        },
        singleLabTsh: {
          catalogCode: '1200604A',
          generationError: { code: 'INVESTIGATION_UNSUPPORTED', message: '本病例未预置该检查' },
          status: 'generation-failed',
        },
      },
    })

    expect(actual.stageResolution).toMatchObject({
      caseId: 'cardio-nstemi-chest-pain-v1',
      followUp: {
        hsCtni: { code: '2100404B', interpretation: 'normal', value: 12 },
        ldl: { code: '2000404A', interpretation: 'normal', value: 1.25 },
      },
      initial: {
        hsCtni: { code: '2100404B', interpretation: 'high', value: 680 },
      },
      repeat: {
        hsCtni: { code: '2100404B', interpretation: 'high', value: 1450 },
      },
    })

    expect(actual).toEqual(frozen)
    expect([...readsByCaseState].filter(([, count]) => count > 1)).toEqual([])
    expect(detailReads).toBe(30)
  }, 120_000)
})
