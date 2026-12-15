import { cleanup, screen, within } from '@testing-library/react'
import type {
  ClinicalDocumentContent,
  DoctorCaseDetail,
  DoctorCompletedCaseDetail,
  DoctorCompletedCaseList,
  OutpatientInvestigationPrice,
  SessionContext,
} from '@clinmesh/contracts/his'
import type {
  ScenarioGenerationRequest,
  SyntheticPatientProfile,
} from '@clinmesh/contracts/scenario'
import { cancelClinicalDocumentSignRequestSchema, encounterCompletionItemCodeSchema, saveClinicalDocumentDraftRequestSchema } from '@clinmesh/contracts/his'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { resetFloatingConsultationView } from '../features/outpatient/index.ts'

export const syntheticOutpatientPrice: OutpatientInvestigationPrice = { id: 'synthetic-price', version: 1, priceFen: 2500, currency: 'CNY', unit: '项目', source: 'synthetic-outpatient-investigation-2026-10-26-v1', effectiveOn: '2026-08-24' }

export const forbiddenChineseClinicalUiTerms = /Agent|评分|仿真|Scenario|Epoch/i
export const forbiddenEnglishClinicalUiTerms = /Agent|scor(?:e|ing)|simulation|Scenario|Epoch/i
export const translationWarning = {
  code: 'TRANSLATION_GAP' as const,
  gapCount: 1,
  gaps: [{
    code: 'missing-code',
    path: 'code.coding[0]',
    resourceId: 'observation-1',
    resourceType: 'Observation',
    sourceDisplay: 'Untranslated display',
    system: 'http://loinc.org',
    version: null,
  }],
  message: 'The Synthea Bundle contains untranslated clinical displays' as const,
  truncated: false,
}

export const doctorTriage = {
  acuityCode: 'level-3',
  bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
  chiefComplaint: '发热伴咽痛两天',
  oxygenSaturationPct: 98,
  pulseBpm: 102,
  respirationBpm: 20,
  temperatureC: 38.2,
}

export const doctorPresentation = {
  chiefComplaint: '发热伴咽痛两天',
  summary: '发热伴咽痛两天',
  vitalSigns: {
    bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
    oxygenSaturationPct: 98,
    pulseBpm: 102,
    respirationBpm: 20,
    temperatureC: 38.2,
  },
}

export const structuredClinicalDocument = {
  assessment: '考虑急性上呼吸道感染，暂未见重症征象。',
  auxiliaryExamination: '甲型流感抗原阳性，血常规未见危急值。',
  chiefComplaint: '发热伴咽痛两天。',
  disposition: '门诊随诊，完善检验后复评。',
  followUp: '持续高热或呼吸困难时立即复诊。',
  historyOfPresentIllness: '患者两天前出现发热和咽痛，最高体温 38.7 °C。',
  menstrualHistory: '患者自述已绝经。', obstetricHistory: '患者自述孕2产2。',
  physicalExamination: '咽部充血，双肺呼吸音清，未闻及干湿啰音。',
  priorMedicalHistory: '既往体健，无重大慢性病史。',
}

export const revisedStructuredClinicalDocument = {
  assessment: '检验支持甲型流感，当前生命体征稳定。',
  auxiliaryExamination: '甲型流感抗原阳性，复核血常规无危急值。',
  chiefComplaint: '发热伴咽痛两天。',
  disposition: '门诊抗病毒及对症治疗。',
  followUp: '三日内门诊复查；呼吸困难时立即就诊。',
  historyOfPresentIllness: '患者两天前出现发热和咽痛，甲型流感抗原阳性。',
  menstrualHistory: '患者自述已绝经。', obstetricHistory: '患者自述孕2产2。',
  physicalExamination: '咽部充血，双肺呼吸音清，血氧饱和度 98%。',
  priorMedicalHistory: '既往体健，无重大慢性病史。',
}

export const virtualPatientPresentation = {
  chiefComplaint: '发热、咽痛 1 天。',
  summary: '昨日傍晚开始发热，最高 38.7 °C，伴咽痛。',
  vitalSigns: {
    bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
    oxygenSaturationPct: 98,
    pulseBpm: 96,
    respirationBpm: 20,
    temperatureC: 38.6,
  },
}

export const administratorSession = {
  actor: {
    actorId: 'actor-administrator',
    epoch: 'epoch-1',
    locationId: 'location-administrator',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerRoleId: 'practitioner-role-administrator',
    roleCode: 'administrator',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'administrator',
    id: 'practitioner-role-administrator',
    locationId: 'location-administrator',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerName: '合成管理员',
  }, {
    code: 'registrar',
    id: 'practitioner-role-registrar',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerName: '合成挂号员',
  }],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-administrator',
    name: '合成管理员',
  },
}

export const registrarSession = {
  actor: {
    actorId: 'actor-registrar',
    epoch: 'epoch-1',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerRoleId: 'practitioner-role-registrar',
    roleCode: 'registrar',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'registrar',
    id: 'practitioner-role-registrar',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerName: '合成挂号员',
  }],
  user: {
    email: 'registrar@demo.clinmesh.local',
    id: 'user-registrar',
    name: '合成挂号员',
  },
}

export const triageNurseSession = {
  actor: {
    actorId: 'actor-triage-nurse',
    epoch: 'epoch-1',
    locationId: 'location-triage',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-triage-nurse',
    practitionerRoleId: 'practitioner-role-triage-nurse',
    roleCode: 'triage-nurse',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'triage-nurse',
    id: 'practitioner-role-triage-nurse',
    locationId: 'location-triage',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-triage-nurse',
    practitionerName: '合成分诊护士',
  }],
  user: {
    email: 'triage@demo.clinmesh.local',
    id: 'user-triage-nurse',
    name: '合成分诊护士',
  },
}

export const doctorSession: SessionContext = {
  actor: {
    actorId: 'actor-outpatient-doctor',
    epoch: 'epoch-1',
    locationId: 'location-clinic',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerRoleId: 'practitioner-role-outpatient-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'outpatient-doctor',
    id: 'practitioner-role-outpatient-doctor',
    locationId: 'location-clinic',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerName: '合成门诊医生',
  }],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-outpatient-doctor',
    name: '合成门诊医生',
  },
}

export const administratorAsDoctorSession: SessionContext = {
  actor: {
    ...doctorSession.actor,
    actorId: 'actor-administrator',
    roleCode: 'outpatient-doctor',
  },
  availableRoles: [
    { ...administratorSession.availableRoles[0]!, code: 'administrator' },
    { ...doctorSession.availableRoles[0]!, code: 'outpatient-doctor' },
  ],
  user: administratorSession.user,
}

export const cashierSession = {
  actor: {
    actorId: 'actor-cashier',
    epoch: 'epoch-1',
    locationId: 'location-cashier',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-cashier',
    practitionerRoleId: 'practitioner-role-cashier',
    roleCode: 'cashier',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'cashier',
    id: 'practitioner-role-cashier',
    locationId: 'location-cashier',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-cashier',
    practitionerName: '合成收费员',
  }],
  user: {
    email: 'cashier@demo.clinmesh.local',
    id: 'user-cashier',
    name: '合成收费员',
  },
}

export const pharmacistSession = {
  actor: {
    actorId: 'actor-pharmacist',
    epoch: 'epoch-1',
    locationId: 'location-pharmacist',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-pharmacist',
    practitionerRoleId: 'practitioner-role-pharmacist',
    roleCode: 'pharmacist',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'pharmacist',
    id: 'practitioner-role-pharmacist',
    locationId: 'location-pharmacist',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-pharmacist',
    practitionerName: '合成药师',
  }],
  user: {
    email: 'pharmacist@demo.clinmesh.local',
    id: 'user-pharmacist',
    name: '合成药师',
  },
}

export function commandResponse<Data>(data: Data) {
  return {
    auditId: 'audit-1',
    data,
    effects: [],
    requestId: 'request-1',
    warnings: [],
  }
}

/** 合法完诊预览：schema 要求恰好七项；completeCodes 命中的项记为已完成。 */
export function completionPreview(encounterId: string, completeCodes: string[] = []) {
  return {
    canComplete: false, encounterId, encounterVersion: '1',
    items: encounterCompletionItemCodeSchema.options.map(code => ({
      code,
      status: completeCodes.includes(code) ? 'complete' as const : 'incomplete' as const,
      statusText: completeCodes.includes(code) ? '已完成' : '待完成',
      target: 'clinical-document' as const,
    })),
  }
}

export function pagination(total: number) {
  return { page: 1, pageSize: 20, total }
}


export const prerequisiteSatisfiedOutpatientSlice = {
  clinicalDocument: {
    signed: [{
      bundleId: 'bundle-prerequisite-1',
      compositionId: 'composition-prerequisite-1',
      compositionVersion: '1',
      content: {
        assessment: '合成初步评估。',
        auxiliaryExamination: '暂未见外院及本院辅助检查结果。',
        chiefComplaint: '发热伴咽痛一天。',
        disposition: '门诊对症处理并完善检查。',
        followUp: '症状加重时随诊。',
        historyOfPresentIllness: '昨晚起发热伴咽痛一天。',
        physicalExamination: '咽充血，双肺呼吸音清。',
        priorMedicalHistory: '系统未记录既往病史。',
      },
      documentId: 'document-prerequisite-1',
      provenanceId: 'provenance-prerequisite-1',
      revisionNumber: 1,
      signedAt: '2026-08-24T09:00:00+08:00',
    }],
  },
  diagnosis: {
    confirmation: {
      confirmedAt: '2026-08-24T09:00:00+08:00',
      entries: [{
        catalogItemId: 'diagnosis-influenza',
        code: 'J10.1',
        conditionId: 'condition-prerequisite-1',
        conditionVersion: '1',
        display: '流感伴其他呼吸道表现',
        role: 'primary' as const,
        verificationStatus: 'confirmed' as const,
        system: 'http://hl7.org/fhir/sid/icd-10',
      }],
      id: 'diagnosis-confirmation-prerequisite-1',
      provenanceId: 'provenance-diagnosis-prerequisite-1',
      revisionNumber: 1,
    },
    draftVersion: 2,
  },
}

export function documentQualityFetch(implementation: typeof fetch) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.pathname
        : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    try {
      const response = await implementation(input, init)
      if (response !== undefined) return response
    } catch (error) {
      if (method === 'GET' && /\/api\/his\/v1\/doctor\/cases\/[^/]+\/previsit(?:\?|$)/.test(url)) {
        return Response.json({ sessions: [] })
      }
      throw error
    }
    if (method === 'GET' && /\/api\/his\/v1\/doctor\/cases\/[^/]+\/previsit(?:\?|$)/.test(url)) {
      return Response.json({ sessions: [] })
    }
    return new Response(null, { status: 404 })
  })
}

export function createMediaQueryList(media: string): MediaQueryList {
  return {
    addEventListener: vi.fn(),
    addListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
    matches: false,
    media,
    onchange: null,
    removeEventListener: vi.fn(),
    removeListener: vi.fn(),
  }
}

export function stubScenarioDataWorkspace(options: {
  briefJobFails?: boolean
  briefJobDelayMs?: number
  generationJobError?: { code: string; message: string }
  generationJobFails?: boolean
  generationJobDelayMs?: number
  generationJobWarning?: { code: string; message: string }
  generationTargets?: Array<{ ageRange: [number, number]; kind: 'imaging-profile' | 'pathology-profile'; label: string; minimumHistoryYears?: number; profileId: string; sex?: 'female' | 'male' }>
  onGenerationTargetsRead?: () => void
  onGenerate?: (request: ScenarioGenerationRequest) => void
  onCaseStart?: () => void
  onTruthRead?: () => void
  onReset?: (clearPatientLibrary: boolean) => void
  profileAvailable?: boolean
  profileUpdateConflict?: boolean
  providerModules?: string[]
  secondProfileAvailable?: boolean
  syntheaAvailable?: boolean
  translationWarning?: boolean
} = {}) {
  let generated = false
  let briefGenerated = false
  let caseStarted = false
  let briefJobReads = 0
  let jobReads = 0
  let profile: SyntheticPatientProfile = {
    createdAt: '2026-08-26T09:00:00+08:00',
    demographics: {
      birthDate: '1988-03-16',
      gender: 'female',
    },
    identity: {
      address: '江苏省苏州市张家港市合成路 123 号（合成地址）',
      displayName: '林晓',
      email: 'cmsyn001@example.test',
      insuranceDisplay: '模拟城镇职工医保',
      mrn: 'CMSYN000001',
      nationalId: '320582198803160028',
      phone: '13800001234',
    },
    profileId: 'synthetic-patient-profile-001',
    revision: 1,
    source: {
      batchId: 'synthea-batch-001',
      batchName: 'Synthea 中文患者批次',
      format: 'fhir-r4-bundle' as const,
      generation: {
        moduleMode: 'all',
        modules: [],
        ordinal: 0,
        seeds: { clinical: 20260824, population: 20260824 },
        timeRange: { end: '2026-08-24', start: '2025-08-24' },
        timeZone: 'Asia/Shanghai' as const,
      },
      hash: 'b'.repeat(64),
      patientId: 'synthea-patient-001',
      providerId: 'synthea' as const,
      raw: { entry: [], resourceType: 'Bundle', type: 'collection' },
      ...(options.translationWarning === true ? { translationWarning } : {}),
    },
    updatedAt: '2026-08-26T09:00:00+08:00',
    workspaceId: 'workspace-demo',
  }
  const caseId = 'synthetic-case-001'
  const secondCaseId = 'synthetic-case-002'
  const secondProfileId = 'synthetic-patient-profile-002'
  const publicProfile = () => ({
    birthDate: profile.demographics.birthDate,
    case: {
      activeBriefRevision: briefGenerated ? 1 : null,
      caseId,
      caseType: 'new-problem' as const,
      createdAt: profile.createdAt,
      profileId: profile.profileId,
      profileRevision: 1,
      revision: caseStarted ? 3 : briefGenerated ? 2 : 1,
      sourceHash: profile.source.hash,
      status: caseStarted ? 'started' as const : briefGenerated ? 'brief-ready' as const : 'brief-pending' as const,
      updatedAt: profile.updatedAt,
      visibleHistoryCount: 2,
      workspaceId: profile.workspaceId,
    },
    createdAt: profile.createdAt,
    gender: profile.demographics.gender,
    identity: profile.identity,
    profileId: profile.profileId,
    revision: profile.revision,
    source: {
      batchId: profile.source.batchId,
      batchName: profile.source.batchName,
      format: profile.source.format,
      hash: profile.source.hash,
      ...(profile.source.translationWarning === undefined
        ? {}
        : { translationWarning: profile.source.translationWarning }),
      patientId: profile.source.patientId,
      providerId: profile.source.providerId,
    },
    updatedAt: profile.updatedAt,
    workspaceId: profile.workspaceId,
  })
  const secondPublicProfile = () => {
    const first = publicProfile()
    return {
      ...first,
      case: {
        ...first.case,
        caseId: secondCaseId,
        profileId: secondProfileId,
      },
      identity: {
        ...first.identity,
        displayName: '第二位合成患者',
        mrn: 'CMSYN000002',
      },
      profileId: secondProfileId,
    }
  }
  generated = options.profileAvailable === true
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(administratorSession)
    if (url.pathname === '/api/sim/v1/scenario-runs/current') {
      return Response.json({
        clinicalReview: null,
        epoch: 'epoch-1',
        initialStateHash: '0123456789abcdef',
        kind: 'candidate',
        scenarioId: 'candidate-fever-outpatient-v1',
        scenarioRunId: 'scenario-run-1',
        seed: 20260824,
        status: 'active',
        virtualTime: '2026-08-24T09:00:00+08:00',
        workspaceId: 'workspace-demo',
      })
    }
    if (url.pathname === '/api/sim/v1/scenario-providers') {
      return Response.json({
        items: [{
          available: options.syntheaAvailable === true,
          maxPopulation: 10,
          modules: options.providerModules ?? ['cardiovascular/hypertension', 'metabolic/diabetes'],
          providerId: 'synthea',
          providerName: 'Synthea',
          ...(options.generationTargets === undefined ? {} : { targetedGeneration: true }),
          ...(options.syntheaAvailable === true
            ? {}
            : { unavailableReason: '未配置 Synthea Provider' }),
        }],
      })
    }
    if (url.pathname === '/api/sim/v1/admin/scenario-generation-targets') {
      options.onGenerationTargetsRead?.()
      return Response.json({ items: options.generationTargets ?? [] })
    }
    if (url.pathname === '/api/sim/v1/synthetic-patients') {
      const firstSummary = {
        activeVisit: false,
        batchId: profile.source.batchId,
        batchName: profile.source.batchName,
        birthDate: profile.demographics.birthDate,
        createdAt: profile.createdAt,
        gender: profile.demographics.gender,
        historyCount: 2,
        mrn: profile.identity.mrn,
        name: profile.identity.displayName,
        profileId: profile.profileId,
        providerId: 'synthea',
        revision: profile.revision,
        updatedAt: profile.updatedAt,
      }
      const summaries = [firstSummary]
      if (options.secondProfileAvailable === true) {
        summaries.push({
          ...firstSummary,
          mrn: 'CMSYN000002',
          name: '第二位合成患者',
          profileId: secondProfileId,
        })
      }
      return Response.json({
        items: generated ? summaries : [],
        page: 1,
        pageSize: 20,
        total: generated ? summaries.length : 0,
      })
    }
    if (url.pathname === '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset') {
      const body = JSON.parse(String(init?.body))
      options.onReset?.(body.clearPatientLibrary === true)
      if (body.clearPatientLibrary === true) generated = false
      return Response.json(commandResponse({
        clinicalReview: null, epoch: 'epoch-2', initialStateHash: '0123456789abcdef',
        kind: 'candidate', scenarioId: 'candidate-fever-outpatient-v1', scenarioRunId: 'scenario-run-2',
        seed: 20260824, status: 'active', virtualTime: '2026-08-24T09:00:00+08:00', workspaceId: 'workspace-demo',
      }))
    }
    if (url.pathname === `/api/sim/v1/admin/synthetic-cases/${caseId}/truth`) {
      options.onTruthRead?.()
      return Response.json({
        caseId,
        indexEncounterReference: 'urn:uuid:index-encounter',
        items: [{ sourceReference: 'urn:uuid:index-condition', resource: {
          id: 'index-condition', resourceType: 'Condition', code: { text: '本次合成疾病' },
          encounter: { reference: 'Encounter/index-encounter' },
        } }, { sourceReference: 'urn:uuid:index-observation', resource: {
          id: 'index-observation', resourceType: 'Observation', code: { text: '本次收缩压' },
          valueQuantity: { value: 162, unit: 'mmHg' },
        } }, { sourceReference: 'urn:uuid:index-encounter', resource: {
          id: 'index-encounter', resourceType: 'Encounter',
        } }, { sourceReference: 'urn:uuid:older-condition', resource: {
          id: 'older-condition', resourceType: 'Condition', code: { text: '关联的既往疾病' },
          encounter: { reference: 'Encounter/older-encounter' },
        } }],
      })
    }
    if (url.pathname === `/api/sim/v1/synthetic-cases/${caseId}/history/detail`) {
      const sourceReference = url.searchParams.get('sourceReference')
      if (sourceReference !== 'urn:uuid:prior-condition') {
        return Response.json({ error: { code: 'CASE_NOT_FOUND', message: 'Not found' } }, { status: 404 })
      }
      return Response.json({
        caseId,
        resource: {
          code: { coding: [{ code: '386661006', display: '发热', system: 'http://snomed.info/sct' }] },
          id: 'prior-condition',
          resourceType: 'Condition',
        },
        sourceKind: 'synthea-r4-external',
        sourceReference,
      })
    }
    if (url.pathname === `/api/sim/v1/synthetic-cases/${caseId}/patient-persona-jobs`) {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({})
      return Response.json(commandResponse({
        caseId,
        createdAt: '2026-08-30T08:00:00+08:00',
        error: null,
        finishedAt: null,
        jobId: 'patient-brief-job-001',
        resultRevision: null,
        startedAt: null,
        status: 'queued',
        updatedAt: '2026-08-30T08:00:00+08:00',
        workspaceId: 'workspace-demo',
      }))
    }
    if (url.pathname === '/api/sim/v1/patient-persona-jobs/patient-brief-job-001') {
      await new Promise(resolve => setTimeout(resolve, options.briefJobDelayMs ?? 0))
      briefJobReads += 1
      const failed = options.briefJobFails === true
      const succeeded = !failed && briefJobReads > 1
      if (succeeded) briefGenerated = true
      return Response.json({
        caseId,
        createdAt: '2026-08-30T08:00:00+08:00',
        error: failed ? { code: 'BRIEF_GENERATION_FAILED', message: '患者档案服务暂时不可用' } : null,
        finishedAt: failed || succeeded ? '2026-08-30T08:00:01+08:00' : null,
        jobId: 'patient-brief-job-001',
        resultRevision: succeeded ? 1 : null,
        startedAt: '2026-08-30T08:00:00+08:00',
        status: failed ? 'failed' : succeeded ? 'succeeded' : 'running',
        updatedAt: failed || succeeded ? '2026-08-30T08:00:01+08:00' : '2026-08-30T08:00:00+08:00',
        workspaceId: 'workspace-demo',
      })
    }
    if (url.pathname === `/api/sim/v1/synthetic-cases/${caseId}/patient-persona-revisions`) {
      return Response.json({
        activeRevision: briefGenerated ? 1 : null,
        items: briefGenerated ? [{
          caseId,
          content: {
            chiefComplaint: '反复头晕一周',
            knownHistorySummary: '既往有高血压病史。',
            openingStatement: '医生您好，我最近总是头晕。',
            symptomTopics: [{
              answerPoints: ['一周前开始。'],
              id: 'dizziness-onset',
              name: '头晕经过',
            }],
          },
          createdAt: '2026-08-30T08:00:01+08:00',
          inputHash: 'a'.repeat(64),
          model: 'fake-brief-model',
          outputHash: 'b'.repeat(64),
          promptHash: 'c'.repeat(64),
          promptVersion: 'patient-persona-v1',
          revision: 1,
          workspaceId: 'workspace-demo',
        }] : [],
      })
    }
    if (url.pathname === `/api/his/v1/synthetic-cases/${caseId}/actions/start-outpatient-visit`) {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({
        activeBriefRevision: 1,
        departmentId: 'department-general-medicine',
        expectedCaseRevision: 2,
        locationId: 'location-outpatient',
        visitDate: '2026-08-24',
        visitTypeId: 'visit-type-general',
      })
      caseStarted = true
      options.onCaseStart?.()
      return Response.json(commandResponse({
        encounterId: 'encounter-case-001',
        outpatientCaseId: 'outpatient-case-001',
        patientId: 'patient-case-001',
        queueTaskId: 'task-case-001',
        registrationId: 'registration-case-001',
        status: 'awaiting-triage',
        syntheticCaseId: caseId,
      }))
    }
    if (
      url.pathname === `/api/sim/v1/synthetic-cases/${caseId}/history`
      || url.pathname === `/api/sim/v1/synthetic-cases/${secondCaseId}/history`
    ) {
      return Response.json({
        items: [{
          businessDate: '2026-07-01',
          items: [{
            clinicalDate: '2026-07-01T08:00:00+08:00',
            resourceType: 'Condition',
            sourceReference: 'urn:uuid:prior-condition',
            title: '发热',
          }, {
            clinicalDate: '2026-07-01T08:10:00+08:00',
            resourceType: 'Observation',
            sourceReference: 'urn:uuid:prior-observation',
            title: '体温',
          }],
        }],
        page: 1,
        pageSize: 20,
        total: 1,
      })
    }
    if (url.pathname === `/api/sim/v1/synthetic-patients/${profile.profileId}` && init?.method === 'PUT') {
      if (options.profileUpdateConflict === true) {
        return Response.json({
          error: {
            code: 'PROFILE_VERSION_CONFLICT',
            message: '该合成患者档案已被其他管理员修改。',
          },
        }, { status: 409 })
      }
      const body = JSON.parse(String(init.body)) as { expectedRevision: number; input: typeof profile.identity }
      profile = { ...profile, identity: body.input, revision: body.expectedRevision + 1 }
      return Response.json(commandResponse(publicProfile()))
    }
    if (url.pathname === `/api/sim/v1/synthetic-patients/${profile.profileId}`) {
      return Response.json(publicProfile())
    }
    if (url.pathname === `/api/sim/v1/synthetic-patients/${secondProfileId}`) {
      return Response.json(secondPublicProfile())
    }
    if (url.pathname === '/api/his/v1/catalogs/registration') {
      return Response.json({
        departments: [{ id: 'department-general-medicine', nameEn: 'General Medicine', nameZh: '全科医学科', version: 1 }],
        locations: [{ id: 'location-outpatient', nameEn: 'Outpatient', nameZh: '门诊一层', version: 1 }],
        virtualDate: '2026-08-24',
        visitTypes: [{ id: 'visit-type-general', nameEn: 'General', nameZh: '普通门诊', priceFen: 1000, version: 1 }],
      })
    }
    if (url.pathname === '/api/sim/v1/scenario-generation-jobs' && init?.method === 'POST') {
      options.onGenerate?.(JSON.parse(String(init.body)) as ScenarioGenerationRequest)
      return Response.json(commandResponse({
        caseIds: [],
        createdAt: '2026-08-26T09:00:00+08:00',
        error: null,
        finishedAt: null,
        jobId: 'scenario-generation-job-001',
        profileIds: [],
        request: {
          modules: ['fever'],
          name: '发热门诊样本',
          population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
          providerId: 'synthea',
          seeds: { clinical: 7331, population: 4242 },
          timeRange: { end: '2026-08-01', start: '2020-01-01' },
          timeZone: 'Asia/Shanghai',
        },
        startedAt: null,
        status: 'queued',
        updatedAt: '2026-08-26T09:00:00+08:00',
        workspaceId: 'workspace-demo',
      }))
    }
    if (url.pathname === '/api/sim/v1/scenario-generation-jobs/scenario-generation-job-001') {
      await new Promise(resolve => setTimeout(resolve, options.generationJobDelayMs ?? 0))
      jobReads += 1
      const failed = options.generationJobFails === true
      const succeeded = !failed && jobReads > 1
      if (succeeded) generated = true
      return Response.json({
        caseIds: succeeded ? [caseId] : [],
        createdAt: '2026-08-26T09:00:00+08:00',
        error: failed ? options.generationJobError ?? { code: 'PROVIDER_FAILED', message: 'Synthea 服务暂时不可用' } : null,
        finishedAt: failed || succeeded ? '2026-08-26T09:00:02+08:00' : null,
        jobId: 'scenario-generation-job-001',
        profileIds: succeeded ? [profile.profileId] : [],
        request: {
          modules: ['fever'],
          name: '发热门诊样本',
          population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
          providerId: 'synthea',
          seeds: { clinical: 7331, population: 4242 },
          timeRange: { end: '2026-08-01', start: '2020-01-01' },
          timeZone: 'Asia/Shanghai',
        },
        startedAt: '2026-08-26T09:00:01+08:00',
        status: failed ? 'failed' : succeeded ? 'succeeded' : 'running',
        updatedAt: failed || succeeded ? '2026-08-26T09:00:02+08:00' : '2026-08-26T09:00:01+08:00',
        warning: succeeded ? options.generationJobWarning ?? null : null,
        workspaceId: 'workspace-demo',
      })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }))
}

export function stubEmptyRegistrarWorkspace() {
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/auth/context') return Response.json(registrarSession)
    if (path === '/api/his/v1/catalogs/registration') {
      return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
    }
    if (path === '/api/his/v1/registration/synthetic-cases') {
      return Response.json({ items: [], ...pagination(0) })
    }
    if (path === '/api/his/v1/registrations') {
      return Response.json({ items: [], ...pagination(0) })
    }
    throw new Error(`Unexpected request: ${path}`)
  }))
}

export function stubEmptyDoctorWorkspace() {
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/auth/context') return Response.json(doctorSession)
    if (path === '/api/his/v1/catalogs/clinical') {
      return Response.json({
        laboratory: [],
        medications: [],
        prescriptionConclusionSupported: true,
      })
    }
    if (path === '/api/his/v1/doctor/queue') {
      return Response.json({ items: [], ...pagination(0) })
    }
    throw new Error(`Unexpected request: ${path}`)
  }))
}

export function stubLaboratoryReportPolling(reportingSupported: boolean) {
  let reportReady = false
  let detailRequests = 0
  const patient = {
    birthDate: '1988-03-16',
    gender: 'female',
    id: 'patient-virtual-1',
    identifier: 'CM-SYN-VP-001',
    name: '合成候选患者林晓',
    synthetic: true,
    versionId: '1',
  }
  const report = {
    conclusion: 'C 反应蛋白升高。',
    diagnosticReportId: 'diagnostic-report-crp-1',
    diagnosticReportVersion: '1',
    issuedAt: '2026-08-24T09:00:00+08:00',
    revisionNumber: 1,
    results: [{
      code: '1988-5',
      display: 'C 反应蛋白',
      interpretation: 'high',
      observationId: 'observation-crp-1',
      referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
      unit: {
        code: 'mg/L',
        display: 'mg/L',
        system: 'http://unitsofmeasure.org',
      },
      value: 18.6,
    }],
    specimenId: 'specimen-crp-1',
    status: 'final',
  }
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
    if (url.pathname === '/api/his/v1/catalogs/clinical') {
      return Response.json({
        laboratory: [{
          allowedIndicationCodes: ['fever'],
          contraindicatedAllergyCodes: [],
          id: 'lab-crp',
          nameEn: 'C-reactive protein',
          nameZh: 'C 反应蛋白',
          priceFen: 4300,
          version: 1,
        }],
        medications: [],
        prescriptionConclusionSupported: true,
      })
    }
    if (url.pathname === '/api/his/v1/doctor/queue') {
      return Response.json({
        items: [{
          registrationNumber: null,
          caseId: 'case-virtual-1',
          encounterId: 'encounter-virtual-1',
          encounterVersion: '1',
          patient,
          presentation: virtualPatientPresentation,
          status: 'first-visit',
          taskId: 'task-doctor-virtual-1',
          taskVersion: '1',
        }],
        ...pagination(1),
      })
    }
    if (url.pathname === '/api/his/v1/doctor/cases/case-virtual-1') {
      detailRequests += 1
      return Response.json({
        registrationNumber: null,
        allergies: [],
        caseId: 'case-virtual-1',
        consultation: { turns: [], version: 1 },
        encounter: { id: 'encounter-virtual-1', status: 'in-progress', versionId: '1' },
        laboratoryRequests: {
          draftVersion: 0,
          reportingSupported,
          requests: [{
            catalogItemId: 'lab-crp',
            id: 'laboratory-request-crp-1',
            indicationCode: 'fever',
            previousReports: [],
            ...(reportReady ? { report } : {}),
            serviceRequestId: 'service-request-crp-1',
            serviceRequestVersion: reportReady ? '2' : '1',
            status: reportReady ? 'reported' : 'in-progress',
            taskId: 'task-crp-1',
            taskVersion: reportReady ? '4' : '3',
            version: reportReady ? 4 : 3,
          }],
        },
        patient,
        presentation: virtualPatientPresentation,
        priorFacts: [],
        status: 'first-visit',
        taskId: 'task-doctor-virtual-1',
        taskVersion: '1',
      })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }))
  return {
    detailRequestCount: () => detailRequests,
    makeReportReady: () => {
      reportReady = true
    },
  }
}

export function stubDoctorCompletedCaseLibrary(options: {
  activeDetail?: DoctorCaseDetail
  detail?: DoctorCompletedCaseDetail
  list: DoctorCompletedCaseList
  onListRequest?: (url: URL) => void
  onRequest?: (
    url: URL,
    init?: RequestInit,
  ) => Promise<Response | undefined> | Response | undefined
  session?: SessionContext
}) {
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/auth/context') return Response.json(options.session ?? doctorSession)
    const response = await options.onRequest?.(url, init)
    if (response !== undefined) return response
    if (url.pathname === '/api/his/v1/doctor/queue') {
      return Response.json({ items: [], ...pagination(0) })
    }
    if (url.pathname === '/api/his/v1/catalogs/clinical') {
      return Response.json({
        diagnoses: [{
          code: 'J10.1',
          id: 'diagnosis-influenza-a',
          nameEn: 'Influenza with other respiratory manifestations',
          nameZh: '流感伴其他呼吸道表现',
          system: 'http://hl7.org/fhir/sid/icd-10',
          version: 1,
        }],
        laboratory: [],
        medications: [],
        prescriptionConclusionSupported: true,
      })
    }
    if (url.pathname === '/api/his/v1/doctor/completed-cases') {
      options.onListRequest?.(url)
      return Response.json(options.list)
    }
    if (
      options.detail !== undefined
      && url.pathname === `/api/his/v1/doctor/completed-cases/${options.detail.caseId}`
    ) {
      return Response.json(options.detail)
    }
    if (
      options.activeDetail !== undefined
      && url.pathname === `/api/his/v1/doctor/cases/${options.activeDetail.caseId}`
    ) {
      return Response.json(options.activeDetail)
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }))
}

export function stubRecordingWorkspace(action: 'activate' | 'pause' | 'resume' | 'backfill' | 'retry', additionalCase = false) {
  const initialVersion = action === 'backfill' || action === 'activate' ? 0 : 2
  let caseStatus: DoctorCaseDetail['status'] = 'first-visit'
  let recording: NonNullable<DoctorCaseDetail['consultationRecording']> = {
    hasSavedDraft: true, failures: [], version: initialVersion, paused: action === 'resume', processedCount: 0,
    remainingCount: action === 'pause' ? 0 : 1, failedCount: action === 'retry' ? 1 : 0,
    status: action === 'activate' ? 'idle' : action === 'pause' ? 'updated' : action === 'resume' ? 'paused' : action === 'retry' ? 'failed' : 'backfill',
    additions: [],
  }
  let readFailure: number | undefined
  let failedReads = 0
  let readInterceptor: ((response: Response, signal: AbortSignal | null | undefined) => Promise<Response>) | undefined
  let controlInterceptor: ((response: Response) => Promise<Response>) | undefined
  let signingInterceptor: ((action: 'preview' | 'cancel', response: Response) => Promise<Response>) | undefined
  const cancellations: string[] = []
  const cancellationReceipts = new Map<string, string>()
  let document: ClinicalDocumentContent = { ...structuredClinicalDocument }
  let draftVersion = 1
  const savedDocuments: ClinicalDocumentContent[] = []
  const savedDraftInputs: Array<ReturnType<typeof saveClinicalDocumentDraftRequestSchema.parse>['input']> = []
  const controls: Array<{ action: string; expectedRecordingVersion: number }> = []
  let turns: NonNullable<DoctorCaseDetail['consultation']>['turns'] = []
  const patient = { birthDate: '1988-03-16', gender: 'female', id: 'patient-recording',
    identifier: 'CM-SYN-RECORDING', name: '合成病史患者', synthetic: true, versionId: '1' }
  const detail = () => ({
    registrationNumber: null,
    allergies: [], caseId: 'case-recording', consultation: { turns, version: 1 },
    consultationRecording: action === 'activate' && recording.version === 0 ? undefined : recording,
    clinicalDocument: { draft: { ...document, version: draftVersion, updatedAt: '2026-10-08T09:00:00+08:00' }, signed: [] },
    encounter: { id: 'encounter-recording', status: 'in-progress', versionId: '1' },
    patient, presentation: doctorPresentation, priorFacts: [], status: caseStatus,
    taskId: 'task-recording', taskVersion: '1',
  })
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/auth/context') return Response.json(doctorSession)
    if (path === '/api/his/v1/catalogs/clinical') return Response.json({ diagnoses: [], laboratory: [], medications: [],
      prescriptionConclusionSupported: true })
    if (path === '/api/his/v1/doctor/queue') return Response.json({
      items: [{ registrationNumber: null, caseId: 'case-recording', encounterId: 'encounter-recording', encounterVersion: '1',
        patient, presentation: doctorPresentation, status: caseStatus, taskId: 'task-recording', taskVersion: '1' },
        ...(additionalCase ? [{ registrationNumber: null, caseId: 'case-other', encounterId: 'encounter-other', encounterVersion: '1',
          patient: { ...patient, id: 'patient-other', name: '合成其他患者' }, presentation: doctorPresentation,
          status: 'first-visit', taskId: 'task-other', taskVersion: '1' }] : [])],
      ...pagination(additionalCase ? 2 : 1),
    })
    if (path === '/api/his/v1/doctor/cases/case-other') return Response.json({ ...detail(), caseId: 'case-other',
      patient: { ...patient, id: 'patient-other', name: '合成其他患者' },
      encounter: { id: 'encounter-other', status: 'in-progress', versionId: '1' }, consultationRecording: undefined,
      taskId: 'task-other' })
    if (path === '/api/his/v1/encounters/encounter-other/completion') return Response.json(completionPreview('encounter-other'))
    if (path === '/api/his/v1/doctor/cases/case-recording') {
      if (readInterceptor !== undefined) {
        const intercept = readInterceptor
        readInterceptor = undefined
        return intercept(Response.json(detail()), init?.signal)
      }
      if (readFailure !== undefined) {
        failedReads += 1
        return Response.json({ error: { code: readFailure === 403 ? 'ROLE_NOT_ALLOWED' : 'SERVICE_UNAVAILABLE',
          message: 'Synthetic read failure' } }, { status: readFailure })
      }
      return Response.json(detail())
    }
    if (path === '/api/his/v1/encounters/encounter-recording/clinical-document/draft') {
      const request = saveClinicalDocumentDraftRequestSchema.parse(JSON.parse(String(init?.body)))
      savedDraftInputs.push(request.input)
      expect(request.expectedVersions).toEqual({ 'Encounter/encounter-recording': '1' })
      expect(request.input.expectedDraftVersion).toBe(draftVersion)
      document = request.input.document
      savedDocuments.push(document)
      draftVersion += 1
      recording = { ...recording, hasSavedDraft: true }
      return Response.json(commandResponse({ caseId: 'case-recording', draftVersion }))
    }
    if (path === '/api/his/v1/encounters/encounter-recording/completion') {
      return Response.json(completionPreview('encounter-recording'))
    }
    if (path === '/api/his/v1/encounters/encounter-recording/actions/start-first-visit') {
      caseStatus = 'first-visit'
      return Response.json(commandResponse({ encounterVersion: '1', status: caseStatus, taskVersion: '1' }))
    }
    if (path === '/api/his/v1/encounters/encounter-recording/clinical-document/actions/preview-sign') {
      const previewId = 'sign-recording-preview'
      const expiresAt = new Date(Date.now() + 300_000).toISOString()
      recording = { ...recording, signingPreparation: { active: true, expiresAt, previewId } }
      const response = Response.json(commandResponse({ previewId, expiresAt,
        document: { content: document, version: draftVersion }, commitToken: 'synthetic-sign-commit-token' }))
      return signingInterceptor === undefined ? response : signingInterceptor('preview', response)
    }
    if (path === '/api/his/v1/encounters/encounter-recording/clinical-document/actions/cancel-sign') {
      const request = cancelClinicalDocumentSignRequestSchema.parse(JSON.parse(String(init?.body)))
      cancellations.push(request.input.previewId)
      const key = new Headers(init?.headers).get('idempotency-key')!
      if (cancellationReceipts.get(key) !== request.input.previewId) {
        if (recording.signingPreparation?.previewId !== request.input.previewId) {
          return Response.json({ error: { code: 'WORKFLOW_CONFLICT',
            message: 'The signing preparation is no longer available' } }, { status: 409 })
        }
        const { signingPreparation: _preparation, ...remaining } = recording
        recording = remaining
        cancellationReceipts.set(key, request.input.previewId)
      }
      const response = Response.json(commandResponse({ previewId: request.input.previewId }))
      return signingInterceptor === undefined ? response : signingInterceptor('cancel', response)
    }
    throw new Error(`Unexpected request: ${path}`)
  }))
  return {
    controls, initialVersion, savedDocuments, savedDraftInputs, cancellations,
    setCaseStatus: (status: DoctorCaseDetail['status']) => { caseStatus = status },
    recordAddition: (text: string) => {
      document = { ...document, historyOfPresentIllness: `${document.historyOfPresentIllness}\n${text}` }
      draftVersion += 1
      recording = { ...recording, status: 'updated', additions: [...recording.additions, {
        id: 'recorded-append', field: 'historyOfPresentIllness', sourceTurnId: 'patient-turn-append',
        quote: '夜间也会头晕。', relation: 'addition', status: 'applied',
        ownership: 'automatic', currentText: text,
      }] }
    },
    interceptSigning: (intercept: NonNullable<typeof signingInterceptor>) => { signingInterceptor = intercept },
    interceptControl: (intercept: NonNullable<typeof controlInterceptor>) => { controlInterceptor = intercept },
    updateRecording: (facts: Partial<NonNullable<DoctorCaseDetail['consultationRecording']>>) => { recording = { ...recording, ...facts } },
    updateDraft: (content: ClinicalDocumentContent) => { document = content; draftVersion += 1 },
    addHistoricalTurn: () => { turns = [{ id: 'legacy-patient-turn', kind: 'text', messageText: '头晕三天。',
      actorId: null, practitionerId: null, personaRevision: 1, recordedAt: '2026-10-08T09:00:00+08:00',
      reportReference: null, sequence: 1, source: 'patient-agent', speaker: 'patient' }] },
    failedReads: () => failedReads,
    interceptNextRead: (intercept: NonNullable<typeof readInterceptor>) => { readInterceptor = intercept },
    failReads: (status: number | undefined) => { readFailure = status },
    finish: () => { readFailure = undefined; recording = { ...recording, status: 'updated', processedCount: 1, remainingCount: 0 } },
  }
}

export async function openRoleWorkspaceTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  await screen.findByRole('tablist', { name: /^(工作分区|Work sections)$/ })
  const tab = screen.queryByRole('tab', { name })
  if (tab !== null) {
    await user.click(tab)
    return
  }
  await user.click(screen.getByRole('button', { name: /^(更多|More)$/ }))
  await user.click(within(await screen.findByRole('menu')).getByText(name, { exact: true }))
}

export async function openRoleConsultationWindow(user: ReturnType<typeof userEvent.setup>) {
  const existing = screen.queryByRole('region', { name: /^(问诊记录|Consultation)$/ })
  if (existing !== null) return existing
  const expandButton = await screen.findByRole('button', { name: /^(展开问诊记录|Expand consultation)$/ })
  await user.click(expandButton)
  return screen.findByRole('region', { name: /^(问诊记录|Consultation)$/ })
}

export function registerRoleWorkspaceDomHooks() {
  beforeEach(() => {
    resetFloatingConsultationView()
    localStorage.clear()
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
    vi.stubGlobal('matchMedia', vi.fn((query: string) => createMediaQueryList(query)))
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    vi.stubGlobal('scrollTo', vi.fn())
  })

  afterEach(() => {
    cleanup()
    sessionStorage.clear()
    vi.unstubAllGlobals()
  })
}
