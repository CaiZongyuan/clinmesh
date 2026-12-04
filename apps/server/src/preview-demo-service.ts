import { randomUUID } from 'node:crypto'
import { doctorQueueSchema } from '@clinmesh/contracts/his'
import {
  isLegacyPatientPersonaContent,
  previewDemoResetResponseSchema,
  previewDemoStatusResponseSchema,
  type PreviewDemoCaseEntry,
  type PreviewDemoResetResponse,
  type PreviewDemoStatusResponse,
} from '@clinmesh/contracts/scenario'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { apiErrorBody, invalidInputResponse, requestCorrelationId } from './http/http-helpers.ts'
import type { ActorContext } from './kernel/index.ts'
import type { BillingPort } from './modules/billing/ports.ts'
import type { CaseSimulationPort } from './modules/case-simulation/ports.ts'
import type { CdsPort } from './modules/cds/ports.ts'
import type { DiagnosticsPort } from './modules/diagnostics/ports.ts'
import {
  IdentityError,
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
  type IdentityPort,
  type ResolvedSessionContext,
} from './modules/identity/index.ts'
import type { InpatientPort } from './modules/inpatient/ports.ts'
import type { OutpatientPort } from './modules/outpatient/ports.ts'
import type { PharmacyPort } from './modules/pharmacy/ports.ts'

export class PreviewDemoError extends Error {
  constructor(
    readonly code: 'PREVIEW_MODE_DISABLED' | 'PREVIEW_RESET_FORBIDDEN' | 'PREVIEW_BOOTSTRAP_FAILED',
    message: string,
    readonly status: 403 | 409 | 500,
  ) {
    super(message)
    this.name = 'PreviewDemoError'
  }
}

export interface PreviewDemoServiceDeps {
  readonly billing: BillingPort
  readonly caseSimulation: CaseSimulationPort
  readonly cds: CdsPort
  readonly diagnostics: DiagnosticsPort
  readonly dispatchPending: () => Promise<void>
  readonly inpatient: InpatientPort
  readonly now: () => Date
  readonly onResetPreviewOverrides?: () => void
  readonly outpatient: OutpatientPort
  readonly pharmacy: PharmacyPort
  readonly previewMode: boolean
  readonly workspaceId: string
}

const PREVIEW_CASE_SPECS = [
  {
    draftId: 'cardio-nstemi-chest-pain-v1',
    kind: 'outpatient' as const,
    departmentId: 'department-cardiology',
    locationId: 'location-clinic-cardio-3',
    roleId: 'practitioner-role-preview-cardio-opd',
    scenarioLabelZh: '心血管内科 · 急性胸痛急诊评估',
    triage: {
      acuityCode: 'level-2' as const,
      bloodPressure: { diastolicMmHg: 90, systolicMmHg: 148 },
      chiefComplaint: '间断胸骨后闷痛 6 小时，伴出汗与轻微气促。',
      oxygenSaturationPct: 97,
      pulseBpm: 96,
      respirationBpm: 19,
      temperatureC: 36.7,
      weightKg: 74,
    },
  },
  {
    draftId: 'renal-t2dm-htn-ckd4-control-v1',
    kind: 'outpatient' as const,
    departmentId: 'department-endocrinology',
    locationId: 'location-clinic-endo-2',
    roleId: 'practitioner-role-preview-endo-opd',
    scenarioLabelZh: '内分泌科 · 2型糖尿病合并 CKD 4 期用药红线',
    triage: {
      acuityCode: 'level-2' as const,
      bloodPressure: { diastolicMmHg: 86, systolicMmHg: 144 },
      chiefComplaint: '2型糖尿病合并慢性肾脏病复诊，评估降糖与肾功能安全。',
      oxygenSaturationPct: 96,
      pulseBpm: 84,
      respirationBpm: 18,
      temperatureC: 36.6,
      weightKg: 62,
    },
  },
  {
    draftId: 'fh-premature-cad-clue-v1',
    kind: 'outpatient' as const,
    departmentId: 'department-cardiology',
    locationId: 'location-clinic-cardio-3',
    roleId: 'practitioner-role-preview-cardio-opd',
    scenarioLabelZh: '心血管内科 · 早发冠心病伴多年度高 LDL-C 线索',
    triage: {
      acuityCode: 'level-2' as const,
      bloodPressure: { diastolicMmHg: 80, systolicMmHg: 128 },
      chiefComplaint: '快走及上坡时胸骨后紧缩感 3 周，多年外院血脂显著升高。',
      oxygenSaturationPct: 99,
      pulseBpm: 78,
      respirationBpm: 18,
      temperatureC: 36.6,
      weightKg: 72,
    },
  },
  {
    draftId: 'cardio-borderline-ffr-gdmt-v1',
    kind: 'inpatient' as const,
    departmentId: 'department-cardiology',
    locationId: 'ward-general',
    roleId: 'practitioner-role-preview-cardio-ward',
    scenarioLabelZh: '心内一病区 · 临界病变 FFR 阴性与同台 PCI 决策',
  },
] as const

const PREVIEW_CONSULTATION_QUESTION = '请问您这次胸口闷痛从什么时候开始？大概是什么性质的疼，有没有出汗、气促或向肩背放散？既往有哪些慢病或日常用药？'

export class PreviewDemoService {
  readonly #deps: PreviewDemoServiceDeps
  readonly #casesByEpoch = new Map<string, PreviewDemoCaseEntry[]>()
  #bootstrapPromise: Promise<readonly PreviewDemoCaseEntry[]> | undefined

  constructor(deps: PreviewDemoServiceDeps) {
    this.#deps = deps
  }

  get enabled(): boolean {
    return this.#deps.previewMode
  }

  async ensureBootstrapped(): Promise<readonly PreviewDemoCaseEntry[]> {
    if (!this.#deps.previewMode) return []
    if (this.#bootstrapPromise !== undefined) return this.#bootstrapPromise
    this.#bootstrapPromise = this.#bootstrapIfEmpty().finally(() => {
      this.#bootstrapPromise = undefined
    })
    return this.#bootstrapPromise
  }

  status(session: ResolvedSessionContext): PreviewDemoStatusResponse {
    this.#assertPreviewEnabled()
    const current = this.#deps.caseSimulation.currentScenario(session.actor)
    const cached = this.#casesByEpoch.get(`${current.workspaceId}:${current.epoch}`) ?? []
    return previewDemoStatusResponseSchema.parse({
      bootstrapped: cached.length > 0 || this.#hasExistingClinicalVisits(current.workspaceId, current.epoch, current.scenarioRunId),
      cases: cached,
      epoch: current.epoch,
      previewMode: true,
      scenarioRunId: current.scenarioRunId,
      workspaceId: current.workspaceId,
    })
  }

  async resetDemo(input: {
    readonly idempotencyKey: string
    readonly requestId: string
    readonly session: ResolvedSessionContext
  }): Promise<PreviewDemoResetResponse> {
    this.#assertPreviewEnabled()
    const { actor } = input.session
    const allowed = actor.roleCode === 'administrator'
      || actor.actorId === previewChiefPhysicianAccount.actorId
    if (!allowed) {
      throw new PreviewDemoError(
        'PREVIEW_RESET_FORBIDDEN',
        '仅演示主任医师或管理员可以重置 Preview 演示环境。',
        403,
      )
    }

    const current = this.#deps.caseSimulation.currentScenario(actor)
    const adminActor = this.#makeSeededActor(current.workspaceId, current.epoch, current.scenarioRunId, 'administrator')
    const resetResult = this.#deps.caseSimulation.resetScenario({
      clearPatientLibrary: true,
      context: adminActor,
      idempotencyKey: input.idempotencyKey,
      scenarioRunId: current.scenarioRunId,
    })

    // 同步清空 Preview 内存态治理覆盖（如模拟撤回指南状态）
    this.#deps.onResetPreviewOverrides?.()

    const next = resetResult.data
    const cacheKey = `${next.workspaceId}:${next.epoch}`
    let cases = this.#casesByEpoch.get(cacheKey)
    if (cases === undefined) {
      if (this.#hasExistingClinicalVisits(next.workspaceId, next.epoch, next.scenarioRunId)) {
        cases = []
      } else {
        cases = await this.#seedEpoch(next.workspaceId, next.epoch, next.scenarioRunId)
        this.#casesByEpoch.set(cacheKey, cases)
      }
    }

    return previewDemoResetResponseSchema.parse({
      cases,
      epoch: next.epoch,
      requestId: input.requestId,
      resetAt: this.#deps.now().toISOString(),
      scenarioRunId: next.scenarioRunId,
      workspaceId: next.workspaceId,
    })
  }

  #assertPreviewEnabled(): void {
    if (!this.#deps.previewMode) {
      throw new PreviewDemoError('PREVIEW_MODE_DISABLED', '当前服务未开启 Preview 演示模式。', 403)
    }
  }

  async #bootstrapIfEmpty(): Promise<readonly PreviewDemoCaseEntry[]> {
    const probeActor = this.#makeSeededActor(this.#deps.workspaceId, 'epoch-1', 'scenario-run-1', 'administrator')
    const current = this.#deps.caseSimulation.currentScenario(probeActor)
    const cacheKey = `${current.workspaceId}:${current.epoch}`
    const cached = this.#casesByEpoch.get(cacheKey)
    if (cached !== undefined && cached.length > 0) return cached
    if (this.#hasExistingClinicalVisits(current.workspaceId, current.epoch, current.scenarioRunId)) {
      return []
    }
    const seeded = await this.#seedEpoch(current.workspaceId, current.epoch, current.scenarioRunId)
    this.#casesByEpoch.set(cacheKey, seeded)
    return seeded
  }

  #hasExistingClinicalVisits(workspaceId: string, epoch: string, scenarioRunId: string): boolean {
    const legacyDoctor = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'outpatient-doctor')
    const inpatientDoctor = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'inpatient-doctor')
    const activeQueue = doctorQueueSchema.parse(this.#deps.outpatient.doctorQueue(legacyDoctor, 5, 1, 'active'))
    const waitingQueue = doctorQueueSchema.parse(this.#deps.outpatient.doctorQueue(legacyDoctor, 5, 1, 'waiting'))
    const admissions = this.#deps.inpatient.list(inpatientDoctor)
    return activeQueue.total > 0 || waitingQueue.total > 0 || admissions.items.length > 0
  }

  #makeSeededActor(
    workspaceId: string,
    epoch: string,
    scenarioRunId: string,
    roleCode: (typeof syntheticAccounts)[number]['roleCode'],
  ): ActorContext {
    const account = syntheticAccounts.find(item => item.roleCode === roleCode)!
    return {
      actorId: account.actorId,
      epoch,
      locationId: roleCode === 'inpatient-doctor' || roleCode === 'ward-nurse'
        ? 'ward-general'
        : `location-${roleCode}`,
      organizationId: roleCode === 'inpatient-doctor' || roleCode === 'ward-nurse'
        ? 'organization-inpatient-medicine'
        : 'organization-clinmesh',
      practitionerId: account.practitionerId,
      practitionerRoleId: `practitioner-role-${roleCode}`,
      roleCode,
      scenarioRunId,
      workspaceId,
    }
  }

  #makePreviewDoctorActor(
    workspaceId: string,
    epoch: string,
    scenarioRunId: string,
    roleId: (typeof previewChiefPhysicianRoles)[number]['roleId'],
  ): ActorContext {
    const role = previewChiefPhysicianRoles.find(item => item.roleId === roleId)!
    return {
      actorId: previewChiefPhysicianAccount.actorId,
      epoch,
      locationId: role.locationId,
      organizationId: role.organizationId,
      practitionerId: previewChiefPhysicianAccount.practitionerId,
      practitionerRoleId: role.roleId,
      roleCode: role.roleCode,
      scenarioRunId,
      workspaceId,
    }
  }

  async #seedEpoch(
    workspaceId: string,
    epoch: string,
    scenarioRunId: string,
  ): Promise<PreviewDemoCaseEntry[]> {
    const admin = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'administrator')
    const registrar = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'registrar')
    const triage = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'triage-nurse')
    const cashier = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'cashier')
    const wardNurse = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'ward-nurse')
    const cardioOpd = this.#makePreviewDoctorActor(workspaceId, epoch, scenarioRunId, 'practitioner-role-preview-cardio-opd')
    const endoOpd = this.#makePreviewDoctorActor(workspaceId, epoch, scenarioRunId, 'practitioner-role-preview-endo-opd')
    const cardioWard = this.#makePreviewDoctorActor(workspaceId, epoch, scenarioRunId, 'practitioner-role-preview-cardio-ward')

    // 1. 经真实命令准备 PCI 目录资产 + 两个作者编写专病病例包
    this.#deps.inpatient.preparePciData(admin, { expectedEpoch: epoch }, `preview-pci-${epoch}-${randomUUID()}`)
    const cardiorenalPack = this.#deps.caseSimulation.prepareAuthoredCasePack(
      admin,
      { expectedEpoch: epoch },
      `preview-cardiorenal-${epoch}-${randomUUID()}`,
    ).data
    const goldenPack = this.#deps.caseSimulation.prepareGoldenCasePack(
      admin,
      { expectedEpoch: epoch },
      `preview-golden-${epoch}-${randomUUID()}`,
    ).data

    const syntheticCaseIdByDraft = new Map<string, string>()
    for (const entry of [...cardiorenalPack.cases, ...goldenPack.cases]) {
      if (entry.case?.caseId) {
        syntheticCaseIdByDraft.set(entry.draftId, entry.case.caseId)
      }
    }

    const registrationCatalog = this.#deps.outpatient.registrationCatalog(registrar)
    const visitTypeId = registrationCatalog.visitTypes[0]?.id ?? 'visit-general'
    const visitDate = registrationCatalog.virtualDate
    const results: PreviewDemoCaseEntry[] = []

    // 2. 剧本① 陈志远（心血管内科门诊：胸痛已接诊并沉淀一轮问诊，待起草 12 字段病历与开急查）
    const chenSpec = PREVIEW_CASE_SPECS[0]
    const chenStarted = this.#startAndTriageOutpatient({
      admin,
      doctor: cardioOpd,
      draftId: chenSpec.draftId,
      departmentId: chenSpec.departmentId,
      locationId: chenSpec.locationId,
      syntheticCaseId: syntheticCaseIdByDraft.get(chenSpec.draftId)!,
      triage,
      triageVitals: chenSpec.triage,
      visitDate,
      visitTypeId,
    })
    this.#seedConsultationExchange(
      cardioOpd,
      chenStarted.outpatientCaseId,
      chenStarted.encounterId,
      chenStarted.doctorTaskId,
      chenStarted.doctorTaskVersion,
    )
    results.push({
      caseId: chenStarted.outpatientCaseId,
      departmentId: chenSpec.departmentId,
      draftId: chenSpec.draftId,
      encounterId: chenStarted.encounterId,
      kind: 'outpatient',
      patientId: chenStarted.patientId,
      patientName: chenStarted.patientName,
      roleId: chenSpec.roleId,
      scenarioLabelZh: chenSpec.scenarioLabelZh,
    })

    // 3. 剧本② 王淑芬（内分泌科门诊：已完成病历签名、诊断与肌酐检验回报 eGFR < 30，待演练用药红线与安全替代）
    const wangSpec = PREVIEW_CASE_SPECS[1]
    const wangStarted = this.#startAndTriageOutpatient({
      admin,
      doctor: endoOpd,
      draftId: wangSpec.draftId,
      departmentId: wangSpec.departmentId,
      locationId: wangSpec.locationId,
      syntheticCaseId: syntheticCaseIdByDraft.get(wangSpec.draftId)!,
      triage,
      triageVitals: wangSpec.triage,
      visitDate,
      visitTypeId,
    })
    await this.#prepareRenalRedLineOutpatient({
      caseId: wangStarted.outpatientCaseId,
      cashier,
      doctor: endoOpd,
      encounterId: wangStarted.encounterId,
    })
    results.push({
      caseId: wangStarted.outpatientCaseId,
      departmentId: wangSpec.departmentId,
      draftId: wangSpec.draftId,
      encounterId: wangStarted.encounterId,
      kind: 'outpatient',
      patientId: wangStarted.patientId,
      patientName: wangStarted.patientName,
      roleId: wangSpec.roleId,
      scenarioLabelZh: wangSpec.scenarioLabelZh,
    })

    // 4. 剧本③ 周明远（心血管内科门诊：携多年度外院 LDL-C 与家族史可见记录，就绪展示 FH 早筛线索与外院事实核实）
    const zhouMingyuanSpec = PREVIEW_CASE_SPECS[2]
    const zhouMingyuanStarted = this.#startAndTriageOutpatient({
      admin,
      doctor: cardioOpd,
      draftId: zhouMingyuanSpec.draftId,
      departmentId: zhouMingyuanSpec.departmentId,
      locationId: zhouMingyuanSpec.locationId,
      syntheticCaseId: syntheticCaseIdByDraft.get(zhouMingyuanSpec.draftId)!,
      triage,
      triageVitals: zhouMingyuanSpec.triage,
      visitDate,
      visitTypeId,
    })
    results.push({
      caseId: zhouMingyuanStarted.outpatientCaseId,
      departmentId: zhouMingyuanSpec.departmentId,
      draftId: zhouMingyuanSpec.draftId,
      encounterId: zhouMingyuanStarted.encounterId,
      kind: 'outpatient',
      patientId: zhouMingyuanStarted.patientId,
      patientName: zhouMingyuanStarted.patientName,
      roleId: zhouMingyuanSpec.roleId,
      scenarioLabelZh: zhouMingyuanSpec.scenarioLabelZh,
    })

    // 5. 剧本④ 周秀兰（心内一病区：入科分床、确诊冠心病、心动过缓体征与在用他汀、完成造影待同台决策且 FFR=0.86 已回报）
    const zhouXiulanSpec = PREVIEW_CASE_SPECS[3]
    const zhouXiulan = await this.#prepareInpatientBorderlineFfr({
      admin,
      doctor: cardioWard,
      epoch,
      registrar,
      syntheticCaseId: syntheticCaseIdByDraft.get(zhouXiulanSpec.draftId)!,
      wardNurse,
    })
    results.push({
      caseId: zhouXiulan.admissionId,
      departmentId: zhouXiulanSpec.departmentId,
      draftId: zhouXiulanSpec.draftId,
      encounterId: zhouXiulan.admissionId,
      kind: 'inpatient',
      patientId: zhouXiulan.patientId,
      patientName: zhouXiulan.patientName,
      roleId: zhouXiulanSpec.roleId,
      scenarioLabelZh: zhouXiulanSpec.scenarioLabelZh,
    })

    return results
  }

  #startAndTriageOutpatient(input: {
    readonly admin: ActorContext
    readonly departmentId: string
    readonly doctor: ActorContext
    readonly draftId: string
    readonly locationId: string
    readonly syntheticCaseId: string
    readonly triage: ActorContext
    readonly triageVitals: {
      readonly acuityCode: 'level-1' | 'level-2' | 'level-3' | 'level-4'
      readonly bloodPressure: { readonly diastolicMmHg: number; readonly systolicMmHg: number }
      readonly chiefComplaint?: string
      readonly oxygenSaturationPct: number
      readonly pulseBpm: number
      readonly respirationBpm: number
      readonly temperatureC: number
      readonly weightKg: number
    }
    readonly visitDate: string
    readonly visitTypeId: string
  }) {
    const syntheticCase = this.#deps.caseSimulation.getSyntheticCase(input.admin, input.syntheticCaseId)
    const started = this.#deps.caseSimulation.startOutpatientVisit({
      caseId: syntheticCase.caseId,
      context: input.admin,
      idempotencyKey: `preview-start-${input.draftId}-${randomUUID()}`,
      request: {
        activeBriefRevision: syntheticCase.activeBriefRevision!,
        departmentId: input.departmentId,
        expectedCaseRevision: syntheticCase.revision,
        locationId: input.locationId,
        visitDate: input.visitDate,
        visitTypeId: input.visitTypeId,
      },
    }).data

    const binding = this.#deps.outpatient.casePersonaBinding(input.doctor, started.outpatientCaseId)
    const chiefComplaint = input.triageVitals.chiefComplaint ?? binding?.content.chiefComplaint ?? '门诊初诊评估。'

    const triaged = this.#deps.outpatient.recordTriage({
      context: input.triage,
      encounterId: started.encounterId,
      expectedVersions: {
        [`Encounter/${started.encounterId}`]: '1',
        [`Task/${started.queueTaskId}`]: '1',
      },
      idempotencyKey: `preview-triage-${input.draftId}-${randomUUID()}`,
      triage: {
        ...input.triageVitals,
        chiefComplaint,
      },
    }).data

    const visitStarted = this.#deps.outpatient.startFirstVisit({
      context: input.doctor,
      encounterId: started.encounterId,
      expectedVersions: {
        [`Encounter/${started.encounterId}`]: triaged.encounterVersion,
        [`Task/${triaged.doctorTaskId}`]: '1',
      },
      idempotencyKey: `preview-visit-${input.draftId}-${randomUUID()}`,
    }).data

    const detail = this.#deps.outpatient.doctorCaseDetail(input.doctor, started.outpatientCaseId)
    return {
      doctorTaskId: triaged.doctorTaskId,
      doctorTaskVersion: visitStarted.taskVersion,
      encounterId: started.encounterId,
      outpatientCaseId: started.outpatientCaseId,
      patientId: detail.patient.id,
      patientName: detail.patient.name,
    }
  }

  #seedConsultationExchange(
    doctor: ActorContext,
    caseId: string,
    encounterId: string,
    doctorTaskId: string,
    doctorTaskVersion: string,
  ): void {
    const detail = this.#deps.outpatient.doctorCaseDetail(doctor, caseId)
    const binding = this.#deps.outpatient.casePersonaBinding(doctor, caseId)
    if (binding === undefined || isLegacyPatientPersonaContent(binding.content)) return

    const doctorTurn = this.#deps.outpatient.appendDoctorConsultationTurn({
      context: doctor,
      encounterId,
      expectedConsultationVersion: detail.consultation?.version ?? 1,
      expectedVersions: {
        [`Encounter/${encounterId}`]: detail.encounter.versionId,
        [`Task/${doctorTaskId}`]: doctorTaskVersion,
      },
      idempotencyKey: `preview-consult-doc-${caseId}-${randomUUID()}`,
      message: PREVIEW_CONSULTATION_QUESTION,
    }).data

    const patientReply = [
      binding.content.openingStatement,
      binding.content.symptomExperience,
      binding.content.knownHistorySummary,
      binding.content.medicationMemory,
    ].filter(part => part.trim().length > 0).join(' ')

    this.#deps.outpatient.appendPatientConsultationTurn({
      context: doctor,
      doctorSequence: doctorTurn.turn.sequence,
      encounterId,
      idempotencyKey: `preview-consult-pat-${caseId}-${randomUUID()}`,
      message: patientReply,
      personaRevision: binding.revision,
    })
  }

  async #prepareRenalRedLineOutpatient(input: {
    readonly caseId: string
    readonly cashier: ActorContext
    readonly doctor: ActorContext
    readonly encounterId: string
  }): Promise<void> {
    const detail0 = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const binding = this.#deps.outpatient.casePersonaBinding(input.doctor, input.caseId)
    const persona = binding !== undefined && !isLegacyPatientPersonaContent(binding.content)
      ? binding.content
      : undefined

    // 1. 完成 12 字段门诊病历草稿、预览与正式签名
    const savedDoc = this.#deps.outpatient.saveClinicalDocumentDraft({
      context: input.doctor,
      document: {
        allergyHistory: '否认已知药物及食物过敏史。',
        assessment: '2型糖尿病伴高血糖，合并慢性肾脏病（重度肾功能减退待评估）及高血压，需结合肌酐评估调整降糖用药。',
        auxiliaryExamination: '拟行血清肌酐检测以计算 eGFR，指导肾功能安全用药。',
        chiefComplaint: persona?.chiefComplaint ?? detail0.triage?.chiefComplaint ?? '近期血糖偏高复诊调药。',
        disposition: '完善肾功能评估后调整降糖及降压治疗方案。',
        familyHistory: '否认早发冠心病或遗传性肾病家族史。',
        followUp: '检验回报后复核肾功能与降糖方案，定期门诊随访。',
        historyOfPresentIllness: persona?.symptomExperience ?? '近期自测空腹及餐后血糖偏高 1 个月，无明显低血糖反应。',
        menstrualHistory: '已绝经。',
        obstetricHistory: '孕产史无特殊。',
        physicalExamination: '神志清，精神可，心肺听诊无明显异常，双下肢无明显水肿，生命体征详见分诊记录。',
        priorMedicalHistory: persona?.knownHistorySummary ?? '既往 2 型糖尿病 12 年、高血压 10 年、慢性肾脏病史。',
      },
      encounterId: input.encounterId,
      expectedDraftVersion: detail0.clinicalDocument?.draft?.version ?? 0,
      expectedVersions: { [`Encounter/${input.encounterId}`]: detail0.encounter.versionId },
      idempotencyKey: `preview-emr-draft-${input.caseId}-${randomUUID()}`,
    }).data

    const detailAfterDraft = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const preview = this.#deps.outpatient.previewStructuredClinicalDocumentSign({
      context: input.doctor,
      encounterId: input.encounterId,
      expectedDraftVersion: savedDoc.draftVersion,
      expectedVersions: { [`Encounter/${input.encounterId}`]: detailAfterDraft.encounter.versionId },
      idempotencyKey: `preview-emr-preview-${input.caseId}-${randomUUID()}`,
    }).data

    this.#deps.outpatient.signStructuredClinicalDocument({
      commitToken: preview.commitToken,
      context: input.doctor,
      encounterId: input.encounterId,
      expectedVersions: { [`Encounter/${input.encounterId}`]: detailAfterDraft.encounter.versionId },
      idempotencyKey: `preview-emr-sign-${input.caseId}-${randomUUID()}`,
      previewId: preview.previewId,
    })

    // 2. 确认诊断（2型糖尿病伴高血糖 + 慢性肾脏病 + 高血压）
    const catalog = this.#deps.outpatient.clinicalCatalog(input.doctor)
    const pickDiagnosis = (codes: readonly string[]) =>
      catalog.diagnoses.find(item => codes.includes(item.code))
    const primaryDiag = pickDiagnosis(['E11.65', 'E11.9']) ?? catalog.diagnoses[0]!
    const secondaryDiags = [
      pickDiagnosis(['N18.4', 'N18.9']),
      pickDiagnosis(['I10']),
    ].filter((item): item is NonNullable<typeof item> => item !== undefined && item.id !== primaryDiag.id)

    const detailAfterSign = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const diagDraft = this.#deps.outpatient.saveDiagnosisDraft({
      context: input.doctor,
      encounterId: input.encounterId,
      entries: [
        { catalogItemId: primaryDiag.id, role: 'primary' },
        ...secondaryDiags.map(item => ({ catalogItemId: item.id, role: 'secondary' as const })),
      ],
      expectedDraftVersion: detailAfterSign.diagnosis?.draftVersion ?? 0,
      expectedVersions: { [`Encounter/${input.encounterId}`]: detailAfterSign.encounter.versionId },
      idempotencyKey: `preview-diag-draft-${input.caseId}-${randomUUID()}`,
    }).data

    this.#deps.outpatient.confirmDiagnosis({
      context: input.doctor,
      encounterId: input.encounterId,
      expectedDraftVersion: diagDraft.draftVersion,
      expectedVersions: { [`Encounter/${input.encounterId}`]: detailAfterSign.encounter.versionId },
      idempotencyKey: `preview-diag-confirm-${input.caseId}-${randomUUID()}`,
    })

    // 3. 开具血清肌酐检验 → 收费 → 派发确定性报告（Scr 184.6 -> eGFR 26.0 < 30）→ 医生签收
    const creatinineSelection = this.#resolveCreatinineLabItem(input.doctor, input.caseId)
    if (creatinineSelection === undefined) return

    const beforeLab = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const labDraft = this.#deps.diagnostics.saveLaboratoryRequestDraft({
      catalogItemId: creatinineSelection.catalogItemId,
      context: input.doctor,
      encounterId: input.encounterId,
      expectedDraftVersion: beforeLab.laboratoryRequests?.draftVersion ?? 0,
      expectedVersions: { [`Encounter/${input.encounterId}`]: beforeLab.encounter.versionId },
      idempotencyKey: `preview-lab-draft-${input.caseId}-${randomUUID()}`,
      indicationCode: creatinineSelection.indicationCode,
    }).data

    const afterLabDraft = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const issuedLab = this.#deps.diagnostics.issueLaboratoryRequest({
      context: input.doctor,
      encounterId: input.encounterId,
      expectedDraftVersion: labDraft.draftVersion,
      expectedVersions: { [`Encounter/${input.encounterId}`]: afterLabDraft.encounter.versionId },
      idempotencyKey: `preview-lab-issue-${input.caseId}-${randomUUID()}`,
    }).data.request

    const chargeItemId = issuedLab.billing?.chargeItemId
    if (chargeItemId !== undefined) {
      this.#payOutpatientCharge(input.cashier, input.caseId, 'laboratory', chargeItemId)
    }

    await this.#deps.dispatchPending()

    const afterReport = this.#deps.outpatient.doctorCaseDetail(input.doctor, input.caseId)
    const completedReq = afterReport.laboratoryRequests?.requests.find(item => item.id === issuedLab.id)
    if (completedReq?.report !== undefined) {
      this.#deps.diagnostics.acknowledgeLaboratoryReport({
        context: input.doctor,
        diagnosticReportId: completedReq.report.diagnosticReportId,
        expectedRequestVersion: completedReq.version,
        expectedVersions: {
          [`DiagnosticReport/${completedReq.report.diagnosticReportId}`]: completedReq.report.diagnosticReportVersion,
        },
        idempotencyKey: `preview-lab-ack-${input.caseId}-${randomUUID()}`,
        requestId: completedReq.id,
      })
    }
  }

  #resolveCreatinineLabItem(
    doctor: ActorContext,
    caseId: string,
  ): { readonly catalogItemId: string; readonly indicationCode: string } | undefined {
    for (const query of ['1700404A', '2160-0', '肌酐']) {
      try {
        const refResults = this.#deps.diagnostics.caseLaboratoryCatalog(doctor, caseId, {
          page: 1,
          pageSize: 20,
          query,
        })
        const matched = refResults.items.find(item => (
          item.referenceConcept.code === '1700404A'
          || item.referenceConcept.code === '2160-0'
          || item.nameZh.includes('肌酐')
        ))
        if (matched !== undefined) {
          return {
            catalogItemId: matched.id,
            indicationCode: matched.allowedIndicationCodes[0] ?? 'clinical-evaluation',
          }
        }
      } catch {
        // 参考库或目录项不可用时继续尝试下一个候选编码
      }
    }
    const catalog = this.#deps.outpatient.clinicalCatalog(doctor)
    const packCreatinine = catalog.laboratory.find(item => (
      item.id === 'lab-creatinine'
      || item.referenceConcept?.code === '2160-0'
      || item.referenceConcept?.code === '1700404A'
      || item.nameZh.includes('肌酐')
    ))
    if (packCreatinine === undefined) return undefined
    return {
      catalogItemId: packCreatinine.id,
      indicationCode: packCreatinine.allowedIndicationCodes[0] ?? 'clinical-evaluation',
    }
  }

  #payOutpatientCharge(
    cashier: ActorContext,
    caseId: string,
    category: 'laboratory' | 'examination',
    chargeItemId: string,
  ): void {
    const billingCase = this.#deps.billing.billingCase({
      caseId,
      context: cashier,
      page: 1,
      pageSize: 50,
    })
    const charge = billingCase.charges.find(item => item.chargeItemId === chargeItemId)
    if (charge === undefined) return

    const expectedVersions: Record<string, string> = {
      [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion),
    }
    const preview = this.#deps.billing.previewPayment({
      caseId,
      category,
      chargeItemId: charge.chargeItemId,
      context: cashier,
      expectedVersions,
      idempotencyKey: `preview-pay-prev-${charge.chargeItemId}-${randomUUID()}`,
      simulatorRule: 'success',
    }).data

    this.#deps.billing.confirmPayment({
      commitToken: preview.commitToken,
      context: cashier,
      expectedVersions,
      idempotencyKey: `preview-pay-conf-${charge.chargeItemId}-${randomUUID()}`,
      previewId: preview.previewId,
    })
  }

  async #prepareInpatientBorderlineFfr(input: {
    readonly admin: ActorContext
    readonly doctor: ActorContext
    readonly epoch: string
    readonly registrar: ActorContext
    readonly syntheticCaseId: string
    readonly wardNurse: ActorContext
  }): Promise<{ readonly admissionId: string; readonly patientId: string; readonly patientName: string }> {
    const syntheticCase = this.#deps.caseSimulation.getSyntheticCase(input.admin, input.syntheticCaseId)
    const started = this.#deps.caseSimulation.startInpatientVisit({
      caseId: syntheticCase.caseId,
      context: input.registrar,
      idempotencyKey: `preview-inpatient-start-${randomUUID()}`,
      request: {
        activeBriefRevision: syntheticCase.activeBriefRevision!,
        expectedCaseRevision: syntheticCase.revision,
        expectedEpoch: input.epoch,
        wardId: 'ward-general',
      },
    }).data

    const admissionId = started.admissionId
    const registered = this.#deps.inpatient.detail(input.registrar, admissionId)
    const received = this.#deps.inpatient.assignBed(
      input.wardNurse,
      {
        admissionId,
        bedId: 'bed-general-1',
        encounterVersion: registered.admission.versionId,
      },
      `preview-inpatient-bed-${randomUUID()}`,
      'receive',
    ).data.admission

    // 1. 确认住院主诊断（I25.103 冠状动脉粥样硬化性心脏病）
    const clinicalCatalog = this.#deps.pharmacy.inpatientClinicalCatalog(input.doctor)
    const cadDiag = clinicalCatalog.diagnoses.find(item => item.code === 'I25.103')
      ?? clinicalCatalog.diagnoses.find(item => item.code.startsWith('I25.1'))
      ?? clinicalCatalog.diagnoses[0]!

    this.#deps.inpatient.confirmDiagnosis(
      input.doctor,
      {
        admissionId,
        encounterVersion: received.versionId,
        entries: [{
          admissionCondition: '1',
          catalogItemId: cadDiag.id,
          note: '冠心病临界病变拟行冠脉造影及 FFR 功能学评估',
          role: 'primary',
        }],
        expectedRevision: 0,
      },
      `preview-inpatient-diag-${randomUUID()}`,
    )

    // 2. 录入住院生命体征（脉搏 51 bpm 心动过缓，用于触发 PCI 术后组套 β 受体阻滞剂自动筛除）
    const detailForVitals = this.#deps.inpatient.detail(input.doctor, admissionId)
    this.#deps.cds.recordInpatientVitalSigns(
      input.doctor,
      {
        admissionId,
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
        encounterVersion: detailForVitals.admission.versionId,
        expectedRevision: 0,
        heightCm: 162,
        oxygenSaturationPct: 98,
        pulseBpm: 51,
        respirationBpm: 17,
        temperatureC: 36.6,
        weightKg: 60,
      },
      `preview-inpatient-vitals-${randomUUID()}`,
    )

    // 3. 开具并核对一条在用他汀医嘱（用于演练 PCI 术后成套医嘱 4 级预筛“重复/已在用”提示）
    const statinMed = clinicalCatalog.medications.find(item => item.id === 'medication-pci-atorvastatin')
      ?? clinicalCatalog.medications.find(item => item.display.includes('阿托伐他汀'))
    const defaultFreq = statinMed?.frequencyCodes.find(code => code === 'QN') ?? statinMed?.frequencyCodes[0]
    if (statinMed !== undefined && defaultFreq !== undefined) {
      const doseText = statinMed.doseBasis !== undefined
        ? `${statinMed.doseBasis.amount * 2} ${statinMed.doseBasis.unit}`
        : (statinMed.doses[0]?.doseText ?? '20 mg')
      const doseQuantity = statinMed.doseBasis !== undefined
        ? 2
        : (statinMed.doses[0]?.quantity ?? 1)
      const detailForOrder = this.#deps.inpatient.detail(input.doctor, admissionId)
      const issuedOrder = this.#deps.pharmacy.issueInpatientOrder(
        input.doctor,
        {
          admissionId,
          duration: 'long',
          encounterVersion: detailForOrder.admission.versionId,
          selection: {
            catalogItemId: statinMed.id,
            catalogVersion: statinMed.version,
            doseQuantity,
            doseText,
            frequencyCode: defaultFreq,
            kind: 'medication',
            routeCode: statinMed.defaultRouteCode,
          },
        },
        `preview-inpatient-statin-${randomUUID()}`,
      ).data
      const createdOrder = issuedOrder.orders[issuedOrder.orders.length - 1]
      if (createdOrder !== undefined) {
        this.#deps.pharmacy.actionInpatientOrder(
          input.wardNurse,
          {
            admissionId,
            expectedOrderVersion: createdOrder.version,
            orderId: createdOrder.id,
          },
          `preview-inpatient-statin-verify-${randomUUID()}`,
          'verify',
        )
      }
    }

    // 4. 冠脉造影申请（备选同台 PCI）→ 术前核对 → 联合知情同意 → 阶段 1 造影实施（进入 standby-pci）→ 派发确定性 FFR=0.86 报告
    const surgeryCatalog = this.#deps.inpatient.surgeryCatalog(input.doctor)
    const angioProc = surgeryCatalog.procedures.find(item => item.coding.code === '88.5500')
    if (angioProc !== undefined) {
      const detailForSurgery = this.#deps.inpatient.detail(input.doctor, admissionId)
      const req = this.#deps.inpatient.requestSurgery(
        input.doctor,
        {
          admissionId,
          anesthesiaMethod: 'local-infiltration',
          catalogVersion: angioProc.version,
          encounterVersion: detailForSurgery.admission.versionId,
          locationId: 'location-catheterization-lab',
          plannedFor: '2026-08-24T15:00:00+08:00',
          preopOrderPolicy: 'continue-active',
          procedureId: angioProc.id,
          reason: '冠状动脉造影及 FFR 功能学评估，必要时同台 PCI',
          standbyAdHocPci: true,
          surgeonPractitionerId: previewChiefPhysicianAccount.practitionerId,
          surgeryType: 'elective',
        },
        `preview-inpatient-cag-req-${randomUUID()}`,
      ).data.requests[0]!

      const preop = this.#deps.inpatient.prepareSurgery(
        input.wardNurse,
        {
          admissionId,
          expectedRequestVersion: req.version,
          note: '冠脉造影及备选同台 PCI 术前核对已完成',
          requestId: req.id,
        },
        `preview-inpatient-cag-preop-${randomUUID()}`,
        'check-preop',
      ).data.requests[0]!

      const clinical = this.#deps.pharmacy.readInpatientClinical(input.doctor, admissionId)
      const consented = this.#deps.inpatient.confirmSurgeryConsent(
        input.doctor,
        {
          admissionId,
          expectedDiagnosisRevision: clinical.diagnosis.revision,
          expectedRequestVersion: preop.version,
          note: '已签署冠脉造影及必要时同台 PCI 联合知情同意书',
          patientChoice: 'agree',
          requestId: req.id,
          signerName: registered.admission.patientName,
          signerRole: 'patient',
        },
        `preview-inpatient-cag-consent-${randomUUID()}`,
      ).data.requests[0]!

      const pkg = surgeryCatalog.medicationPackages.find(item => item.id === 'catheterization-contrast-anticoagulation')
      this.#deps.inpatient.executeSurgery(
        input.doctor,
        {
          admissionId,
          catalogVersion: angioProc.version,
          expectedRequestVersion: consented.version,
          materials: [],
          medications: (pkg?.items ?? []).flatMap(item => (
            item.catalogVersion === undefined
              ? []
              : [{
                  catalogVersion: item.catalogVersion,
                  doseText: item.doseText,
                  medicationId: item.medicationId,
                  quantity: item.quantity,
                  routeCode: item.routeCode,
                }]
          )),
          note: '阶段 1 冠脉造影及 FFR 测定完成，等待同台决策。',
          procedureId: angioProc.id,
          requestId: req.id,
        },
        `preview-inpatient-cag-exec-${randomUUID()}`,
      )

      await this.#deps.dispatchPending()
    }

    return {
      admissionId,
      patientId: started.patientId,
      patientName: registered.admission.patientName,
    }
  }
}

export function createPreviewDemoRouter(deps: {
  readonly identity: IdentityPort
  readonly previewDemo: PreviewDemoService
}): Hono {
  const router = new Hono()

  const handleError = (context: Context, error: unknown) => {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return invalidInputResponse(context)
    }
    if (error instanceof IdentityError || error instanceof PreviewDemoError) {
      return context.json(apiErrorBody(context, error.code, error.message), error.status)
    }
    throw error
  }

  router.get('/api/sim/v1/preview/status', async (context) => {
    try {
      const session = await deps.identity.resolveSessionContext(context.req.raw.headers)
      return context.json(deps.previewDemo.status(session))
    } catch (error) {
      return handleError(context, error)
    }
  })

  router.post('/api/sim/v1/preview/reset', async (context) => {
    try {
      deps.identity.assertTrustedMutation(context.req.raw.headers)
      const session = await deps.identity.resolveSessionContext(context.req.raw.headers)
      const idempotencyKey = z.string().min(8).max(128).parse(
        context.req.header('idempotency-key'),
      )
      const result = await deps.previewDemo.resetDemo({
        idempotencyKey,
        requestId: requestCorrelationId(context),
        session,
      })
      return context.json(result)
    } catch (error) {
      return handleError(context, error)
    }
  })

  return router
}
