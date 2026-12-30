import { act, cleanup, screen, within } from '@testing-library/react'
import { editClinicalChangesetRequestSchema, parseChangesetFieldPath, validateChangesetGroupPayload } from '@clinmesh/contracts/clinical-proposal'
import type {
  ChangesetSignGroupOutcome,
  ClinicalChangesetGroupKind,
  ClinicalChangesetGroupView,
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetSignPreviewResult,
  ClinicalChangesetView,
  EditClinicalChangesetInput,
  PreviewClinicalChangesetSignInput,
  SignClinicalChangesetInput,
} from '@clinmesh/contracts/clinical-proposal'
import type {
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
import { coreEncounterCompletionItemCodeSchema } from '@clinmesh/contracts/his'
import {
  CAPABILITY_PORT_KEYS,
  DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  DEPLOYMENT_POLICY_KEYS,
  DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  DEFAULT_REFERENCE_DATA_LEVEL,
  type CapabilityMatrixResponse,
} from '@clinmesh/contracts/runtime-assembly'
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
    practitionerName: '管理员',
  }, {
    code: 'registrar',
    id: 'practitioner-role-registrar',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerName: '挂号员',
  }],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-administrator',
    name: '管理员',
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
    practitionerName: '挂号员',
  }],
  user: {
    email: 'registrar@demo.clinmesh.local',
    id: 'user-registrar',
    name: '挂号员',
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
    practitionerName: '分诊护士',
  }],
  user: {
    email: 'triage@demo.clinmesh.local',
    id: 'user-triage-nurse',
    name: '分诊护士',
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
    practitionerName: '门诊医生',
  }],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-outpatient-doctor',
    name: '门诊医生',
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
    practitionerName: '收费员',
  }],
  user: {
    email: 'cashier@demo.clinmesh.local',
    id: 'user-cashier',
    name: '收费员',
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
    practitionerName: '药师',
  }],
  user: {
    email: 'pharmacist@demo.clinmesh.local',
    id: 'user-pharmacist',
    name: '药师',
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

/** 合法完诊预览：包含基础七项；completeCodes 命中的项记为已完成。 */
export function completionPreview(encounterId: string, completeCodes: string[] = []) {
  return {
    canComplete: false, encounterId, encounterVersion: '1',
    items: coreEncounterCompletionItemCodeSchema.options.map(code => ({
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
        system: 'http://hl7.org/fhir/sid/icd-10',
      }],
      id: 'diagnosis-confirmation-prerequisite-1',
      provenanceId: 'provenance-diagnosis-prerequisite-1',
      revisionNumber: 1,
    },
    draftVersion: 2,
  },
}

const defaultSandboxCapabilities: CapabilityMatrixResponse = {
  items: CAPABILITY_PORT_KEYS.map(portKey => ({
    portKey,
    provider: 'internal',
    accessLevel: 'full-internal',
    readOnly: false,
    sourceLabelZh: DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH,
  })),
  plugins: [
    { moduleId: 'drg-cn', enabled: true },
    { moduleId: 'remote-distribution', enabled: false },
    { moduleId: 'voice', enabled: true },
    { moduleId: 'fhir-interop', enabled: true },
    { moduleId: 'collaboration-canvas', enabled: false },
    { moduleId: 'imaging-viewer', enabled: true },
    { moduleId: 'lakehouse', enabled: false },
    { moduleId: 'agent-mirage', enabled: false },
  ],
  deploymentPolicy: DEPLOYMENT_POLICY_KEYS.map(item => ({ item, allowed: true })),
  launchSignature: 'disabled',
  referenceDataLevel: DEFAULT_REFERENCE_DATA_LEVEL,
  guidelineVerificationLevel: DEFAULT_GUIDELINE_VERIFICATION_LEVEL,
  agentWriteApproval: [],
}

export function documentQualityFetch(implementation: typeof fetch) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      'http://localhost',
    )
    if (url.pathname === '/api/assembly/v1/capabilities') {
      return Response.json(defaultSandboxCapabilities)
    }
    try {
      return await implementation(input, init)
    } catch (error) {
      if (
        (init?.method === undefined || init.method === 'GET')
        && url.pathname === '/api/his/v1/clinical-changesets'
      ) {
        return Response.json({
          subjectKind: url.searchParams.get('subjectKind') ?? 'outpatient',
          subjectId: url.searchParams.get('subjectId') ?? 'unknown',
          changeset: null,
        })
      }
      if (
        (init?.method === undefined || init.method === 'GET')
        && url.pathname === '/api/his/v1/agent-actions/proposals'
      ) {
        return Response.json({ items: [], total: 0 })
      }
      if (
        (init?.method === undefined || init.method === 'GET')
        && error instanceof Error
        && error.message.startsWith('Unexpected request:')
      ) {
        if (url.pathname === '/api/his/v1/longitudinal/closures') {
          return Response.json({ closures: [] })
        }
        if (url.pathname === '/api/his/v1/clinical-changesets/my-items') {
          return Response.json({ items: [] })
        }
        if (url.pathname === '/api/his/v1/workspace/events') {
          return new Response(null, { status: 404 })
        }
        if (url.pathname === '/api/his/v1/doctor/completed-cases') {
          return Response.json({ items: [], ...pagination(0) })
        }
        const diseasePackMatch = /^\/api\/his\/v1\/outpatient\/cases\/([^/]+)\/disease-packs$/.exec(url.pathname)
        if (diseasePackMatch?.[1] !== undefined) {
          return Response.json({
            evaluatedAt: '2026-08-24T09:00:00+08:00',
            packs: [],
            subjectId: decodeURIComponent(diseasePackMatch[1]),
            subjectKind: 'outpatient',
          })
        }
        const encounterReviewMatch = /^\/api\/his\/v1\/doctor\/cases\/([^/]+)\/encounter-review$/.exec(url.pathname)
        if (encounterReviewMatch?.[1] !== undefined) {
          const caseId = decodeURIComponent(encounterReviewMatch[1])
          return Response.json({
            caseId,
            encounterId: `encounter-${caseId}`,
            patientName: '合成患者',
            paused: false,
            activeTriggerStatus: 'idle',
            timeline: [],
            recordChanges: [],
            agentWorkLog: [],
            adviceHistory: [],
          })
        }
        if (url.pathname === '/api/voice/config') {
          return Response.json({
            sttProvider: 'web-speech',
            ttsProvider: 'web-speech',
            sttAvailable: false,
            ttsAvailable: false,
            browserFallbackAllowed: true,
            ttsOptions: [],
            serverTokenConfigured: false,
            policyDisabled: false,
            defaultVoice: null,
            sampleRate: 16_000,
            voices: [],
          })
        }
      }
      throw error
    }
  })
}

const MOCK_CHANGESET_NOW = '2026-08-24T09:00:00+08:00'
const MOCK_DIGEST = 'a'.repeat(64)

export function createMockChangesetGroup(input: {
  readonly groupId?: string
  readonly groupKind: ClinicalChangesetGroupKind
  readonly investigationKind?: ClinicalChangesetInvestigationKind | null
  readonly payload?: Record<string, unknown>
  readonly createdSeq?: number
}): ClinicalChangesetGroupView {
  return {
    groupId: input.groupId ?? `grp-${input.groupKind}-${input.investigationKind ?? 'default'}-${input.createdSeq ?? 1}`,
    groupKind: input.groupKind,
    investigationKind: input.investigationKind ?? null,
    orderAction: null,
    stepNo: input.groupKind === 'clinical-note' ? 0 : input.groupKind === 'diagnosis-set' ? 1 : input.groupKind === 'investigation-batch' ? 2 : 3,
    createdSeq: input.createdSeq ?? 1,
    status: 'draft',
    payload: input.payload ?? {},
    lockedFieldPaths: [],
    agentDrafts: [],
    executionBinding: 'internal-command',
    executionIdempotencyKey: null,
    attemptActorId: null,
    attemptPractitionerRoleId: null,
    leaseVersion: 0,
    reconciliationState: null,
    supersededByGroupId: null,
    directiveReceipt: null,
    error: null,
    downstreamStatus: null,
    downstreamSource: null,
    downstreamReason: null,
    returnResolution: null,
    createdAt: MOCK_CHANGESET_NOW,
    updatedAt: MOCK_CHANGESET_NOW,
  }
}

export function createMockChangesetRouter(options: {
  readonly patientIdBySubject?: Readonly<Record<string, string>>
  readonly initialBySubject?: Readonly<Record<string, ClinicalChangesetGroupView[]>>
  readonly onEdit?: (input: EditClinicalChangesetInput, next: ClinicalChangesetView) => Promise<Response | undefined> | Response | undefined
  readonly onPreviewSign?: (input: PreviewClinicalChangesetSignInput, current: ClinicalChangesetView) => Promise<Response | undefined> | Response | undefined
  readonly onSign?: (input: SignClinicalChangesetInput, selectedGroups: readonly ClinicalChangesetGroupView[], current: ClinicalChangesetView) => Promise<Response | undefined> | Response | undefined
} = {}) {
  const bySubject = new Map<string, ClinicalChangesetView>()
  const patientIdFor = (subjectId: string) => options.patientIdBySubject?.[subjectId] ?? `patient-${subjectId}`
  const editHistory: EditClinicalChangesetInput[] = []
  const signHistory: SignClinicalChangesetInput[] = []

  for (const [subjectId, groups] of Object.entries(options.initialBySubject ?? {})) {
    bySubject.set(subjectId, {
      changesetId: `cs-${subjectId}`,
      patientId: patientIdFor(subjectId),
      subjectKind: 'outpatient',
      subjectId,
      rev: 1,
      status: 'open',
      attentionReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'actor-outpatient-doctor',
      closedReason: null,
      createdAt: MOCK_CHANGESET_NOW,
      updatedAt: MOCK_CHANGESET_NOW,
      closedAt: null,
      groups: groups.map(group => ({ ...group, payload: { ...group.payload } })),
    })
  }

  const getOrCreate = (subjectId: string): ClinicalChangesetView => {
    const existing = bySubject.get(subjectId)
    if (existing !== undefined) return existing
    return {
      changesetId: `cs-${subjectId}`,
      patientId: patientIdFor(subjectId),
      subjectKind: 'outpatient',
      subjectId,
      rev: 0,
      status: 'open',
      attentionReason: null,
      lastPreviewRev: null,
      lastPreviewAt: null,
      openedByActorId: 'actor-outpatient-doctor',
      closedReason: null,
      createdAt: MOCK_CHANGESET_NOW,
      updatedAt: MOCK_CHANGESET_NOW,
      closedAt: null,
      groups: [],
    }
  }

  const handle = async (url: URL, init?: RequestInit): Promise<Response | undefined> => {
    if (url.pathname === '/api/his/v1/agent-actions/proposals') {
      return Response.json({ items: [], total: 0 })
    }
    if (url.pathname === '/api/his/v1/clinical-changesets' && (init?.method === undefined || init.method === 'GET')) {
      const subjectKind = url.searchParams.get('subjectKind') ?? 'outpatient'
      const subjectId = url.searchParams.get('subjectId') ?? ''
      return Response.json({
        subjectKind,
        subjectId,
        changeset: bySubject.get(subjectId) ?? null,
      })
    }
    if (url.pathname === '/api/his/v1/clinical-changesets/actions/edit' && init?.method === 'POST') {
      const { input } = editClinicalChangesetRequestSchema.parse(JSON.parse(String(init.body)))
      editHistory.push(input)
      const current = getOrCreate(input.subjectId)
      if (input.expectedRev !== current.rev) {
        return Response.json({ error: { code: 'CHANGESET_REV_CONFLICT', message: '待签批变更已更新，请核对后重试' } }, { status: 409 })
      }
      let groups = current.groups.map(group => ({
        ...group,
        payload: { ...group.payload },
        lockedFieldPaths: [...group.lockedFieldPaths],
        agentDrafts: [...group.agentDrafts],
      }))

      for (const edit of input.edits) {
        const idx = groups.findIndex(g => (
          g.status === 'draft'
          && g.groupKind === edit.groupKind
          && (edit.investigationKind === undefined ? true : g.investigationKind === edit.investigationKind)
        ))
        if (edit.action === 'discard-group') {
          if (idx >= 0) groups = groups.filter((_, i) => i !== idx)
          continue
        }
        let group: ClinicalChangesetGroupView
        if (idx >= 0) {
          group = groups[idx]!
        } else {
          group = createMockChangesetGroup({
            groupKind: edit.groupKind,
            investigationKind: edit.investigationKind ?? null,
            createdSeq: groups.length + 1,
          })
          groups.push(group)
        }
        const payload = { ...group.payload }
        const locked = new Set(group.lockedFieldPaths)
        let drafts = [...group.agentDrafts]
        for (const op of edit.operations ?? []) {
          const path = group.groupKind === 'longitudinal-action' ? undefined : parseChangesetFieldPath(group.groupKind, op.fieldPath, { investigationKind: group.investigationKind, orderAction: group.orderAction })
          const leaf = op.fieldPath.includes('.') ? op.fieldPath.slice(op.fieldPath.indexOf('.') + 1) : op.fieldPath
          if ((op.kind === 'set' || op.kind === 'clear') && path?.kind === 'list-row-field') {
            const items = Array.isArray(payload.items) ? [...payload.items] : []
            payload.items = items.map((item: Record<string, unknown>) => {
              if (item.rowId !== path.rowId) return item
              const next = { ...item }
              if (op.kind === 'set') next[path.subField] = op.value
              else delete next[path.subField]
              return next
            })
            locked.add(op.fieldPath)
          } else if (op.kind === 'set') {
            payload[leaf] = op.value
            locked.add(op.fieldPath)
          } else if (op.kind === 'clear') {
            delete payload[leaf]
            locked.add(op.fieldPath)
          } else if (op.kind === 'upsert-row') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            const rowIdx = items.findIndex(item => item.rowId === op.rowId)
            if (rowIdx >= 0) items[rowIdx] = { ...op.value, rowId: op.rowId }
            else items.push({ ...op.value, rowId: op.rowId })
            payload.items = items
            locked.add(`${op.fieldPath}[${op.rowId}]`)
          } else if (op.kind === 'delete-row') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            payload.items = items.filter(item => item.rowId !== op.rowId)
          }
          if ('adoptedFromDraftId' in op && op.adoptedFromDraftId !== undefined) drafts = drafts.filter(draft => draft.draftId !== op.adoptedFromDraftId)
        }
        const validation = group.groupKind === 'longitudinal-action' ? undefined : validateChangesetGroupPayload(group.groupKind, payload, { investigationKind: group.investigationKind, orderAction: group.orderAction })
        if (validation?.success === false) return Response.json({ error: { code: 'CHANGESET_INVALID_FIELD_PATH', message: validation.issues.join('；') } }, { status: 400 })
        const nextGroup: ClinicalChangesetGroupView = {
          ...group,
          payload,
          lockedFieldPaths: [...locked],
          agentDrafts: drafts,
        }
        const updateIdx = groups.findIndex(item => item.groupId === group.groupId)
        if (updateIdx >= 0) groups[updateIdx] = nextGroup
      }

      const next: ClinicalChangesetView = {
        ...current,
        rev: current.rev + 1,
        groups,
      }
      const override = await options.onEdit?.(input, next)
      if (override !== undefined) return override
      bySubject.set(input.subjectId, next)
      return Response.json(commandResponse({
        changeset: next,
        importedLegacyGroupKinds: [],
        adoptedEntries: [],
      }))
    }
    if (url.pathname === '/api/his/v1/clinical-changesets/actions/preview-sign' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body)) as { input: PreviewClinicalChangesetSignInput }
      const input = parsed.input
      const current = bySubject.get(input.subjectId)
      if (current === undefined) {
        return Response.json({ error: { code: 'CHANGESET_NOT_FOUND', message: 'Changeset not found' } }, { status: 404 })
      }
      const override = await options.onPreviewSign?.(input, current)
      if (override !== undefined) return override
      const selectedGroups = current.groups.filter(g => input.selectedGroupIds.includes(g.groupId))
      const preview: ClinicalChangesetSignPreviewResult = {
        changesetId: current.changesetId,
        subjectKind: current.subjectKind,
        subjectId: current.subjectId,
        rev: current.rev,
        selectedGroupIds: input.selectedGroupIds,
        payloadDigest: MOCK_DIGEST,
        expectedVersions: input.expectedVersions ?? {},
        canSign: true,
        degraded: false,
        degradedMessage: null,
        requiresSummaryConfirmation: selectedGroups.length > 1,
        unadoptedAgentDraftCount: 0,
        checkedAt: MOCK_CHANGESET_NOW,
        groups: selectedGroups.map(group => ({
          groupId: group.groupId,
          groupKind: group.groupKind,
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
          stepNo: group.stepNo,
          executionBinding: 'internal-command',
          catalogOperationId: `mock.${group.groupKind}`,
          commandOperation: `mock.${group.groupKind}`,
          payloadSha256: MOCK_DIGEST,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: 0,
        })),
      }
      bySubject.set(input.subjectId, { ...current, lastPreview: preview, lastPreviewRev: preview.rev, lastPreviewAt: preview.checkedAt })
      return Response.json(preview)
    }
    if (url.pathname === '/api/his/v1/clinical-changesets/actions/sign' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body)) as { input: SignClinicalChangesetInput }
      const input = parsed.input
      signHistory.push(input)
      const current = bySubject.get(input.subjectId)
      if (current === undefined) {
        return Response.json({ error: { code: 'CHANGESET_NOT_FOUND', message: 'Changeset not found' } }, { status: 404 })
      }
      const selectedGroups = current.groups.filter(g => input.selectedGroupIds.includes(g.groupId))
      const override = await options.onSign?.(input, selectedGroups, current)
      if (override !== undefined) return override
      const remaining = current.groups.filter(g => !input.selectedGroupIds.includes(g.groupId))
      const next: ClinicalChangesetView = {
        ...current,
        rev: current.rev + 1,
        groups: remaining,
      }
      bySubject.set(input.subjectId, next)
      const outcomes: ChangesetSignGroupOutcome[] = selectedGroups.map(group => ({
        groupId: group.groupId,
        groupKind: group.groupKind,
        investigationKind: group.investigationKind,
        orderAction: group.orderAction,
        stepNo: group.stepNo,
        status: 'committed',
        executionBinding: 'internal-command',
        catalogOperationId: `mock.${group.groupKind}`,
        commandOperation: `mock.${group.groupKind}`,
        executionIdempotencyKey: `idem-${group.groupId}`,
        frozenPayloadSha256: MOCK_DIGEST,
        receipt: {},
        error: null,
      }))
      return Response.json(commandResponse({
        runId: `run-${next.rev}`,
        outcome: 'committed',
        changeset: next,
        groups: outcomes,
      }))
    }
    return undefined
  }

  return {
    editHistory,
    signHistory,
    getChangeset: (subjectId: string) => bySubject.get(subjectId) ?? null,
    setChangeset: (subjectId: string, next: ClinicalChangesetView | null) => {
      if (next === null) bySubject.delete(subjectId)
      else bySubject.set(subjectId, next)
    },
    handle,
  }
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
            message: '该患者档案已被其他管理员修改。',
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

export function stubDoctorDocumentWorkspace() {
  const patient = {
    birthDate: '1988-03-16',
    gender: 'female',
    id: 'patient-doc',
    identifier: 'CM-SYN-DOC',
    name: '合成病史患者',
    synthetic: true,
    versionId: '1',
  }
  const detail = () => ({
    registrationNumber: null,
    allergies: [],
    caseId: 'case-doc',
    consultation: { turns: [], version: 1 },
    clinicalDocument: { draft: { ...structuredClinicalDocument, version: 1, updatedAt: '2026-10-08T09:00:00+08:00' }, signed: [] },
    encounter: { id: 'encounter-doc', status: 'in-progress', versionId: '1' },
    patient,
    presentation: doctorPresentation,
    priorFacts: [],
    status: 'first-visit' as const,
    taskId: 'task-doc',
    taskVersion: '1',
  })
  vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/auth/context') return Response.json(doctorSession)
    if (path === '/api/his/v1/catalogs/clinical') return Response.json({
      diagnoses: [],
      laboratory: [],
      medications: [],
      prescriptionConclusionSupported: true,
    })
    if (path === '/api/his/v1/doctor/queue') return Response.json({
      items: [{
        registrationNumber: null,
        caseId: 'case-doc',
        encounterId: 'encounter-doc',
        encounterVersion: '1',
        patient,
        presentation: doctorPresentation,
        status: 'first-visit',
        taskId: 'task-doc',
        taskVersion: '1',
      }],
      ...pagination(1),
    })
    if (path === '/api/his/v1/doctor/cases/case-doc') return Response.json(detail())
    if (path === '/api/his/v1/encounters/encounter-doc/completion') return Response.json(completionPreview('encounter-doc'))
    throw new Error(`Unexpected request: ${path}`)
  }))
}

export async function waitForRoleWorkspace() {
  // The shell mounts before the selected role's lazy workspace can render its content.
  await screen.findByRole('navigation', { name: /^(应用顶层空间导航|Primary space navigation)$/ })
  await act(async () => { await vi.dynamicImportSettled() })
}

export async function openRoleWorkspaceTab(user: ReturnType<typeof userEvent.setup>, name: string) {
  const tablist = await screen.findByRole('tablist', { name: /^(工作分区|Work sections)$/ })
  const tab = within(tablist).queryByRole('tab', { name })
  if (tab !== null) {
    await user.click(tab)
  } else {
    await user.click(screen.getByRole('button', { name: /^(更多|More)$/ }))
    await user.click(within(await screen.findByRole('menu')).getByText(name, { exact: true }))
  }
  // A tab can be selected while its editor module is still loading.
  await act(async () => { await vi.dynamicImportSettled() })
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
