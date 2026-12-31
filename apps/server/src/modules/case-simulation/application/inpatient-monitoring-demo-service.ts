import { randomUUID } from 'node:crypto'
import {
  inpatientMonitoringDemoPrepareResponseSchema,
  inpatientMonitoringDemoSummarySchema,
  type InpatientMonitoringDemoSummary,
} from '@clinmesh/contracts/inpatient-pci-data'
import {
  CommandReceiptNotFoundError,
  type ActorContext,
  type CommandExecutor,
  type CommandResponse,
} from '../../../kernel/index.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { IdentityPort } from '../../identity/ports.ts'
import type { InpatientPort } from '../../inpatient/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'
import type { ScenarioDataService } from './scenario-data-service.ts'
import type { SyntheticCaseVisitService } from './synthetic-case-visit-service.ts'

export interface InpatientMonitoringDemoServiceDeps {
  readonly caseVisits: SyntheticCaseVisitService
  readonly commands: CommandExecutor
  readonly dispatchPending: () => Promise<void>
  readonly getCds: () => CdsPort | undefined
  readonly getDiagnostics: () => DiagnosticsPort | undefined
  readonly getInpatient: () => InpatientPort | undefined
  readonly getPharmacy: () => PharmacyPort | undefined
  readonly identity: IdentityPort
  readonly scenarioData: ScenarioDataService
}

const DEMO_WARD_ID = 'ward-general'

const DEMO_BED_SPECS = [
  {
    bedId: 'bed-general-1',
    draftId: 'cardio-borderline-ffr-gdmt-v1',
    scenarioLabelZh: '临界病变 FFR 0.86 待同台决策 + 窦缓 51 次/分 + 穿刺点护理交班',
  },
  {
    bedId: 'bed-general-2',
    draftId: 'cardio-cad-ckd3b-hydration-pci-v1',
    scenarioLabelZh: '冠心病合并 CKD 3b 期 7 天演变高危（MEWS 4 / 少尿 / 容量正平衡 +1570 mL）',
  },
  {
    bedId: 'bed-general-3',
    draftId: 'cardio-elective-lad-pci-v1',
    scenarioLabelZh: '择期冠脉造影术后第 2 日平稳恢复（MEWS 0 / 可评估出院准备）',
  },
] as const

function formatShanghaiOffsetIso(epochMs: number): string {
  const shanghai = new Date(epochMs + 8 * 3_600_000)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())}T${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(shanghai.getUTCSeconds())}+08:00`
}

function shiftShanghaiIso(baseIso: string, hoursDelta: number): string {
  const baseMs = Date.parse(baseIso)
  const targetMs = baseMs + Math.round(hoursDelta * 3_600_000)
  return formatShanghaiOffsetIso(targetMs)
}

/**
 * Returns the next Shanghai calendar day (`YYYY-MM-DD`, strictly after `afterIso`'s Shanghai date)
 * at the requested Shanghai local hour/minute, guaranteeing at least one Shanghai midnight is crossed
 * regardless of what hour of day the administrator triggers the demo preparation.
 */
function resolveNextShanghaiDayTime(afterIso: string, hour: number, minute = 0): string {
  const shanghai = new Date(Date.parse(afterIso) + 8 * 3_600_000)
  const nextDayUtcMidnightMs = Date.UTC(
    shanghai.getUTCFullYear(),
    shanghai.getUTCMonth(),
    shanghai.getUTCDate() + 1,
    0,
    0,
    0,
  )
  // Convert Shanghai local wall time on that next day back to UTC epoch ms (-8h)
  const targetMs = nextDayUtcMidnightMs + (hour - 8) * 3_600_000 + minute * 60_000
  return formatShanghaiOffsetIso(targetMs)
}

/**
 * 管理员在 `full-hospital` 空白病区一键准备 3 床梯度住院监护演示病例：
 * 全部通过真实 HIS 命令（住院登记、接诊分床、诊断医嘱、检查检验、冠脉造影、MAR 发药给药、
 * 虚拟时钟推进与每日照料监测）驱动，严格命中专病病例包 Case Truth，零外部模型调用。
 */
export class InpatientMonitoringDemoService {
  readonly #deps: InpatientMonitoringDemoServiceDeps
  readonly #inFlightScopes = new Set<string>()

  constructor(deps: InpatientMonitoringDemoServiceDeps) {
    this.#deps = deps
  }

  async prepare(
    actor: ActorContext,
    input: { readonly expectedEpoch: string },
    idempotencyKey: string,
  ): Promise<CommandResponse<InpatientMonitoringDemoSummary>> {
    if (actor.roleCode !== 'administrator') {
      throw new AuthoredCasePackError(
        'ROLE_NOT_ALLOWED',
        '只有管理员可以准备住院监护 3 床演示病例',
        403,
      )
    }

    if (input.expectedEpoch !== actor.epoch) {
      throw new AuthoredCasePackError(
        'INPATIENT_MONITORING_DEMO_EPOCH_CONFLICT',
        '当前数据世代已变化，请刷新页面核对世代后再重新准备住院监护演示病例',
        409,
      )
    }

    // 1. 先检查幂等回执，支持传输中断后原键重放
    try {
      const receipt = this.#deps.commands.readReceipt(
        actor,
        'admin.inpatient-monitoring-demo.prepare',
        idempotencyKey,
        'epoch',
      )
      if (receipt.status === 'completed' && receipt.response !== undefined) {
        return inpatientMonitoringDemoPrepareResponseSchema.parse(receipt.response)
      }
    } catch (error) {
      if (!(error instanceof CommandReceiptNotFoundError)) throw error
    }

    const scopeKey = `${actor.workspaceId}:${actor.epoch}`
    if (this.#inFlightScopes.has(scopeKey)) {
      throw new AuthoredCasePackError(
        'INPATIENT_MONITORING_DEMO_IN_PROGRESS',
        '当前数据世代正在准备住院监护演示病例，请稍候完成后再试',
        409,
      )
    }

    const inpatient = this.#deps.getInpatient()
    const pharmacy = this.#deps.getPharmacy()
    const diagnostics = this.#deps.getDiagnostics()
    const cds = this.#deps.getCds()
    if (
      inpatient === undefined
      || pharmacy === undefined
      || diagnostics === undefined
      || cds === undefined
    ) {
      throw new AuthoredCasePackError(
        'INPATIENT_MONITORING_DEMO_UNAVAILABLE',
        '当前工作区未启用完整的住院、药房、检验或临床决策模块，无法准备 3 床住院监护演示病例',
        409,
      )
    }

    const scope = {
      epoch: actor.epoch,
      scenarioRunId: actor.scenarioRunId,
      workspaceId: actor.workspaceId,
    }
    const registrar = this.#deps.identity.resolveSeededRoleActor?.(scope, 'registrar')
    const pharmacist = this.#deps.identity.resolveSeededRoleActor?.(scope, 'pharmacist')
    const wardNurse = this.#deps.identity.resolveSeededRoleActor?.(scope, 'ward-nurse')
    const doctor = this.#deps.identity.resolveSeededRoleActor?.(scope, 'inpatient-doctor')
    if (
      registrar === undefined
      || pharmacist === undefined
      || wardNurse === undefined
      || doctor === undefined
    ) {
      throw new AuthoredCasePackError(
        'INPATIENT_MONITORING_DEMO_UNAVAILABLE',
        '当前工作区缺少演练岗位（登记员/药师/病区护士/住院医生），无法准备住院监护演示病例',
        409,
      )
    }

    // 2. 空白病区守卫：避免覆盖已有在院/占床或非演示患者的住院数据。
    // 注：常规「重置数据（保留患者库）」会将旧世代的 3 例演示病例以 status='registered'（未分床）重放至新世代；
    // 若当前世代仅存在这 3 例演示病例的未分床重放登记且默认 3 张演示床全空，允许直接复用其待接诊登记继续编排。
    const existingAdmissions = inpatient.list(doctor).items
    if (existingAdmissions.length > 0) {
      const hasNonReusableAdmission = existingAdmissions.some(
        item => item.status !== 'registered' || item.wardId !== DEMO_WARD_ID || item.bedId !== undefined,
      )
      if (hasNonReusableAdmission) {
        throw new AuthoredCasePackError(
          'INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY',
          '当前数据世代已存在住院记录，为避免覆盖现有演练数据，请先重置演练后再准备 3 床住院监护演示病例',
          409,
        )
      }
      const existingPack = this.#deps.scenarioData.readAuthoredCasePack(actor)
      const demoDraftIds = new Set<string>(DEMO_BED_SPECS.map(spec => spec.draftId))
      const replayedDemoAdmissionIds = new Set<string>()
      for (const entry of existingPack.cases) {
        if (!demoDraftIds.has(entry.draftId) || !entry.case?.caseId) continue
        const mat = this.#deps.caseVisits.findInpatientMaterialization(actor, entry.case.caseId)
        if (mat !== undefined) replayedDemoAdmissionIds.add(mat.admissionId)
      }
      const hasForeignRegistration = existingAdmissions.some(item => !replayedDemoAdmissionIds.has(item.id))
      if (hasForeignRegistration) {
        throw new AuthoredCasePackError(
          'INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY',
          '当前数据世代已存在其他患者的住院登记，为避免覆盖现有演练数据，请先重置演练后再准备 3 床住院监护演示病例',
          409,
        )
      }
    }

    const inpatientCatalog = inpatient.catalog(wardNurse)
    const ward = inpatientCatalog.wards.find(item => item.id === DEMO_WARD_ID)
    const missingBeds = DEMO_BED_SPECS.filter(
      spec => !inpatientCatalog.beds.some(bed => bed.id === spec.bedId && bed.wardId === DEMO_WARD_ID && bed.admissionId === undefined),
    )
    if (ward === undefined || missingBeds.length > 0) {
      throw new AuthoredCasePackError(
        'INPATIENT_MONITORING_DEMO_WARD_NOT_EMPTY',
        '默认住院病区缺少 3 张空闲演示床位，请先重置演练后再准备住院监护演示病例',
        409,
      )
    }

    this.#inFlightScopes.add(scopeKey)
    try {
      // 3. 准备 PCI 目录资产 + 专病病例包
      inpatient.preparePciData(actor, { expectedEpoch: actor.epoch }, `mon-demo-pci-${actor.epoch}-${randomUUID()}`)
      const cardiorenalPack = this.#deps.scenarioData.prepareAuthoredCasePack(
        actor,
        { expectedEpoch: actor.epoch },
        `mon-demo-pack-${actor.epoch}-${randomUUID()}`,
      ).data

      const syntheticCaseIdByDraft = new Map<string, string>()
      for (const entry of cardiorenalPack.cases) {
        if (entry.case?.caseId) {
          syntheticCaseIdByDraft.set(entry.draftId, entry.case.caseId)
        }
      }

      const zhouSpec = DEMO_BED_SPECS[0]
      const zhaoSpec = DEMO_BED_SPECS[1]
      const linSpec = DEMO_BED_SPECS[2]

      const zhouCaseId = syntheticCaseIdByDraft.get(zhouSpec.draftId)
      const zhaoCaseId = syntheticCaseIdByDraft.get(zhaoSpec.draftId)
      const linCaseId = syntheticCaseIdByDraft.get(linSpec.draftId)
      if (!zhouCaseId || !zhaoCaseId || !linCaseId) {
        throw new AuthoredCasePackError(
          'INPATIENT_MONITORING_DEMO_UNAVAILABLE',
          '专病病例包缺少住院监护演示所需的 3 例合成病例',
          409,
        )
      }

      const baseVirtualIso = inpatient.virtualTime(actor)
      const advanceClockTo = (targetIso: string) => {
        const current = inpatient.virtualTime(actor)
        if (Date.parse(targetIso) <= Date.parse(current)) return
        inpatient.advanceTime(
          actor,
          { expectedVirtualTime: current, targetVirtualTime: targetIso },
          `mon-demo-clock-${targetIso}-${randomUUID()}`,
        )
      }

      // 4. T0 (+0h): 2床 赵德明（高危）、3床 林建国（低风险）入科分床、确诊与基线医嘱/检验检查
      const zhaoAdmitted = await this.#admitAndPrepareBaselineInpatient({
        admin: actor,
        bedId: zhaoSpec.bedId,
        diagnosisSpecs: [
          { codes: ['I25.103', 'I25.1'], note: '冠心病合并心功能不全及 CKD 3b 期，严密监测心肺容量负荷', role: 'primary' },
          { codes: ['I50.9'], note: '急性失代偿期容量负荷加重风险，严格控制入量并监测尿量', role: 'secondary' },
          { codes: ['N18.3', 'N18.9'], note: 'CKD 3b 期（基线 Scr 175 μmol/L，eGFR 36.1），慎用肾毒性药物与高钾风险药', role: 'secondary' },
        ],
        diagnostics,
        doctor,
        epoch: actor.epoch,
        inpatient,
        medicationHints: ['氨氯地平', '阿司匹林'],
        pharmacy,
        registrar,
        syntheticCaseId: zhaoCaseId,
        wardNurse,
      })

      const linAdmitted = await this.#admitAndPrepareBaselineInpatient({
        admin: actor,
        bedId: linSpec.bedId,
        diagnosisSpecs: [
          { codes: ['I25.103', 'I25.1'], note: '择期前降支重度狭窄冠脉评估及介入后平稳恢复', role: 'primary' },
        ],
        diagnostics,
        doctor,
        epoch: actor.epoch,
        inpatient,
        medicationHints: ['阿托伐他汀', '阿司匹林'],
        pharmacy,
        registrar,
        syntheticCaseId: linCaseId,
        wardNurse,
      })

      // 5. T1 (+5h): 3床 林建国完成冠脉造影；1床 周秀兰入科分床、确诊与基线准备
      const t1Iso = shiftShanghaiIso(baseVirtualIso, 5)
      advanceClockTo(t1Iso)
      await this.#runInpatientAngiographyProcedure({
        admissionId: linAdmitted.admissionId,
        doctor,
        inpatient,
        note: '择期冠脉造影术完成，前降支中段 85% 狭窄（FFR 0.72），术程顺利，返病房后生命体征平稳。',
        patientName: linAdmitted.patientName,
        pharmacy,
        standbyAdHocPci: false,
        wardNurse,
      })

      const zhouAdmitted = await this.#admitAndPrepareBaselineInpatient({
        admin: actor,
        bedId: zhouSpec.bedId,
        diagnosisSpecs: [
          { codes: ['I25.103', 'I25.1'], note: '冠心病临界病变拟行冠脉造影及 FFR 功能学评估', role: 'primary' },
        ],
        diagnostics,
        doctor,
        epoch: actor.epoch,
        inpatient,
        medicationHints: ['阿托伐他汀'],
        pharmacy,
        registrar,
        syntheticCaseId: zhouCaseId,
        wardNurse,
      })

      // 6. T2 (严格跨过上海午夜后的次日 08:00): 生成当日执行单 → 完成发药与 MAR 给药；1床 周秀兰阶段 1 冠脉造影（进入 standby-pci，回报 FFR=0.86）
      const t2Iso = resolveNextShanghaiDayTime(inpatient.virtualTime(actor), 8, 0)
      advanceClockTo(t2Iso)
      this.#fulfillDueInpatientExecutions(pharmacy, pharmacist, wardNurse, zhouAdmitted.admissionId)
      this.#fulfillDueInpatientExecutions(pharmacy, pharmacist, wardNurse, zhaoAdmitted.admissionId)
      this.#fulfillDueInpatientExecutions(pharmacy, pharmacist, wardNurse, linAdmitted.admissionId)

      await this.#runInpatientAngiographyProcedure({
        admissionId: zhouAdmitted.admissionId,
        doctor,
        inpatient,
        note: '阶段 1 冠脉造影及 FFR 测定完成，等待同台决策。',
        patientName: zhouAdmitted.patientName,
        pharmacy,
        standbyAdHocPci: true,
        wardNurse,
      })

      // 7. T3 (同一上海日 12:00 +08:00): 为 2床 赵德明复查次日肾功/血钾（命中 Case Truth repeat 阶段）并灌入 3 床梯度监护数据（含赵德明 7 天演变轨迹）
      const t3Iso = shiftShanghaiIso(t2Iso, 4)
      advanceClockTo(t3Iso)
      await this.#seedInpatientFollowupLabs({
        admissionId: zhaoAdmitted.admissionId,
        diagnostics,
        doctor,
        inpatient,
        labPatterns: [
          ['肌酐', '2160-0', '1700404A'],
          ['钾', '2823-3', '1700704A'],
        ],
        wardNurse,
      })
      this.#seedZhouXiulanMonitoring(cds, inpatient, doctor, wardNurse, zhouAdmitted.admissionId)
      this.#seedZhaoDemingMonitoring(cds, inpatient, doctor, wardNurse, zhaoAdmitted.admissionId)
      this.#seedLinJianguoMonitoring(cds, inpatient, doctor, wardNurse, linAdmitted.admissionId)

      const wardOverview = inpatient.readWardMonitoringOverview(doctor, DEMO_WARD_ID)
      const bedByAdmissionId = new Map(
        wardOverview.beds
          .filter(bed => bed.occupied && bed.admissionId !== null)
          .map(bed => [bed.admissionId!, bed]),
      )

      const resolveTier = (admissionId: string): 'high' | 'medium' | 'watch' | 'low' => {
        const tier = bedByAdmissionId.get(admissionId)?.riskTier
        return tier === 'high' || tier === 'medium' || tier === 'watch' || tier === 'low' ? tier : 'low'
      }

      const summary = inpatientMonitoringDemoSummarySchema.parse({
        beds: [
          {
            admissionId: zhouAdmitted.admissionId,
            bedId: zhouSpec.bedId,
            bedName: bedByAdmissionId.get(zhouAdmitted.admissionId)?.bedName ?? '1床',
            draftId: zhouSpec.draftId,
            patientId: zhouAdmitted.patientId,
            patientName: zhouAdmitted.patientName,
            riskTier: resolveTier(zhouAdmitted.admissionId),
            scenarioLabelZh: zhouSpec.scenarioLabelZh,
          },
          {
            admissionId: zhaoAdmitted.admissionId,
            bedId: zhaoSpec.bedId,
            bedName: bedByAdmissionId.get(zhaoAdmitted.admissionId)?.bedName ?? '2床',
            draftId: zhaoSpec.draftId,
            patientId: zhaoAdmitted.patientId,
            patientName: zhaoAdmitted.patientName,
            riskTier: resolveTier(zhaoAdmitted.admissionId),
            scenarioLabelZh: zhaoSpec.scenarioLabelZh,
          },
          {
            admissionId: linAdmitted.admissionId,
            bedId: linSpec.bedId,
            bedName: bedByAdmissionId.get(linAdmitted.admissionId)?.bedName ?? '3床',
            draftId: linSpec.draftId,
            patientId: linAdmitted.patientId,
            patientName: linAdmitted.patientName,
            riskTier: resolveTier(linAdmitted.admissionId),
            scenarioLabelZh: linSpec.scenarioLabelZh,
          },
        ],
        virtualTime: inpatient.virtualTime(actor),
        wardId: ward.id,
        wardName: ward.name,
      })

      return this.#deps.commands.execute({
        context: actor,
        contextRequirement: 'current',
        dataSchema: inpatientMonitoringDemoSummarySchema,
        expectedVersions: {},
        idempotencyKey,
        idempotencyScope: 'epoch',
        input: { expectedEpoch: input.expectedEpoch },
        operation: 'admin.inpatient-monitoring-demo.prepare',
      }, () => ({
        data: summary,
        effects: summary.beds.map(bed => ({
          kind: 'created' as const,
          reference: `Encounter/${bed.admissionId}`,
          versionId: '1',
        })),
      }))
    } finally {
      this.#inFlightScopes.delete(scopeKey)
    }
  }

  async #admitAndPrepareBaselineInpatient(input: {
    readonly admin: ActorContext
    readonly bedId: string
    readonly diagnosisSpecs: ReadonlyArray<{
      readonly codes: readonly string[]
      readonly note: string
      readonly role: 'primary' | 'secondary'
    }>
    readonly diagnostics: DiagnosticsPort
    readonly doctor: ActorContext
    readonly epoch: string
    readonly inpatient: InpatientPort
    readonly medicationHints: readonly string[]
    readonly pharmacy: PharmacyPort
    readonly registrar: ActorContext
    readonly syntheticCaseId: string
    readonly wardNurse: ActorContext
  }): Promise<{ readonly admissionId: string; readonly patientId: string; readonly patientName: string }> {
    const syntheticCase = this.#deps.scenarioData.getSyntheticCase(input.admin, input.syntheticCaseId)
    const existingMat = this.#deps.caseVisits.findInpatientMaterialization(input.doctor, syntheticCase.caseId)
    const admissionId = existingMat !== undefined
      ? existingMat.admissionId
      : this.#deps.caseVisits.startInpatient({
          caseId: syntheticCase.caseId,
          context: input.registrar,
          idempotencyKey: `mon-demo-start-${input.bedId}-${randomUUID()}`,
          request: {
            activeBriefRevision: syntheticCase.activeBriefRevision!,
            expectedCaseRevision: syntheticCase.revision,
            expectedEpoch: input.epoch,
            wardId: DEMO_WARD_ID,
          },
        }).data.admissionId
    const registered = input.inpatient.detail(input.registrar, admissionId)
    const received = input.inpatient.assignBed(
      input.wardNurse,
      {
        admissionId,
        bedId: input.bedId,
        encounterVersion: registered.admission.versionId,
      },
      `mon-demo-bed-${input.bedId}-${randomUUID()}`,
      'receive',
    ).data.admission

    // 1. 确认住院诊断
    const clinicalCatalog = input.pharmacy.inpatientClinicalCatalog(input.doctor)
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
      input.inpatient.confirmDiagnosis(
        input.doctor,
        {
          admissionId,
          encounterVersion: received.versionId,
          entries: diagEntries,
          expectedRevision: 0,
        },
        `mon-demo-diag-${input.bedId}-${randomUUID()}`,
      )
    }

    // 2. 开具并核对长期基础药嘱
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
        const detailForOrder = input.inpatient.detail(input.doctor, admissionId)
        const issuedOrder = input.pharmacy.issueInpatientOrder(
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
          `mon-demo-med-${input.bedId}-${med.id}-${randomUUID()}`,
        ).data
        const createdOrder = issuedOrder.orders[issuedOrder.orders.length - 1]
        if (createdOrder !== undefined) {
          input.pharmacy.actionInpatientOrder(
            input.wardNurse,
            {
              admissionId,
              expectedOrderVersion: createdOrder.version,
              orderId: createdOrder.id,
            },
            `mon-demo-med-verify-${input.bedId}-${createdOrder.id}-${randomUUID()}`,
            'verify',
          )
        }
      } catch {
        // 个别目录项触发红线或暂不可开具时跳过，不影响基线初始化
      }
    }

    // 3. 基线检验检查（严格限定专病病例包 Case Truth 已涵盖的 6 项检验 + 心电图 + 心超）
    await this.#seedInpatientBaselineInvestigations({
      admissionId,
      diagnostics: input.diagnostics,
      doctor: input.doctor,
      inpatient: input.inpatient,
      wardNurse: input.wardNurse,
    })

    return {
      admissionId,
      patientId: registered.admission.patientId,
      patientName: registered.admission.patientName,
    }
  }

  async #seedInpatientBaselineInvestigations(input: {
    readonly admissionId: string
    readonly diagnostics: DiagnosticsPort
    readonly doctor: ActorContext
    readonly inpatient: InpatientPort
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const catalog = await input.diagnostics.inpatientInvestigationCatalog(input.doctor)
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
        const detail = input.inpatient.detail(input.doctor, input.admissionId)
        await input.diagnostics.issueInpatientInvestigation(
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
          `mon-demo-lab-issue-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过不可开立目录项
      }
    }

    for (const item of targetExams) {
      try {
        const detail = input.inpatient.detail(input.doctor, input.admissionId)
        await input.diagnostics.issueInpatientInvestigation(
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
          `mon-demo-exam-issue-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过不可用检查
      }
    }

    const issuedSnapshot = input.diagnostics.readInpatientInvestigations(input.wardNurse, input.admissionId)
    const sentSet = new Set(issuedSnapshot.sent.map(entry => entry.requestId))
    const unsentRequests = [
      ...issuedSnapshot.laboratoryRequests,
      ...issuedSnapshot.examinationRequests,
    ].filter(req => req.status === 'issued' && !sentSet.has(req.id))

    for (const req of unsentRequests) {
      try {
        input.diagnostics.actionInpatientInvestigation(
          input.wardNurse,
          {
            admissionId: input.admissionId,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `mon-demo-inv-send-${req.id}-${randomUUID()}`,
          'send',
        )
      } catch {
        // 跳过状态已变化申请
      }
    }

    await this.#deps.dispatchPending()

    const reportedSnapshot = input.diagnostics.readInpatientInvestigations(input.doctor, input.admissionId)
    const reportedRequests = [
      ...reportedSnapshot.laboratoryRequests,
      ...reportedSnapshot.examinationRequests,
    ].filter(req => req.status === 'reported' && req.report !== undefined && req.report.acknowledgement === undefined)

    for (const req of reportedRequests) {
      if (req.report === undefined) continue
      try {
        await input.diagnostics.acknowledgeInpatientInvestigation(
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
          `mon-demo-inv-ack-${req.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过已签收报告
      }
    }
  }

  async #seedInpatientFollowupLabs(input: {
    readonly admissionId: string
    readonly diagnostics: DiagnosticsPort
    readonly doctor: ActorContext
    readonly inpatient: InpatientPort
    readonly labPatterns: ReadonlyArray<readonly string[]>
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const catalog = await input.diagnostics.inpatientInvestigationCatalog(input.doctor)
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
        const detail = input.inpatient.detail(input.doctor, input.admissionId)
        await input.diagnostics.issueInpatientInvestigation(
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
          `mon-demo-followup-lab-${input.admissionId}-${item.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过不可开立项
      }
    }

    const issuedSnapshot = input.diagnostics.readInpatientInvestigations(input.wardNurse, input.admissionId)
    const sentSet = new Set(issuedSnapshot.sent.map(entry => entry.requestId))
    const unsentLabs = issuedSnapshot.laboratoryRequests.filter(req => req.status === 'issued' && !sentSet.has(req.id))
    for (const req of unsentLabs) {
      try {
        input.diagnostics.actionInpatientInvestigation(
          input.wardNurse,
          {
            admissionId: input.admissionId,
            expectedRequestVersion: req.version,
            requestId: req.id,
            serviceRequestVersion: req.serviceRequestVersion,
            taskVersion: req.taskVersion,
          },
          `mon-demo-followup-send-${req.id}-${randomUUID()}`,
          'send',
        )
      } catch {
        // 跳过已送检申请
      }
    }

    await this.#deps.dispatchPending()

    const reportedSnapshot = input.diagnostics.readInpatientInvestigations(input.doctor, input.admissionId)
    const unacked = reportedSnapshot.laboratoryRequests.filter(
      req => req.status === 'reported' && req.report !== undefined && req.report.acknowledgement === undefined,
    )
    for (const req of unacked) {
      if (req.report === undefined) continue
      try {
        await input.diagnostics.acknowledgeInpatientInvestigation(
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
          `mon-demo-followup-ack-${req.id}-${randomUUID()}`,
        )
      } catch {
        // 跳过已签收报告
      }
    }
  }

  #fulfillDueInpatientExecutions(
    pharmacy: PharmacyPort,
    pharmacist: ActorContext,
    wardNurse: ActorContext,
    admissionId: string,
  ): void {
    const pharmacyState = pharmacy.readInpatientPharmacy(pharmacist, admissionId)
    const orderById = new Map(pharmacyState.orders.map(order => [order.id, order]))
    const pendingExecutions = pharmacyState.executions.filter(exec => exec.status === 'pending')

    for (const exec of pendingExecutions) {
      const order = orderById.get(exec.orderId)
      if (order === undefined) continue
      const latestPharmacy = pharmacy.readInpatientPharmacy(pharmacist, admissionId)
      const med = latestPharmacy.medications.find(item => item.id === order.catalogItemId)
      const lot = med?.lots.find(item => item.quantityOnHand >= order.doseQuantity) ?? med?.lots[0]
      if (lot === undefined) continue
      try {
        const dispensed = pharmacy.dispenseInpatientExecution(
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
          `mon-demo-dispense-${exec.id}-${randomUUID()}`,
        ).data
        const updatedExec = dispensed.executions.find(item => item.id === exec.id)
        if (updatedExec !== undefined && updatedExec.status === 'dispensed') {
          pharmacy.administerInpatientExecution(
            wardNurse,
            {
              admissionId,
              executionId: updatedExec.id,
              expectedExecutionVersion: updatedExec.version,
            },
            `mon-demo-admin-${updatedExec.id}-${randomUUID()}`,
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
    readonly inpatient: InpatientPort
    readonly note: string
    readonly patientName: string
    readonly pharmacy: PharmacyPort
    readonly standbyAdHocPci: boolean
    readonly wardNurse: ActorContext
  }): Promise<void> {
    const surgeryCatalog = input.inpatient.surgeryCatalog(input.doctor)
    const angioProc = surgeryCatalog.procedures.find(item => item.coding.code === '88.5500')
    if (angioProc === undefined) return

    const detailForSurgery = input.inpatient.detail(input.doctor, input.admissionId)
    // 实时虚拟时钟会随系统墙钟毫秒递增，按当前虚拟时间加 5 分钟余量排程，避免 INPATIENT_SURGERY_TIME_CONFLICT。
    const plannedFor = shiftShanghaiIso(input.inpatient.virtualTime(input.doctor), 5 / 60)
    const req = input.inpatient.requestSurgery(
      input.doctor,
      {
        admissionId: input.admissionId,
        anesthesiaMethod: 'local-infiltration',
        catalogVersion: angioProc.version,
        encounterVersion: detailForSurgery.admission.versionId,
        locationId: 'location-catheterization-lab',
        plannedFor,
        preopOrderPolicy: 'continue-active',
        procedureId: angioProc.id,
        reason: input.standbyAdHocPci
          ? '冠状动脉造影及 FFR 功能学评估，必要时同台 PCI'
          : '择期冠状动脉造影术及功能学评估',
        standbyAdHocPci: input.standbyAdHocPci,
        surgeonPractitionerId: input.doctor.practitionerId ?? 'practitioner-inpatient-doctor',
        surgeryType: 'elective',
      },
      `mon-demo-cag-req-${input.admissionId}-${randomUUID()}`,
    ).data.requests[0]
    if (req === undefined) return

    const preop = input.inpatient.prepareSurgery(
      input.wardNurse,
      {
        admissionId: input.admissionId,
        expectedRequestVersion: req.version,
        note: '术前双侧桡动脉搏动、过敏史及生命体征核对无误',
        requestId: req.id,
      },
      `mon-demo-cag-preop-${input.admissionId}-${randomUUID()}`,
      'check-preop',
    ).data.requests[0]!

    const clinical = input.pharmacy.readInpatientClinical(input.doctor, input.admissionId)
    const consented = input.inpatient.confirmSurgeryConsent(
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
      `mon-demo-cag-consent-${input.admissionId}-${randomUUID()}`,
    ).data.requests[0]!

    const pkg = surgeryCatalog.medicationPackages.find(item => item.id === 'catheterization-contrast-anticoagulation')
    input.inpatient.executeSurgery(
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
      `mon-demo-cag-exec-${input.admissionId}-${randomUUID()}`,
    )

    await this.#deps.dispatchPending()
  }

  #seedZhouXiulanMonitoring(
    cds: CdsPort,
    inpatient: InpatientPort,
    doctor: ActorContext,
    wardNurse: ActorContext,
    admissionId: string,
  ): void {
    const nowVirtualIso = inpatient.virtualTime(doctor)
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
      const detailForVitals = inpatient.detail(snap.actor, admissionId)
      cds.recordInpatientVitalSigns(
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
        `mon-demo-zhou-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = inpatient.detail(wardNurse, admissionId).admission.versionId
    const fluidSeeds = [
      { category: 'oral' as const, direction: 'intake' as const, note: '入院后常规饮水与流质饮食', recordedAt: offsetShanghaiIso(-16), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '夜班前自主排尿通畅，色淡黄', recordedAt: offsetShanghaiIso(-14), volumeMl: 550 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '冠脉造影围术期 0.9% 氯化钠注射液水化', recordedAt: offsetShanghaiIso(-3), volumeMl: 500 },
      { category: 'oral' as const, direction: 'intake' as const, note: '术后鼓励经口温水补液促进造影剂排泄', recordedAt: offsetShanghaiIso(-1.5), volumeMl: 600 },
      { category: 'urine' as const, direction: 'output' as const, note: '术后自主排尿两次，色清无尿潴留', recordedAt: offsetShanghaiIso(-0.5), volumeMl: 850 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      inpatient.recordFluidIo(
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
        `mon-demo-zhou-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '术前空腹末梢血糖正常', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 6.2 },
      { note: '术后进食后 2h 复测，处于住院目标区间', recordedAt: offsetShanghaiIso(-1), slot: 'post-breakfast' as const, valueMmolL: 8.6 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `mon-demo-zhou-glucose-${i}-${randomUUID()}`,
      )
    }

    inpatient.recordDailyCare(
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
      `mon-demo-zhou-care-0-${randomUUID()}`,
    )

    inpatient.recordDailyCare(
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
      `mon-demo-zhou-care-1-${randomUUID()}`,
    )
  }

  #seedZhaoDemingMonitoring(
    cds: CdsPort,
    inpatient: InpatientPort,
    doctor: ActorContext,
    wardNurse: ActorContext,
    admissionId: string,
  ): void {
    const nowVirtualIso = inpatient.virtualTime(doctor)
    const offsetShanghaiIso = (hoursDelta: number) => shiftShanghaiIso(nowVirtualIso, hoursDelta)

    // 2床 赵德明（7 天连续演变样本 → 高危 MEWS 4）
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
      const detailForVitals = inpatient.detail(snap.actor, admissionId)
      cds.recordInpatientVitalSigns(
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
        `mon-demo-zhao-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = inpatient.detail(wardNurse, admissionId).admission.versionId
    const fluidSeeds = [
      // D-6: 净平衡 -50 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 1 日低盐饮水与进食', recordedAt: offsetShanghaiIso(-148), volumeMl: 1100 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 1 日维持输液', recordedAt: offsetShanghaiIso(-144), volumeMl: 500 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 1 日自主排尿通畅', recordedAt: offsetShanghaiIso(-140), volumeMl: 1650 },
      // D-5: 净平衡 +100 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 2 日经口饮水与饮食', recordedAt: offsetShanghaiIso(-124), volumeMl: 1150 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 2 日常规静脉给药', recordedAt: offsetShanghaiIso(-120), volumeMl: 500 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 2 日 24h 尿量尚可', recordedAt: offsetShanghaiIso(-116), volumeMl: 1550 },
      // D-4: 净平衡 +250 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 3 日经口入量', recordedAt: offsetShanghaiIso(-100), volumeMl: 1100 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 3 日静脉输液', recordedAt: offsetShanghaiIso(-96), volumeMl: 550 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 3 日尿量略减', recordedAt: offsetShanghaiIso(-92), volumeMl: 1400 },
      // D-3: 净平衡 +370 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 4 日经口入量', recordedAt: offsetShanghaiIso(-76), volumeMl: 1050 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 4 日静脉输液', recordedAt: offsetShanghaiIso(-72), volumeMl: 600 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 4 日尿量继续减少', recordedAt: offsetShanghaiIso(-68), volumeMl: 1280 },
      // D-2: 净平衡 +500 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '第 5 日经口入量', recordedAt: offsetShanghaiIso(-52), volumeMl: 1000 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '第 5 日静脉补液', recordedAt: offsetShanghaiIso(-48), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '第 5 日尿量偏少，开始精准集尿', recordedAt: offsetShanghaiIso(-44), volumeMl: 1150 },
      // D-1: 净平衡 +600 mL
      { category: 'oral' as const, direction: 'intake' as const, note: '昨日经口饮水与进食', recordedAt: offsetShanghaiIso(-20), volumeMl: 900 },
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '昨日等渗盐水慢速静脉补液', recordedAt: offsetShanghaiIso(-18), volumeMl: 650 },
      { category: 'urine' as const, direction: 'output' as const, note: '昨日总尿量偏少', recordedAt: offsetShanghaiIso(-14), volumeMl: 950 },
      // D0: 净平衡 +1570 mL（少尿 380 mL）
      { category: 'iv-infusion' as const, direction: 'intake' as const, note: '今日静脉输液（含水化液）', recordedAt: offsetShanghaiIso(-6), volumeMl: 1100 },
      { category: 'oral' as const, direction: 'intake' as const, note: '今日经口饮水与流食', recordedAt: offsetShanghaiIso(-3), volumeMl: 850 },
      { category: 'urine' as const, direction: 'output' as const, note: '今日累计尿量明显减少，触发少尿提醒', recordedAt: offsetShanghaiIso(-0.5), volumeMl: 380 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      inpatient.recordFluidIo(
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
        `mon-demo-zhao-fluid-${i}-${randomUUID()}`,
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
      inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `mon-demo-zhao-glucose-${i}-${randomUUID()}`,
      )
    }

    inpatient.recordDailyCare(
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
      `mon-demo-zhao-care-base-${randomUUID()}`,
    )

    inpatient.recordDailyCare(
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
      `mon-demo-zhao-care-0-${randomUUID()}`,
    )

    inpatient.recordDailyCare(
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
      `mon-demo-zhao-care-1-${randomUUID()}`,
    )
  }

  #seedLinJianguoMonitoring(
    cds: CdsPort,
    inpatient: InpatientPort,
    doctor: ActorContext,
    wardNurse: ActorContext,
    admissionId: string,
  ): void {
    const nowVirtualIso = inpatient.virtualTime(doctor)
    const offsetShanghaiIso = (hoursDelta: number) => shiftShanghaiIso(nowVirtualIso, hoursDelta)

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
      const detailForVitals = inpatient.detail(snap.actor, admissionId)
      cds.recordInpatientVitalSigns(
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
        `mon-demo-lin-vitals-${i}-${randomUUID()}`,
      )
    }

    const monitoringEncounterVersion = inpatient.detail(wardNurse, admissionId).admission.versionId
    const fluidSeeds = [
      { category: 'oral' as const, direction: 'intake' as const, note: '术后正常饮食饮水', recordedAt: offsetShanghaiIso(-8), volumeMl: 1650 },
      { category: 'urine' as const, direction: 'output' as const, note: '自主排尿通畅，色清量足', recordedAt: offsetShanghaiIso(-1), volumeMl: 1550 },
    ]
    for (let i = 0; i < fluidSeeds.length; i += 1) {
      const seed = fluidSeeds[i]!
      inpatient.recordFluidIo(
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
        `mon-demo-lin-fluid-${i}-${randomUUID()}`,
      )
    }

    const glucoseSeeds = [
      { note: '空腹末梢血糖正常', recordedAt: offsetShanghaiIso(-5), slot: 'fasting' as const, valueMmolL: 5.6 },
      { note: '早餐后 2h 血糖正常', recordedAt: offsetShanghaiIso(-2), slot: 'post-breakfast' as const, valueMmolL: 7.2 },
    ]
    for (let i = 0; i < glucoseSeeds.length; i += 1) {
      const seed = glucoseSeeds[i]!
      inpatient.recordGlucose(
        wardNurse,
        {
          admissionId,
          encounterVersion: monitoringEncounterVersion,
          note: seed.note,
          recordedAt: seed.recordedAt,
          slot: seed.slot,
          valueMmolL: seed.valueMmolL,
        },
        `mon-demo-lin-glucose-${i}-${randomUUID()}`,
      )
    }

    inpatient.recordDailyCare(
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
      `mon-demo-lin-care-0-${randomUUID()}`,
    )

    inpatient.recordDailyCare(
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
        sbarSummary: '住院医师查房：患者术后恢复平稳，MEWS 0 分，生命体征、肾功能及穿刺点均佳，继续阿司匹林及他汀二级预防，拟完善出院前评估与随访宣教。',
        skinStatus: 'intact',
      },
      `mon-demo-lin-care-1-${randomUUID()}`,
    )
  }
}
