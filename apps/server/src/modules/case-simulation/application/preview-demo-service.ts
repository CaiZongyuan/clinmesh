import { randomUUID } from 'node:crypto'
import { doctorQueueSchema, registrationQueueSchema, type RoleCode } from '@clinmesh/contracts/his'
import {
  isLegacyPatientPersonaContent,
  previewDemoResetResponseSchema,
  previewDemoStatusResponseSchema,
  type PreviewDemoCaseEntry,
  type PreviewDemoResetResponse,
  type PreviewDemoStatusResponse,
} from '@clinmesh/contracts/scenario'
import type { ActorContext, WorkspaceRepository } from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import {
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
  type ResolvedSessionContext,
} from '../../identity/index.ts'
import type { InpatientPort } from '../../inpatient/ports.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import type { CaseSimulationPort } from '../ports.ts'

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
  readonly workspaces: WorkspaceRepository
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

const PREVIEW_WALK_IN_SPEC = {
  draftId: 'gm-tinnitus-hearing-loss-walk-in',
  departmentId: 'department-general-medicine',
  locationId: 'location-outpatient',
  roleId: 'practitioner-role-outpatient-doctor',
  scenarioLabelZh: '全科医学科 · 耳聋耳鸣二维码预问诊',
  patient: { birthDate: '1972-03-18', gender: 'male', name: '孙建华' },
} as const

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

  readRoleCaseCounts(input: {
    readonly epoch: string
    readonly roles: ReadonlyArray<{
      readonly code: RoleCode
      readonly id: string
      readonly locationId: string
      readonly organizationId: string
    }>
    readonly scenarioRunId: string
    readonly workspaceId: string
  }): ReadonlyMap<string, number> {
    const counts = new Map<string, number>()
    if (!this.#deps.previewMode) return counts
    for (const role of input.roles) {
      if (role.code === 'outpatient-doctor') {
        try {
          const actor: ActorContext = {
            actorId: previewChiefPhysicianAccount.actorId,
            epoch: input.epoch,
            locationId: role.locationId,
            organizationId: role.organizationId,
            practitionerId: previewChiefPhysicianAccount.practitionerId,
            practitionerRoleId: role.id,
            roleCode: 'outpatient-doctor',
            scenarioRunId: input.scenarioRunId,
            workspaceId: input.workspaceId,
          }
          const queue = doctorQueueSchema.parse(this.#deps.outpatient.doctorQueue(actor, 50, 1))
          counts.set(role.id, queue.total)
        } catch {
          // ignore transient count read errors before bootstrap completes
        }
      } else if (role.code === 'inpatient-doctor' || role.code === 'ward-nurse') {
        try {
          const actor: ActorContext = {
            actorId: previewChiefPhysicianAccount.actorId,
            epoch: input.epoch,
            locationId: role.locationId,
            organizationId: role.organizationId,
            practitionerId: previewChiefPhysicianAccount.practitionerId,
            practitionerRoleId: role.id,
            roleCode: role.code,
            scenarioRunId: input.scenarioRunId,
            workspaceId: input.workspaceId,
          }
          const admissions = this.#deps.inpatient.list(actor)
          const activeCount = admissions.items.filter(item => (
            item.wardId === role.locationId
            && item.status !== 'departed'
            && item.status !== 'cleared'
          )).length
          counts.set(role.id, activeCount)
        } catch {
          // ignore transient count read errors before bootstrap completes
        }
      }
    }
    return counts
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
    const workspaceState = this.#deps.workspaces.getWorkspaceState(this.#deps.workspaceId)
    const activeEpoch = workspaceState?.activeEpoch ?? null
    if (activeEpoch === null) {
      throw new PreviewDemoError('PREVIEW_BOOTSTRAP_FAILED', '未找到活跃工作区数据世代。', 500)
    }
    const activeScenarioRunId = this.#deps.workspaces.getActiveScenarioRunId(this.#deps.workspaceId, activeEpoch)
    if (activeScenarioRunId === undefined) {
      throw new PreviewDemoError('PREVIEW_BOOTSTRAP_FAILED', '未找到活跃场景运行实例。', 500)
    }

    const probeActor = this.#makeSeededActor(this.#deps.workspaceId, activeEpoch, activeScenarioRunId, 'administrator')
    let current = this.#deps.caseSimulation.currentScenario(probeActor)

    // 若现有本地库当前活跃世代是在非 Preview 模式下初始化的（不含 Preview 多科室执业身份），
    // 自动推进至新的 Preview 数据世代（保留旧世代不可变审计链），确保切换开关即可开箱体验。
    const previewRoleCheck = this.#deps.workspaces.resolveWorkspaceRoleResources(this.#deps.workspaceId, {
      locationIds: [],
      practitionerIds: [previewChiefPhysicianAccount.practitionerId],
      practitionerRoleIds: ['practitioner-role-preview-cardio-opd'],
    })
    const hasPreviewRoles = previewRoleCheck?.resources.has('PractitionerRole/practitioner-role-preview-cardio-opd') === true
    if (!hasPreviewRoles) {
      this.#deps.onResetPreviewOverrides?.()
      current = this.#deps.caseSimulation.resetScenario({
        clearPatientLibrary: true,
        context: probeActor,
        idempotencyKey: `preview-upgrade-epoch-${activeEpoch}-${randomUUID()}`,
        scenarioRunId: current.scenarioRunId,
      }).data
    }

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

    const seedOutpatientSpec = (
      spec: typeof PREVIEW_CASE_SPECS[0] | typeof PREVIEW_CASE_SPECS[1] | typeof PREVIEW_CASE_SPECS[2],
      doctor: ActorContext,
      options: { readonly skipStartFirstVisit?: boolean } = {},
    ) => {
      const started = this.#startAndTriageOutpatient({
        admin,
        doctor,
        draftId: spec.draftId,
        departmentId: spec.departmentId,
        locationId: spec.locationId,
        ...(options.skipStartFirstVisit === true ? { skipStartFirstVisit: true } : {}),
        syntheticCaseId: syntheticCaseIdByDraft.get(spec.draftId)!,
        triage,
        triageVitals: spec.triage,
        visitDate,
        visitTypeId,
      })
      results.push({
        caseId: started.outpatientCaseId,
        departmentId: spec.departmentId,
        draftId: spec.draftId,
        encounterId: started.encounterId,
        kind: 'outpatient',
        patientId: started.patientId,
        patientName: started.patientName,
        roleId: spec.roleId,
        scenarioLabelZh: spec.scenarioLabelZh,
      })
      return started
    }

    // 2. 剧本① 陈志远（心血管内科门诊：胸痛已接诊并保留首条开场白，空白病历干净起步，供现场语音/文字问诊触发无感伴随病历与急查闭环）
    seedOutpatientSpec(PREVIEW_CASE_SPECS[0], cardioOpd)

    // 3. 剧本② 王淑芬（内分泌科门诊：已完成病历签名、诊断与肌酐检验回报 eGFR < 30，待演练用药红线与安全替代）
    const wangStarted = seedOutpatientSpec(PREVIEW_CASE_SPECS[1], endoOpd)
    await this.#prepareRenalRedLineOutpatient({
      caseId: wangStarted.outpatientCaseId,
      cashier,
      doctor: endoOpd,
      encounterId: wangStarted.encounterId,
    })

    // 4. 剧本③ 周明远（心血管内科门诊：默认停在待首诊候诊态，便于开箱演示二维码预问诊与红旗置顶；接诊后自动衔接 FH 早筛与多年度外院血脂核实）
    seedOutpatientSpec(PREVIEW_CASE_SPECS[2], cardioOpd, { skipStartFirstVisit: true })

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

    // 6. 剧本⑤ 孙建华（全科医学科：现场建档、无患者代理人设，停在待分诊，供挂号员签发二维码演示耳部预问诊与病历导入）
    const walkInPatient = this.#deps.outpatient.createPatient({
      context: registrar,
      expectedVersions: {},
      idempotencyKey: `preview-walk-in-patient-${epoch}-${randomUUID()}`,
      patient: { ...PREVIEW_WALK_IN_SPEC.patient, identifier: `CM-SYN-${randomUUID()}` },
    }).data.patient
    const walkInRegistration = this.#deps.outpatient.register({
      context: registrar,
      expectedVersions: { [`Patient/${walkInPatient.id}`]: walkInPatient.versionId },
      idempotencyKey: `preview-walk-in-register-${epoch}-${randomUUID()}`,
      registration: {
        departmentId: PREVIEW_WALK_IN_SPEC.departmentId,
        locationId: PREVIEW_WALK_IN_SPEC.locationId,
        patientId: walkInPatient.id,
        visitDate,
        visitTypeId,
      },
    }).data
    const walkInCaseId = registrationQueueSchema.parse(this.#deps.outpatient.registrationQueue(registrar, 50)).items
      .find(item => item.encounterId === walkInRegistration.encounterId)!.caseId
    results.push({
      caseId: walkInCaseId,
      departmentId: PREVIEW_WALK_IN_SPEC.departmentId,
      draftId: PREVIEW_WALK_IN_SPEC.draftId,
      encounterId: walkInRegistration.encounterId,
      kind: 'outpatient',
      patientId: walkInPatient.id,
      patientName: walkInPatient.name,
      roleId: PREVIEW_WALK_IN_SPEC.roleId,
      scenarioLabelZh: PREVIEW_WALK_IN_SPEC.scenarioLabelZh,
    })

    return results
  }

  #startAndTriageOutpatient(input: {
    readonly admin: ActorContext
    readonly departmentId: string
    readonly doctor: ActorContext
    readonly draftId: string
    readonly locationId: string
    readonly skipStartFirstVisit?: boolean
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

    if (input.skipStartFirstVisit !== true) {
      this.#deps.outpatient.startFirstVisit({
        context: input.doctor,
        encounterId: started.encounterId,
        expectedVersions: {
          [`Encounter/${started.encounterId}`]: triaged.encounterVersion,
          [`Task/${triaged.doctorTaskId}`]: '1',
        },
        idempotencyKey: `preview-visit-${input.draftId}-${randomUUID()}`,
      })
    }

    const detail = this.#deps.outpatient.doctorCaseDetail(input.doctor, started.outpatientCaseId)
    return {
      encounterId: started.encounterId,
      outpatientCaseId: started.outpatientCaseId,
      patientId: detail.patient.id,
      patientName: detail.patient.name,
    }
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
        { catalogItemId: primaryDiag.id, role: 'primary', verificationStatus: 'confirmed' },
        ...secondaryDiags.map(item => ({ catalogItemId: item.id, role: 'secondary' as const, verificationStatus: 'confirmed' as const })),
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

    // 2. 录入多班次住院生命体征序列（最新脉搏保持 51 bpm 心动过缓，触发 PCI 术后组套 β 受体阻滞剂自动筛除）
    const nowVirtualIso = this.#deps.inpatient.virtualTime(input.doctor)
    const offsetShanghaiIso = (hoursDelta: number): string => {
      const shiftedMs = Date.parse(nowVirtualIso) + Math.round(hoursDelta * 3_600_000)
      const shanghai = new Date(shiftedMs + 8 * 3_600_000)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())}T${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(shanghai.getUTCSeconds())}+08:00`
    }

    const vitalSnapshots = [
      {
        actor: input.wardNurse,
        bloodPressure: { diastolicMmHg: 84, systolicMmHg: 138 },
        consciousness: 'alert' as const,
        heightCm: 162,
        measuredAt: offsetShanghaiIso(-20),
        note: '入院初测，偶有轻微胸闷，已予床旁心电监护',
        oxygenSaturationPct: 97,
        oxygenSupport: 'room-air' as const,
        painNrs: 2,
        pulseBpm: 58,
        respirationBpm: 18,
        temperatureC: 36.7,
        weightKg: 60,
      },
      {
        actor: input.wardNurse,
        bloodPressure: { diastolicMmHg: 80, systolicMmHg: 134 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-12),
        note: '夜间巡视平稳，睡眠可，无胸痛发作',
        oxygenSaturationPct: 98,
        oxygenSupport: 'room-air' as const,
        painNrs: 0,
        pulseBpm: 55,
        respirationBpm: 17,
        temperatureC: 36.5,
      },
      {
        actor: input.wardNurse,
        bloodPressure: { diastolicMmHg: 82, systolicMmHg: 136 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-5),
        note: '冠脉造影术前复测生命体征，已完成术前核对',
        oxygenSaturationPct: 97,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 54,
        respirationBpm: 18,
        temperatureC: 36.6,
      },
      {
        actor: input.doctor,
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
        consciousness: 'alert' as const,
        heightCm: 162,
        measuredAt: nowVirtualIso,
        note: '冠脉造影及 FFR 测定术后复测，窦性心率偏缓（51 次/分），无胸痛及气促',
        oxygenSaturationPct: 98,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 51,
        respirationBpm: 17,
        temperatureC: 36.6,
        weightKg: 60,
      },
    ]

    for (let i = 0; i < vitalSnapshots.length; i += 1) {
      const snap = vitalSnapshots[i]!
      const detailForVitals = this.#deps.inpatient.detail(snap.actor, admissionId)
      this.#deps.cds.recordInpatientVitalSigns(
        snap.actor,
        {
          admissionId,
          bloodPressure: snap.bloodPressure,
          consciousness: snap.consciousness,
          encounterVersion: detailForVitals.admission.versionId,
          expectedRevision: i,
          ...(snap.heightCm === undefined ? {} : { heightCm: snap.heightCm }),
          measuredAt: snap.measuredAt,
          note: snap.note,
          oxygenSaturationPct: snap.oxygenSaturationPct,
          oxygenSupport: snap.oxygenSupport,
          painNrs: snap.painNrs,
          pulseBpm: snap.pulseBpm,
          respirationBpm: snap.respirationBpm,
          temperatureC: snap.temperatureC,
          ...(snap.weightKg === undefined ? {} : { weightKg: snap.weightKg }),
        },
        `preview-inpatient-vitals-${i}-${randomUUID()}`,
      )
    }

    // 2b. 录入 24h 出入量（含造影围术期水化补液与排尿监测）、床旁血糖与两班次每日照料/SBAR 交班
    const detailForMonitoring = this.#deps.inpatient.detail(input.wardNurse, admissionId)
    const monitoringEncounterVersion = detailForMonitoring.admission.versionId
    const fluidSeeds = [
      { category: 'oral' as const, direction: 'intake' as const, note: '入院后常规饮水与流质饮食', recordedAt: offsetShanghaiIso(-16), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '夜班前自主排尿通畅，色淡黄', recordedAt: offsetShanghaiIso(-14), volumeMl: 550 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '冠脉造影围术期 0.9% 氯化钠注射液水化', recordedAt: offsetShanghaiIso(-3), volumeMl: 500 },
      { category: 'oral' as const, direction: 'intake' as const, note: '术后鼓励经口温水补液促进造影剂排泄', recordedAt: offsetShanghaiIso(-1.5), volumeMl: 600 },
      { category: 'urine' as const, direction: 'output' as const, note: '术后自主排尿两次，色清无尿潴留', recordedAt: offsetShanghaiIso(-0.5), volumeMl: 850 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      this.#deps.inpatient.recordFluidIo(
        input.wardNurse,
        {
          admissionId,
          category: seed.category,
          direction: seed.direction,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          volumeMl: seed.volumeMl,
        },
        `preview-inpatient-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '术前空腹末梢血糖正常', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 6.2 },
      { note: '术后进食后 2h 复测，处于住院目标区间', recordedAt: offsetShanghaiIso(-1), slot: 'post-breakfast' as const, valueMmolL: 8.6 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      this.#deps.inpatient.recordGlucose(
        input.wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `preview-inpatient-glucose-${i}-${randomUUID()}`,
      )
    }

    this.#deps.inpatient.recordDailyCare(
      input.wardNurse,
      {
        activityLevel: 'bed-rest-with-bathroom',
        admissionId,
        bowelBladderSummary: '二便通畅，小便色清',
        cathetersAndLines: ['左前臂外周静脉留置针（通畅）', '床旁连续心电监护'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'daily-care',
        escalateToDoctor: false,
        nursingLevel: 'level-1',
        recordedAt: offsetShanghaiIso(-12),
        sbarSummary: 'S：周秀兰，冠心病临界病变待行冠脉造影及 FFR。B：基础心率偏缓（55–58 次/分），已规律服用他汀。A：夜间生命体征平稳，皮肤完整。R：白班完成术前核对及造影准备。',
        skinStatus: 'intact',
        sleepSummary: '夜间可间断入睡约 6 小时，无阵发性夜间呼吸困难',
        symptomStatus: '静息状态下无胸痛发作，偶感轻度乏力',
      },
      `preview-inpatient-care-0-${randomUUID()}`,
    )

    this.#deps.inpatient.recordDailyCare(
      input.wardNurse,
      {
        activityLevel: 'bed-rest-with-bathroom',
        admissionId,
        bowelBladderSummary: '术后已自主排尿 850 mL，继续督促饮水水化',
        cathetersAndLines: ['左前臂外周静脉留置针（水化通畅）', '床旁心电与血氧监护'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'shift-handover',
        escalateToDoctor: true,
        nursingLevel: 'level-1',
        punctureSite: {
          bleedingOrHematoma: 'none',
          compressionBandNote: '气囊压迫止血器已按时首次放气 2 mL，未见渗血血肿',
          distalPulse: 'normal',
          dressingIntact: true,
          limbTemperatureColor: 'warm-normal',
          siteLabel: '右桡动脉穿刺处',
        },
        recordedAt: offsetShanghaiIso(-0.5),
        sbarSummary: 'S：已完成冠脉造影及 FFR（0.86）测定，待同台决策是否转 PCI。B：基础心率偏缓，最新 HR 51 次/分、BP 132/78 mmHg、SpO2 98%。A：右桡动脉穿刺敷料干燥无渗血，远端搏动有力、皮温正常；术后水化入量 1100 mL / 尿量 850 mL。R：提请管床医生关注心率偏缓（如拟开术后医嘱组慎用 β 受体阻滞剂），并确认后续压迫器松解计划。',
        skinStatus: 'intact',
        sleepSummary: '造影过程配合良好，返病房后神清精神可',
        symptomStatus: '诉右腕穿刺处轻度胀感（NRS 1 分），无胸痛、头晕或黑矇',
      },
      `preview-inpatient-care-1-${randomUUID()}`,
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
