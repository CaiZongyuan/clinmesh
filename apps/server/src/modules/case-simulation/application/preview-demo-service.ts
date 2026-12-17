import { randomUUID } from 'node:crypto'
import { doctorQueueSchema, type RoleCode } from '@clinmesh/contracts/his'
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

function shiftShanghaiIso(baseIso: string, hoursDelta: number): string {
  const shiftedMs = Date.parse(baseIso) + Math.round(hoursDelta * 3_600_000)
  const shanghai = new Date(shiftedMs + 8 * 3_600_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())}T${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(shanghai.getUTCSeconds())}+08:00`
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
  {
    draftId: 'cardio-cad-ckd3b-hydration-pci-v1',
    kind: 'inpatient' as const,
    departmentId: 'department-cardiology',
    locationId: 'ward-general',
    roleId: 'practitioner-role-preview-cardio-ward',
    scenarioLabelZh: '心内一病区 · 冠心病合并 CKD 3b 与容量负荷高危监护',
  },
  {
    draftId: 'cardio-elective-lad-pci-v1',
    kind: 'inpatient' as const,
    departmentId: 'department-cardiology',
    locationId: 'ward-general',
    roleId: 'practitioner-role-preview-cardio-ward',
    scenarioLabelZh: '心内一病区 · 择期冠脉评估术后平稳恢复与出院前评估',
  },
] as const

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
    const pharmacist = this.#makeSeededActor(workspaceId, epoch, scenarioRunId, 'pharmacist')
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

    const baseVirtualIso = this.#deps.inpatient.virtualTime(admin)
    const advanceClockTo = (targetIso: string) => {
      const current = this.#deps.inpatient.virtualTime(admin)
      if (Date.parse(targetIso) <= Date.parse(current)) return
      this.#deps.inpatient.advanceTime(
        admin,
        { expectedVirtualTime: current, targetVirtualTime: targetIso },
        `preview-clock-${targetIso}-${randomUUID()}`,
      )
    }

    const results: PreviewDemoCaseEntry[] = []

    // 2. 心内一病区 3 床梯度在院病例（保留 4 床为空床供门诊绿色通道转入），通过真实虚拟时钟推进拉开入科、造影/手术、MAR 给药与多班次监护时序
    const zhouSpec = PREVIEW_CASE_SPECS[3]
    const zhaoSpec = PREVIEW_CASE_SPECS[4]
    const linSpec = PREVIEW_CASE_SPECS[5]

    // T0 (+0h): 2床 赵德明（高危 MEWS 4）、3床 林建国（低风险平稳）入科分床、确诊与基线检验检查
    const zhaoAdmitted = await this.#admitAndPrepareBaselineInpatient({
      admin,
      bedId: 'bed-general-2',
      diagnosisSpecs: [
        { codes: ['I25.103', 'I25.1'], note: '冠心病合并心功能不全及 CKD 3b 期，严密监测心肺容量负荷', role: 'primary' },
        { codes: ['I50.9'], note: '急性失代偿期容量负荷加重风险，严格控制入量并监测尿量', role: 'secondary' },
        { codes: ['N18.3', 'N18.9'], note: 'CKD 3b 期（基线 Scr 175 μmol/L，eGFR 36.1），慎用肾毒性药物与高钾风险药', role: 'secondary' },
      ],
      doctor: cardioWard,
      epoch,
      medicationHints: ['氨氯地平', '阿司匹林'],
      registrar,
      syntheticCaseId: syntheticCaseIdByDraft.get(zhaoSpec.draftId)!,
      wardNurse,
    })

    const linAdmitted = await this.#admitAndPrepareBaselineInpatient({
      admin,
      bedId: 'bed-general-3',
      diagnosisSpecs: [
        { codes: ['I25.103', 'I25.1'], note: '择期前降支重度狭窄冠脉评估及介入后平稳恢复', role: 'primary' },
      ],
      doctor: cardioWard,
      epoch,
      medicationHints: ['阿托伐他汀', '阿司匹林'],
      registrar,
      syntheticCaseId: syntheticCaseIdByDraft.get(linSpec.draftId)!,
      wardNurse,
    })

    // T1 (+5h): 3床 林建国完成冠脉造影术；1床 周秀兰入科分床、确诊、在用他汀与基线检验/心电图/心超
    advanceClockTo(shiftShanghaiIso(baseVirtualIso, 5))
    await this.#runInpatientAngiographyProcedure({
      admissionId: linAdmitted.admissionId,
      doctor: cardioWard,
      note: '择期冠脉造影术完成，前降支中段 85% 狭窄（FFR 0.72），术程顺利，返病房后生命体征平稳。',
      patientName: linAdmitted.patientName,
      plannedFor: shiftShanghaiIso(baseVirtualIso, 5),
      standbyAdHocPci: false,
      wardNurse,
    })

    const zhouAdmitted = await this.#admitAndPrepareBaselineInpatient({
      admin,
      bedId: 'bed-general-1',
      diagnosisSpecs: [
        { codes: ['I25.103', 'I25.1'], note: '冠心病临界病变拟行冠脉造影及 FFR 功能学评估', role: 'primary' },
      ],
      doctor: cardioWard,
      epoch,
      medicationHints: ['阿托伐他汀'],
      registrar,
      syntheticCaseId: syntheticCaseIdByDraft.get(zhouSpec.draftId)!,
      wardNurse,
    })

    // T2 (+23h，次日 08:00): 跨午夜自动生成当日床位费与长期医嘱执行单 → 完成晨间发药与 MAR 给药；1床 周秀兰实施阶段 1 冠脉造影（进入 standby-pci，回报 FFR=0.86）
    advanceClockTo(shiftShanghaiIso(baseVirtualIso, 23))
    this.#fulfillDueInpatientExecutions(pharmacist, wardNurse, zhouAdmitted.admissionId)
    this.#fulfillDueInpatientExecutions(pharmacist, wardNurse, zhaoAdmitted.admissionId)
    this.#fulfillDueInpatientExecutions(pharmacist, wardNurse, linAdmitted.admissionId)

    await this.#runInpatientAngiographyProcedure({
      admissionId: zhouAdmitted.admissionId,
      doctor: cardioWard,
      note: '阶段 1 冠脉造影及 FFR 测定完成，等待同台决策。',
      patientName: zhouAdmitted.patientName,
      plannedFor: shiftShanghaiIso(baseVirtualIso, 23),
      standbyAdHocPci: true,
      wardNurse,
    })

    // T3 (+27h，次日 12:00): 与入科安床拉开 22h、与造影操作拉开 4h；为 2床 赵德明复查次日肾功/电解质并灌入 3 例梯度监护数据（含赵德明 7 天连续演变轨迹）
    advanceClockTo(shiftShanghaiIso(baseVirtualIso, 27))
    await this.#seedInpatientFollowupLabs({
      admissionId: zhaoAdmitted.admissionId,
      doctor: cardioWard,
      labPatterns: [
        ['肌酐', '2160-0', '1700404A'],
        ['钾', '2823-3', '1700704A'],
      ],
      wardNurse,
    })
    this.#seedZhouXiulanMonitoring(cardioWard, wardNurse, zhouAdmitted.admissionId)
    this.#seedZhaoDemingMonitoring(cardioWard, wardNurse, zhaoAdmitted.admissionId)
    this.#seedLinJianguoMonitoring(cardioWard, wardNurse, linAdmitted.admissionId)

    // 3. 在当前虚拟日期灌入 3 个门诊剧本（陈志远、王淑芬、周明远）
    const registrationCatalog = this.#deps.outpatient.registrationCatalog(registrar)
    const visitTypeId = registrationCatalog.visitTypes[0]?.id ?? 'visit-general'
    const visitDate = registrationCatalog.virtualDate

    const seedOutpatientSpec = (
      spec: typeof PREVIEW_CASE_SPECS[0] | typeof PREVIEW_CASE_SPECS[1] | typeof PREVIEW_CASE_SPECS[2],
      doctor: ActorContext,
    ) => {
      const started = this.#startAndTriageOutpatient({
        admin,
        doctor,
        draftId: spec.draftId,
        departmentId: spec.departmentId,
        locationId: spec.locationId,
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

    // 剧本① 陈志远（心血管内科门诊：胸痛已接诊并保留首条开场白，空白病历干净起步）
    seedOutpatientSpec(PREVIEW_CASE_SPECS[0], cardioOpd)

    // 剧本② 王淑芬（内分泌科门诊：已完成病历签名、诊断与肌酐检验回报 eGFR < 30）
    const wangStarted = seedOutpatientSpec(PREVIEW_CASE_SPECS[1], endoOpd)
    await this.#prepareRenalRedLineOutpatient({
      caseId: wangStarted.outpatientCaseId,
      cashier,
      doctor: endoOpd,
      encounterId: wangStarted.encounterId,
    })

    // 剧本③ 周明远（心血管内科门诊：携多年度外院 LDL-C 与家族史可见记录）
    seedOutpatientSpec(PREVIEW_CASE_SPECS[2], cardioOpd)

    for (const [spec, admitted] of [
      [zhouSpec, zhouAdmitted],
      [zhaoSpec, zhaoAdmitted],
      [linSpec, linAdmitted],
    ] as const) {
      results.push({
        caseId: admitted.admissionId,
        departmentId: spec.departmentId,
        draftId: spec.draftId,
        encounterId: admitted.admissionId,
        kind: 'inpatient',
        patientId: admitted.patientId,
        patientName: admitted.patientName,
        roleId: spec.roleId,
        scenarioLabelZh: spec.scenarioLabelZh,
      })
    }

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

    this.#deps.outpatient.startFirstVisit({
      context: input.doctor,
      encounterId: started.encounterId,
      expectedVersions: {
        [`Encounter/${started.encounterId}`]: triaged.encounterVersion,
        [`Task/${triaged.doctorTaskId}`]: '1',
      },
      idempotencyKey: `preview-visit-${input.draftId}-${randomUUID()}`,
    })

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

  async #admitAndPrepareBaselineInpatient(input: {
    readonly admin: ActorContext
    readonly bedId: string
    readonly diagnosisSpecs: ReadonlyArray<{
      readonly codes: readonly string[]
      readonly note: string
      readonly role: 'primary' | 'secondary'
    }>
    readonly doctor: ActorContext
    readonly epoch: string
    readonly medicationHints: readonly string[]
    readonly registrar: ActorContext
    readonly syntheticCaseId: string
    readonly wardNurse: ActorContext
  }): Promise<{ readonly admissionId: string; readonly patientId: string; readonly patientName: string }> {
    const syntheticCase = this.#deps.caseSimulation.getSyntheticCase(input.admin, input.syntheticCaseId)
    const started = this.#deps.caseSimulation.startInpatientVisit({
      caseId: syntheticCase.caseId,
      context: input.registrar,
      idempotencyKey: `preview-inpatient-start-${input.bedId}-${randomUUID()}`,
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
        bedId: input.bedId,
        encounterVersion: registered.admission.versionId,
      },
      `preview-inpatient-bed-${input.bedId}-${randomUUID()}`,
      'receive',
    ).data.admission

    // 1. 确认住院诊断（确保唯一主诊断且不重复目录项）
    const clinicalCatalog = this.#deps.pharmacy.inpatientClinicalCatalog(input.doctor)
    const usedDiagIds = new Set<string>()
    const diagEntries: Array<{
      admissionCondition: '1'
      catalogItemId: string
      note: string
      role: 'primary' | 'secondary'
    }> = []
    for (const spec of input.diagnosisSpecs) {
      const matched = clinicalCatalog.diagnoses.find(item => (
        !usedDiagIds.has(item.id)
        && spec.codes.some(code => item.code === code || item.code.startsWith(code))
      )) ?? (spec.role === 'primary' ? clinicalCatalog.diagnoses[0] : undefined)
      if (matched === undefined || usedDiagIds.has(matched.id)) continue
      usedDiagIds.add(matched.id)
      diagEntries.push({
        admissionCondition: '1',
        catalogItemId: matched.id,
        note: spec.note,
        role: spec.role,
      })
    }
    if (diagEntries.length > 0) {
      this.#deps.inpatient.confirmDiagnosis(
        input.doctor,
        {
          admissionId,
          encounterVersion: received.versionId,
          entries: diagEntries,
          expectedRevision: 0,
        },
        `preview-inpatient-diag-${input.bedId}-${randomUUID()}`,
      )
    }

    // 2. 开具并核对长期基础药物医嘱（跨午夜推进后自动形成可发药、可执行的真实 MAR 记录）
    const issuedMedIds = new Set<string>()
    for (const hint of input.medicationHints) {
      const med = clinicalCatalog.medications.find(item => (
        !issuedMedIds.has(item.id)
        && (
          (hint === '阿托伐他汀' && item.id === 'medication-pci-atorvastatin')
          || item.display.includes(hint)
        )
      ))
      if (med === undefined) continue
      const freq = med.frequencyCodes.find(code => code === 'QN' || code === 'QD') ?? med.frequencyCodes[0]
      if (freq === undefined) continue
      issuedMedIds.add(med.id)
      const isAtorvastatin = med.id === 'medication-pci-atorvastatin' || med.display.includes('阿托伐他汀')
      const doseText = med.doseBasis !== undefined
        ? `${med.doseBasis.amount * (isAtorvastatin ? 2 : 1)} ${med.doseBasis.unit}`
        : (med.doses[0]?.doseText ?? '1 片')
      const doseQuantity = med.doseBasis !== undefined
        ? (isAtorvastatin ? 2 : 1)
        : (med.doses[0]?.quantity ?? 1)
      try {
        const detailForOrder = this.#deps.inpatient.detail(input.doctor, admissionId)
        const issuedOrder = this.#deps.pharmacy.issueInpatientOrder(
          input.doctor,
          {
            admissionId,
            duration: 'long',
            encounterVersion: detailForOrder.admission.versionId,
            selection: {
              catalogItemId: med.id,
              catalogVersion: med.version,
              doseQuantity,
              doseText,
              frequencyCode: freq,
              kind: 'medication',
              routeCode: med.defaultRouteCode,
            },
          },
          `preview-inpatient-med-${input.bedId}-${med.id}-${randomUUID()}`,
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
            `preview-inpatient-med-verify-${input.bedId}-${createdOrder.id}-${randomUUID()}`,
            'verify',
          )
        }
      } catch {
        // 若目录项触发红线或暂不可开具则跳过，不影响基线初始化
      }
    }

    // 3. 经真实住院检查检验命令开立、送检、派发并签收基线检验（肌酐/血钾/肌钙蛋白/NT-proBNP/血脂/血常规）+ 12导联心电图 + 经胸超声心动图
    await this.#seedInpatientBaselineInvestigations({
      admissionId,
      doctor: input.doctor,
      wardNurse: input.wardNurse,
    })

    return {
      admissionId,
      patientId: started.patientId,
      patientName: registered.admission.patientName,
    }
  }

  async #seedInpatientBaselineInvestigations(input: {
    readonly admissionId: string
    readonly doctor: ActorContext
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const catalog = await this.#deps.diagnostics.inpatientInvestigationCatalog(input.doctor)
    const availableItems = catalog.items.filter(item => item.available && item.priceFen !== undefined)

    const pickLab = (patterns: readonly string[]) => availableItems.find(item => (
      item.kind === 'laboratory'
      && patterns.some(p => item.display.includes(p) || item.id.includes(p) || (item.assayKeys ?? []).some(k => k.includes(p)))
    ))

    const targetLabs = [
      pickLab(['肌酐', '2160-0', '1700404A']),
      pickLab(['钾', '2823-3', '1700704A']),
      pickLab(['肌钙蛋白', '89579-7', 'hs-cTnI']),
      pickLab(['NT-proBNP', '利钠肽', '33762-6']),
      pickLab(['低密度脂蛋白', 'LDL', '13457-7', '血脂']),
      pickLab(['血红蛋白', '血常规', '718-7']),
    ].filter((item, idx, arr): item is NonNullable<typeof item> => (
      item !== undefined && arr.findIndex(other => other?.id === item.id) === idx
    ))

    const targetExams = [
      availableItems.find(item => item.kind === 'examination' && (item.display.includes('心电图') || item.id.includes('ecg'))),
      availableItems.find(item => item.kind === 'examination' && (item.display.includes('超声心动图') || item.id.includes('tte'))),
    ].filter((item, idx, arr): item is NonNullable<typeof item> => (
      item !== undefined && arr.findIndex(other => other?.id === item.id) === idx
    ))

    for (const item of targetLabs) {
      try {
        const detail = this.#deps.inpatient.detail(input.doctor, input.admissionId)
        await this.#deps.diagnostics.issueInpatientInvestigation(
          input.doctor,
          {
            admissionId: input.admissionId,
            catalogVersion: item.version,
            encounterVersion: detail.admission.versionId,
            selection: {
              catalogItemId: item.id,
              indicationCode: item.indicationCodes[0] ?? 'clinical-evaluation',
              kind: 'laboratory',
            },
          },
          `preview-ip-lab-issue-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 个别目录项不适用时跳过
      }
    }

    for (const item of targetExams) {
      try {
        const detail = this.#deps.inpatient.detail(input.doctor, input.admissionId)
        await this.#deps.diagnostics.issueInpatientInvestigation(
          input.doctor,
          {
            admissionId: input.admissionId,
            catalogVersion: item.version,
            encounterVersion: detail.admission.versionId,
            selection: {
              indication: '冠心病住院基线心功能与节律评估',
              kind: 'examination',
              serviceId: item.id,
            },
          },
          `preview-ip-exam-issue-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过不可用检查
      }
    }

    const issuedSnapshot = this.#deps.diagnostics.readInpatientInvestigations(input.wardNurse, input.admissionId)
    const sentSet = new Set(issuedSnapshot.sent.map(entry => entry.requestId))
    const unsentRequests = [
      ...issuedSnapshot.laboratoryRequests,
      ...issuedSnapshot.examinationRequests,
    ].filter(req => req.status === 'issued' && !sentSet.has(req.id))

    for (const req of unsentRequests) {
      try {
        this.#deps.diagnostics.actionInpatientInvestigation(
          input.wardNurse,
          {
            admissionId: input.admissionId,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `preview-ip-inv-send-${req.id}-${randomUUID()}`,
          'send',
        )
      } catch {
        // 跳过状态已变化的申请
      }
    }

    await this.#deps.dispatchPending()

    const reportedSnapshot = this.#deps.diagnostics.readInpatientInvestigations(input.doctor, input.admissionId)
    const reportedRequests = [
      ...reportedSnapshot.laboratoryRequests,
      ...reportedSnapshot.examinationRequests,
    ].filter(req => req.status === 'reported' && req.report !== undefined && req.report.acknowledgement === undefined)

    for (const req of reportedRequests) {
      if (req.report === undefined) continue
      try {
        await this.#deps.diagnostics.acknowledgeInpatientInvestigation(
          input.doctor,
          {
            admissionId: input.admissionId,
            diagnosticReportId: req.report.diagnosticReportId,
            diagnosticReportVersion: req.report.diagnosticReportVersion,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `preview-ip-inv-ack-${req.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过已签收报告
      }
    }
  }

  async #seedInpatientFollowupLabs(input: {
    readonly admissionId: string
    readonly doctor: ActorContext
    readonly labPatterns: ReadonlyArray<readonly string[]>
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const catalog = await this.#deps.diagnostics.inpatientInvestigationCatalog(input.doctor)
    const availableItems = catalog.items.filter(item => item.available && item.priceFen !== undefined && item.kind === 'laboratory')
    const targetLabs = input.labPatterns
      .map(patterns => availableItems.find(item => (
        patterns.some(p => item.display.includes(p) || item.id.includes(p) || (item.assayKeys ?? []).some(k => k.includes(p)))
      )))
      .filter((item, idx, arr): item is NonNullable<typeof item> => (
        item !== undefined && arr.findIndex(other => other?.id === item.id) === idx
      ))

    for (const item of targetLabs) {
      try {
        const detail = this.#deps.inpatient.detail(input.doctor, input.admissionId)
        await this.#deps.diagnostics.issueInpatientInvestigation(
          input.doctor,
          {
            admissionId: input.admissionId,
            catalogVersion: item.version,
            encounterVersion: detail.admission.versionId,
            selection: {
              catalogItemId: item.id,
              indicationCode: item.indicationCodes[0] ?? 'clinical-evaluation',
              kind: 'laboratory',
            },
          },
          `preview-ip-followup-lab-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过不可开立目录项
      }
    }

    const issuedSnapshot = this.#deps.diagnostics.readInpatientInvestigations(input.wardNurse, input.admissionId)
    const sentSet = new Set(issuedSnapshot.sent.map(entry => entry.requestId))
    const unsentLabs = issuedSnapshot.laboratoryRequests.filter(req => req.status === 'issued' && !sentSet.has(req.id))
    for (const req of unsentLabs) {
      try {
        this.#deps.diagnostics.actionInpatientInvestigation(
          input.wardNurse,
          {
            admissionId: input.admissionId,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `preview-ip-followup-send-${req.id}-${randomUUID()}`,
          'send',
        )
      } catch {
        // 跳过已送检申请
      }
    }

    await this.#deps.dispatchPending()

    const reportedSnapshot = this.#deps.diagnostics.readInpatientInvestigations(input.doctor, input.admissionId)
    const unacked = reportedSnapshot.laboratoryRequests.filter(
      req => req.status === 'reported' && req.report !== undefined && req.report.acknowledgement === undefined,
    )
    for (const req of unacked) {
      if (req.report === undefined) continue
      try {
        await this.#deps.diagnostics.acknowledgeInpatientInvestigation(
          input.doctor,
          {
            admissionId: input.admissionId,
            diagnosticReportId: req.report.diagnosticReportId,
            diagnosticReportVersion: req.report.diagnosticReportVersion,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `preview-ip-followup-ack-${req.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过已签收报告
      }
    }
  }

  #fulfillDueInpatientExecutions(
    pharmacist: ActorContext,
    wardNurse: ActorContext,
    admissionId: string,
  ): void {
    const pharmacyState = this.#deps.pharmacy.readInpatientPharmacy(pharmacist, admissionId)
    const orderById = new Map(pharmacyState.orders.map(order => [order.id, order]))
    const pendingExecutions = pharmacyState.executions.filter(exec => exec.status === 'pending')

    for (const exec of pendingExecutions) {
      const order = orderById.get(exec.orderId)
      if (order === undefined) continue
      const latestPharmacy = this.#deps.pharmacy.readInpatientPharmacy(pharmacist, admissionId)
      const med = latestPharmacy.medications.find(item => item.id === order.catalogItemId)
      const lot = med?.lots.find(item => item.quantityOnHand >= order.doseQuantity) ?? med?.lots[0]
      if (lot === undefined) continue
      try {
        const dispensed = this.#deps.pharmacy.dispenseInpatientExecution(
          pharmacist,
          {
            admissionId,
            executionId: exec.id,
            expectedExecutionVersion: exec.version,
            lotSelections: [{
              expectedVersion: lot.version,
              lotId: lot.id,
              quantity: Math.min(order.doseQuantity, lot.quantityOnHand),
            }],
          },
          `preview-ip-dispense-${exec.id}-${randomUUID()}`,
        ).data
        const updatedExec = dispensed.executions.find(item => item.id === exec.id)
        if (updatedExec !== undefined && updatedExec.status === 'dispensed') {
          this.#deps.pharmacy.administerInpatientExecution(
            wardNurse,
            {
              admissionId,
              executionId: updatedExec.id,
              expectedExecutionVersion: updatedExec.version,
            },
            `preview-ip-admin-${updatedExec.id}-${randomUUID()}`,
          )
        }
      } catch {
        // 跳过库存不足或非药嘱执行单
      }
    }
  }

  async #runInpatientAngiographyProcedure(input: {
    readonly admissionId: string
    readonly doctor: ActorContext
    readonly note: string
    readonly patientName: string
    readonly plannedFor: string
    readonly standbyAdHocPci: boolean
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const surgeryCatalog = this.#deps.inpatient.surgeryCatalog(input.doctor)
    const angioProc = surgeryCatalog.procedures.find(item => item.coding.code === '88.5500')
    if (angioProc === undefined) return

    const detailForSurgery = this.#deps.inpatient.detail(input.doctor, input.admissionId)
    const req = this.#deps.inpatient.requestSurgery(
      input.doctor,
      {
        admissionId: input.admissionId,
        anesthesiaMethod: 'local-infiltration',
        catalogVersion: angioProc.version,
        encounterVersion: detailForSurgery.admission.versionId,
        locationId: 'location-catheterization-lab',
        plannedFor: input.plannedFor,
        preopOrderPolicy: 'continue-active',
        procedureId: angioProc.id,
        reason: input.standbyAdHocPci
          ? '冠状动脉造影及 FFR 功能学评估，必要时同台 PCI'
          : '择期冠状动脉造影术及功能学评估',
        standbyAdHocPci: input.standbyAdHocPci,
        surgeonPractitionerId: previewChiefPhysicianAccount.practitionerId,
        surgeryType: 'elective',
      },
      `preview-inpatient-cag-req-${input.admissionId}-${randomUUID()}`,
    ).data.requests[0]!

    const preop = this.#deps.inpatient.prepareSurgery(
      input.wardNurse,
      {
        admissionId: input.admissionId,
        expectedRequestVersion: req.version,
        note: '冠脉造影术前核对已完成',
        requestId: req.id,
      },
      `preview-inpatient-cag-preop-${input.admissionId}-${randomUUID()}`,
      'check-preop',
    ).data.requests[0]!

    const clinical = this.#deps.pharmacy.readInpatientClinical(input.doctor, input.admissionId)
    const consented = this.#deps.inpatient.confirmSurgeryConsent(
      input.doctor,
      {
        admissionId: input.admissionId,
        expectedDiagnosisRevision: clinical.diagnosis.revision,
        expectedRequestVersion: preop.version,
        note: input.standbyAdHocPci
          ? '已签署冠脉造影及必要时同台 PCI 联合知情同意书'
          : '已签署择期冠脉造影术知情同意书',
        patientChoice: 'agree',
        requestId: req.id,
        signerName: input.patientName,
        signerRole: 'patient',
      },
      `preview-inpatient-cag-consent-${input.admissionId}-${randomUUID()}`,
    ).data.requests[0]!

    const pkg = surgeryCatalog.medicationPackages.find(item => item.id === 'catheterization-contrast-anticoagulation')
    this.#deps.inpatient.executeSurgery(
      input.doctor,
      {
        admissionId: input.admissionId,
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
        note: input.note,
        procedureId: angioProc.id,
        requestId: req.id,
      },
      `preview-inpatient-cag-exec-${input.admissionId}-${randomUUID()}`,
    )

    await this.#deps.dispatchPending()
  }

  #seedZhouXiulanMonitoring(doctor: ActorContext, wardNurse: ActorContext, admissionId: string): void {
    const nowVirtualIso = this.#deps.inpatient.virtualTime(doctor)
    const offsetShanghaiIso = (hoursDelta: number) => shiftShanghaiIso(nowVirtualIso, hoursDelta)

    const vitalSnapshots = [
      {
        actor: wardNurse,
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
        actor: wardNurse,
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
        actor: wardNurse,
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
        actor: doctor,
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
        consciousness: 'alert' as const,
        heightCm: 162,
        measuredAt: offsetShanghaiIso(0),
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
        `preview-inpatient-zhou-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = this.#deps.inpatient.detail(wardNurse, admissionId).admission.versionId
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
        wardNurse,
        {
          admissionId,
          category: seed.category,
          direction: seed.direction,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          volumeMl: seed.volumeMl,
        },
        `preview-inpatient-zhou-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '术前空腹末梢血糖正常', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 6.2 },
      { note: '术后进食后 2h 复测，处于住院目标区间', recordedAt: offsetShanghaiIso(-1), slot: 'post-breakfast' as const, valueMmolL: 8.6 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      this.#deps.inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `preview-inpatient-zhou-glucose-${i}-${randomUUID()}`,
      )
    }

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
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
      `preview-inpatient-zhou-care-0-${randomUUID()}`,
    )

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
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
      `preview-inpatient-zhou-care-1-${randomUUID()}`,
    )
  }

  #seedZhaoDemingMonitoring(doctor: ActorContext, wardNurse: ActorContext, admissionId: string): void {
    const nowVirtualIso = this.#deps.inpatient.virtualTime(doctor)
    const offsetShanghaiIso = (hoursDelta: number) => shiftShanghaiIso(nowVirtualIso, hoursDelta)

    // 2床 赵德明（7 天连续演变样本 → 高危 MEWS 4）：08-19 起心率 76→114、呼吸 16→24、SpO2 97%→91%、NRS 1→4、7 日出入量由 -50 mL 恶化至 +1570 mL（少尿 380 mL）
    const vitalSnapshots = [
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 80, systolicMmHg: 136 },
        consciousness: 'alert' as const,
        heightCm: 170,
        measuredAt: offsetShanghaiIso(-146),
        note: '入科初期平稳，偶有劳力性气短，已予低盐限液宣教',
        oxygenSaturationPct: 97,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 76,
        respirationBpm: 16,
        temperatureC: 36.5,
        weightKg: 72.2,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 82, systolicMmHg: 138 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-124),
        note: '第 2 日晨测平稳，双下肢轻度凹陷性水肿',
        oxygenSaturationPct: 97,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 79,
        respirationBpm: 16,
        temperatureC: 36.6,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 84, systolicMmHg: 140 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-114),
        note: '晚间活动后轻微胸闷，休息 5 分钟可缓解',
        oxygenSaturationPct: 96,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 82,
        respirationBpm: 17,
        temperatureC: 36.7,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 84, systolicMmHg: 142 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-100),
        note: '第 3 日晨测，水钠负荷较前略增，继续记录出入量',
        oxygenSaturationPct: 96,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 84,
        respirationBpm: 17,
        temperatureC: 36.7,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 86, systolicMmHg: 144 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-76),
        note: '第 4 日晨测，双下肢水肿较前略加重，尿量呈下降趋势',
        oxygenSaturationPct: 96,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 88,
        respirationBpm: 18,
        temperatureC: 36.8,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 86, systolicMmHg: 146 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-52),
        note: '第 5 日晨测，活动耐量下降，开始严密记录 24h 出入量',
        oxygenSaturationPct: 96,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 90,
        respirationBpm: 18,
        temperatureC: 36.8,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 88, systolicMmHg: 148 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-40),
        note: '第 5 日晚间诉轻微胸闷气短，垫高床头后稍缓',
        oxygenSaturationPct: 95,
        oxygenSupport: 'room-air' as const,
        painNrs: 2,
        pulseBpm: 95,
        respirationBpm: 19,
        temperatureC: 36.8,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 88, systolicMmHg: 148 },
        consciousness: 'alert' as const,
        heightCm: 170,
        measuredAt: offsetShanghaiIso(-26),
        note: '第 6 日晨测，体重升至 74.0 kg，活动后气短加重',
        oxygenSaturationPct: 96,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 92,
        respirationBpm: 19,
        temperatureC: 36.8,
        weightKg: 74,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 90, systolicMmHg: 154 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-16),
        note: '晚间诉平卧憋气，抬高床头 30° 后稍缓',
        oxygenSaturationPct: 94,
        oxygenSupport: 'room-air' as const,
        painNrs: 2,
        pulseBpm: 98,
        respirationBpm: 20,
        temperatureC: 36.9,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 94, systolicMmHg: 158 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-8),
        note: '夜间血氧降至 93%，已予鼻导管吸氧 3 L/min 并严密记录尿量',
        oxygenSaturationPct: 93,
        oxygenSupport: 'nasal-cannula' as const,
        painNrs: 3,
        pulseBpm: 106,
        respirationBpm: 22,
        temperatureC: 37.0,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 88, systolicMmHg: 150 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-2),
        note: '晨间复测心率与呼吸进一步增快，双肺底湿啰音增多',
        oxygenSaturationPct: 92,
        oxygenSupport: 'nasal-cannula' as const,
        painNrs: 3,
        pulseBpm: 112,
        respirationBpm: 23,
        temperatureC: 37.1,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 86, systolicMmHg: 146 },
        consciousness: 'alert' as const,
        heightCm: 170,
        measuredAt: offsetShanghaiIso(0),
        note: 'MEWS 升至 4 分（HR 114、RR 24），SpO2 91%（鼻导管 3 L/min），已立即呼叫管床医生评估',
        oxygenSaturationPct: 91,
        oxygenSupport: 'nasal-cannula' as const,
        painNrs: 4,
        pulseBpm: 114,
        respirationBpm: 24,
        temperatureC: 37.1,
        weightKg: 75.2,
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
        `preview-inpatient-zhao-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = this.#deps.inpatient.detail(wardNurse, admissionId).admission.versionId
    const fluidSeeds = [
      // D-6 (08-19): 净平衡 -50 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 1 日低盐饮水与进食', recordedAt: offsetShanghaiIso(-148), volumeMl: 1100 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 1 日维持输液', recordedAt: offsetShanghaiIso(-144), volumeMl: 500 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 1 日自主排尿通畅', recordedAt: offsetShanghaiIso(-140), volumeMl: 1650 },
      // D-5 (08-20): 净平衡 +100 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 2 日经口饮水与饮食', recordedAt: offsetShanghaiIso(-124), volumeMl: 1150 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 2 日常规静脉给药', recordedAt: offsetShanghaiIso(-120), volumeMl: 500 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 2 日 24h 尿量尚可', recordedAt: offsetShanghaiIso(-116), volumeMl: 1550 },
      // D-4 (08-21): 净平衡 +250 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 3 日经口入量', recordedAt: offsetShanghaiIso(-100), volumeMl: 1100 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 3 日静脉输液', recordedAt: offsetShanghaiIso(-96), volumeMl: 550 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 3 日尿量略减', recordedAt: offsetShanghaiIso(-92), volumeMl: 1400 },
      // D-3 (08-22): 净平衡 +370 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 4 日经口入量', recordedAt: offsetShanghaiIso(-76), volumeMl: 1050 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 4 日静脉输液', recordedAt: offsetShanghaiIso(-72), volumeMl: 600 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 4 日尿量继续减少', recordedAt: offsetShanghaiIso(-68), volumeMl: 1280 },
      // D-2 (08-23): 净平衡 +500 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 5 日经口入量', recordedAt: offsetShanghaiIso(-52), volumeMl: 1000 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 5 日静脉补液', recordedAt: offsetShanghaiIso(-48), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 5 日尿量偏少，开始精准集尿', recordedAt: offsetShanghaiIso(-44), volumeMl: 1150 },
      // D-1 (08-24): 净平衡 +600 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '昨日经口饮水与进食', recordedAt: offsetShanghaiIso(-20), volumeMl: 900 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '昨日等渗盐水慢速静脉补液', recordedAt: offsetShanghaiIso(-18), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '昨日总尿量偏少', recordedAt: offsetShanghaiIso(-14), volumeMl: 950 },
      // D0 (08-25): 净平衡 +1570 mL（少尿 380 mL）
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '今日静脉输液（含水化液）', recordedAt: offsetShanghaiIso(-6), volumeMl: 1100 },
      { category: 'oral' as const, direction: 'intake' as const, note: '今日经口饮水与流食', recordedAt: offsetShanghaiIso(-3), volumeMl: 850 },
      { category: 'urine' as const, direction: 'output' as const, note: '今日累计尿量明显减少，触发少尿提醒', recordedAt: offsetShanghaiIso(-0.5), volumeMl: 380 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      this.#deps.inpatient.recordFluidIo(
        wardNurse,
        {
          admissionId,
          category: seed.category,
          direction: seed.direction,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          volumeMl: seed.volumeMl,
        },
        `preview-inpatient-zhao-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '入科初期空腹末梢血糖平稳', recordedAt: offsetShanghaiIso(-149), slot: 'fasting' as const, valueMmolL: 6.4 },
      { note: '第 2 日早餐后 2h 血糖达标', recordedAt: offsetShanghaiIso(-122.5), slot: 'post-breakfast' as const, valueMmolL: 8.8 },
      { note: '第 3 日空腹末梢血糖平稳', recordedAt: offsetShanghaiIso(-101), slot: 'fasting' as const, valueMmolL: 6.8 },
      { note: '第 4 日早餐后 2h 血糖略升', recordedAt: offsetShanghaiIso(-74.5), slot: 'post-breakfast' as const, valueMmolL: 9.4 },
      { note: '第 5 日空腹末梢血糖轻度偏高', recordedAt: offsetShanghaiIso(-53), slot: 'fasting' as const, valueMmolL: 7.1 },
      { note: '昨日早餐后 2h 血糖高于目标上限', recordedAt: offsetShanghaiIso(-26.5), slot: 'post-breakfast' as const, valueMmolL: 10.6 },
      { note: '空腹末梢血糖略高', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 7.4 },
      { note: '早餐后 2h 血糖升高，应激高血糖需复测', recordedAt: offsetShanghaiIso(-2.5), slot: 'post-breakfast' as const, valueMmolL: 11.8 },
      { note: '午餐前复测仍高于空腹目标区间', recordedAt: offsetShanghaiIso(-0.5), slot: 'pre-lunch' as const, valueMmolL: 8.6 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      this.#deps.inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `preview-inpatient-zhao-glucose-${i}-${randomUUID()}`,
      )
    }

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
      {
        activityLevel: 'bed-rest-with-bathroom',
        admissionId,
        bowelBladderSummary: '排尿 1550–1650 mL/日，色淡黄',
        cathetersAndLines: ['右前臂外周静脉留置针', '床旁间断心电监测'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'daily-care',
        escalateToDoctor: false,
        nursingLevel: 'level-1',
        recordedAt: offsetShanghaiIso(-120),
        sbarSummary: 'S：赵德明，冠心病合并心功能不全及 CKD 3b 期住院观察第 2 日。B：基线体重 72.2 kg，生命体征平稳（MEWS 0）。A：双下肢轻度水肿，每日出入量基本平衡。R：继续低盐低脂限液饮食并每日晨测体重与 24h 出入量。',
        skinStatus: 'intact',
        sleepSummary: '夜间可平卧入睡约 6.5 小时',
        symptomStatus: '静息无胸闷气短，轻度活动后稍感乏力',
      },
      `preview-inpatient-zhao-care-base-${randomUUID()}`,
    )

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
      {
        activityLevel: 'strict-bed-rest',
        admissionId,
        bowelBladderSummary: '昨日排尿 950 mL，已置精准集尿袋计量',
        cathetersAndLines: ['右前臂外周静脉留置针', '鼻导管吸氧 3 L/min', '床旁连续心电血氧监护'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'daily-care',
        escalateToDoctor: false,
        nursingLevel: 'special',
        recordedAt: offsetShanghaiIso(-12),
        sbarSummary: 'S：赵德明，冠心病合并 CKD 3b 期（Scr 175 μmol/L，eGFR 36.1）及心功能不全。B：基线体重 72.2 kg 升至 74.0 kg，双下肢水肿加重。A：夜间平卧稍憋气，SpO2 降至 93%，已予鼻导管 3 L/min 吸氧并半卧位。R：严密监测出入量与呼吸频率变化。',
        skinStatus: 'pressure-risk',
        sleepSummary: '夜间需垫高枕头半卧位入睡约 4 小时',
        symptomStatus: '活动及平卧时气短加重，伴双下肢轻中度水肿',
      },
      `preview-inpatient-zhao-care-0-${randomUUID()}`,
    )

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
      {
        activityLevel: 'strict-bed-rest',
        admissionId,
        bowelBladderSummary: '今日累计尿量仅 380 mL（少尿），体重较昨日增加 1.2 kg（较基线 +3.0 kg）',
        cathetersAndLines: ['右前臂外周静脉留置针（通畅）', '鼻导管吸氧 3 L/min', '床旁连续心电血氧血压监护'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'escalation',
        escalateToDoctor: true,
        nursingLevel: 'special',
        recordedAt: offsetShanghaiIso(-0.3),
        sbarSummary: 'S：2床赵德明病情波动，MEWS 升至 4 分（HR 114 次/分、RR 24 次/分），SpO2 降至 91%（鼻导管 3 L/min）。B：冠心病合并心衰与 CKD 3b 期（基线 Scr 175 μmol/L、eGFR 36.1），近 7 日体重由 72.2 kg 持续增至 75.2 kg。A：今日入量 1950 mL、尿量仅 380 mL，24h 净正平衡 +1570 mL，双肺底可闻及湿啰音。R：请管床医生立即床旁评估，确认限制入量、强化利尿及复查血气/电解质/肾功方案。',
        skinStatus: 'pressure-risk',
        sleepSummary: '晨起端坐位休息，未再入睡',
        symptomStatus: '诉胸闷气短明显、轻微端坐呼吸（NRS 4 分），无剧烈胸痛或意识障碍',
      },
      `preview-inpatient-zhao-care-1-${randomUUID()}`,
    )
  }

  #seedLinJianguoMonitoring(doctor: ActorContext, wardNurse: ActorContext, admissionId: string): void {
    const nowVirtualIso = this.#deps.inpatient.virtualTime(doctor)
    const offsetShanghaiIso = (hoursDelta: number) => shiftShanghaiIso(nowVirtualIso, hoursDelta)

    // 3床 林建国（低风险 MEWS 0）：平稳恢复，待出院前评估
    const vitalSnapshots = [
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 82, systolicMmHg: 134 },
        consciousness: 'alert' as const,
        heightCm: 172,
        measuredAt: offsetShanghaiIso(-24),
        note: '入院初测生命体征平稳，准备择期冠脉造影',
        oxygenSaturationPct: 98,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 74,
        respirationBpm: 14,
        temperatureC: 36.6,
        weightKg: 70,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 128 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-16),
        note: '造影术后返病房，心律齐，右桡动脉压迫器固定良好',
        oxygenSaturationPct: 99,
        oxygenSupport: 'room-air' as const,
        painNrs: 1,
        pulseBpm: 72,
        respirationBpm: 14,
        temperatureC: 36.5,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 126 },
        consciousness: 'alert' as const,
        measuredAt: offsetShanghaiIso(-6),
        note: '晨间复测平稳，穿刺器已完全拆除，无渗血血肿',
        oxygenSaturationPct: 99,
        oxygenSupport: 'room-air' as const,
        painNrs: 0,
        pulseBpm: 70,
        respirationBpm: 14,
        temperatureC: 36.5,
      },
      {
        actor: wardNurse,
        bloodPressure: { diastolicMmHg: 74, systolicMmHg: 122 },
        consciousness: 'alert' as const,
        heightCm: 172,
        measuredAt: offsetShanghaiIso(0),
        note: '术后第 2 日状态佳，可床边自主活动，无胸闷胸痛，MEWS 0 分',
        oxygenSaturationPct: 99,
        oxygenSupport: 'room-air' as const,
        painNrs: 0,
        pulseBpm: 68,
        respirationBpm: 14,
        temperatureC: 36.5,
        weightKg: 70,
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
        `preview-inpatient-lin-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = this.#deps.inpatient.detail(wardNurse, admissionId).admission.versionId
    const fluidSeeds = [
      { category: 'oral' as const, direction: 'intake' as const, note: '术后正常饮食饮水', recordedAt: offsetShanghaiIso(-8), volumeMl: 1650 },
      { category: 'urine' as const, direction: 'output' as const, note: '自主排尿通畅，色清量足', recordedAt: offsetShanghaiIso(-1), volumeMl: 1550 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      this.#deps.inpatient.recordFluidIo(
        wardNurse,
        {
          admissionId,
          category: seed.category,
          direction: seed.direction,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          volumeMl: seed.volumeMl,
        },
        `preview-inpatient-lin-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '空腹末梢血糖正常', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 5.6 },
      { note: '早餐后 2h 血糖正常', recordedAt: offsetShanghaiIso(-2), slot: 'post-breakfast' as const, valueMmolL: 7.2 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      this.#deps.inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `preview-inpatient-lin-glucose-${i}-${randomUUID()}`,
      )
    }

    this.#deps.inpatient.recordDailyCare(
      wardNurse,
      {
        activityLevel: 'independent',
        admissionId,
        bowelBladderSummary: '二便通畅，尿色清亮',
        cathetersAndLines: ['外周留置针已拔除'],
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'daily-care',
        escalateToDoctor: false,
        nursingLevel: 'level-2',
        punctureSite: {
          bleedingOrHematoma: 'none',
          compressionBandNote: '压迫止血器已规范撤除，无菌敷料覆盖干燥',
          distalPulse: 'normal',
          dressingIntact: true,
          limbTemperatureColor: 'warm-normal',
          siteLabel: '右桡动脉穿刺处',
        },
        recordedAt: offsetShanghaiIso(-4),
        sbarSummary: 'S：3床林建国，择期冠脉造影术后第 2 日，恢复良好。B：基础血压控制平稳，规律服药。A：MEWS 0 分，24h 出入量平衡（+100 mL），右桡动脉穿刺处干燥无血肿。R：可由管床医生评估出院及二级预防随访安排。',
        skinStatus: 'intact',
        sleepSummary: '夜间安睡 7.5 小时，无不适',
        symptomStatus: '无胸痛、胸闷、心悸或出血倾向，已下床室内慢走',
      },
      `preview-inpatient-lin-care-0-${randomUUID()}`,
    )

    this.#deps.inpatient.recordDailyCare(
      doctor,
      {
        activityLevel: 'independent',
        admissionId,
        dietStatus: 'low-salt-low-fat',
        encounterVersion: monitoringEncounterVersion,
        entryKind: 'doctor-round',
        escalateToDoctor: false,
        nursingLevel: 'level-2',
        recordedAt: offsetShanghaiIso(-1),
        sbarSummary: '主任医师查房：患者术后恢复平稳，MEWS 0 分，生命体征、肾功能及穿刺点均佳，继续阿司匹林及他汀二级预防，拟完善出院前评估与随访宣教。',
        skinStatus: 'intact',
      },
      `preview-inpatient-lin-care-1-${randomUUID()}`,
    )
  }
}
