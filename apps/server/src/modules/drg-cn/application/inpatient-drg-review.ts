import {
  inpatientDrgRecordChecksSchema,
  inpatientDrgReviewBasisSchema,
  inpatientDrgReviewHandoffInputSchema,
  inpatientDrgReviewIssueSchema,
  inpatientDrgReviewSchema,
  inpatientDrgReviewTodoActionInputSchema,
  inpatientDrgReviewTodoSchema,
  type InpatientDrgRecordChecks,
  type InpatientDrgReviewBasis,
} from '@clinmesh/contracts/inpatient-drg-review'
import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientRecordSnapshotSchema } from '@clinmesh/contracts/inpatient-record'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import {
  WorkspaceContextError,
  type ActorContext,
  type CommandExecutor,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import { isDomainCodedError, type BillingPort } from '../../billing/ports.ts'
import { DRG_GROUPING_ISSUE_KINDS } from '../domain/drg-helpers.ts'
import type { DrgRepository } from '../infra/drg-repository.ts'
import {
  DrgCnError,
  type DrgInpatientContextPort,
  type DrgRuntimeContextPort,
  type InpatientDrgAgentView,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'
import type { InpatientDrgFollowup } from './inpatient-drg-followup.ts'
import type { InpatientDrg } from './inpatient-drg.ts'

export interface InpatientDrgReviewDeps {
  readonly repository: DrgRepository
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
  readonly billing: BillingPort
  readonly drg: InpatientDrg
  readonly followup: InpatientDrgFollowup
  readonly readAgent?: (context: ActorContext, admissionId: string) => InpatientDrgAgentView
  readonly subscribeToCommands?: boolean
}

/** 术后核查保存依据与岗位处置；正式临床、收费及分组仍由原 owner 拥有。 */
export class InpatientDrgReview {
  readonly #unsubscribe: () => void
  #readAgent: ((context: ActorContext, admissionId: string) => InpatientDrgAgentView) | undefined

  constructor(private readonly deps: InpatientDrgReviewDeps) {
    this.#readAgent = deps.readAgent
    this.#unsubscribe = deps.subscribeToCommands === false
      ? () => undefined
      : deps.commands.subscribe((context, effects) => {
          if (effects.length > 0) this.refreshPending(context.workspaceId, context.epoch)
        })
  }

  attachAgentReader(reader: (context: ActorContext, admissionId: string) => InpatientDrgAgentView): void {
    this.#readAgent = reader
  }

  close(): void {
    this.#unsubscribe()
  }

  #state(context: RepositoryContext, admissionId: string) {
    return this.deps.repository.findReviewState(context, admissionId)
  }

  #todos(context: RepositoryContext, admissionId: string) {
    return this.deps.repository.listReviewTodos(context, admissionId)
      .map((row) => ({ ...row, issue: inpatientDrgReviewIssueSchema.parse(JSON.parse(row.issue_json)) }))
  }

  /** 直接读取当前正式事实；跟进任务、待办和模型均不是查询前置。 */
  recordChecks(context: ActorContext, admissionId: string): InpatientDrgRecordChecks {
    return this.deps.runtimeContext.transaction(() => {
      const checks = this.#recordChecks(context, admissionId)
      if (checks.status === 'frozen') return checks
      this.refreshPending(context.workspaceId, context.epoch)
      const state = this.#state(context, admissionId)
      const basis = state?.snapshot_json ? inpatientDrgReviewBasisSchema.parse(JSON.parse(state.snapshot_json)) : undefined
      if (!basis) return checks
      const sources = [...checks.sources]
      const materialIssues = basis.issues.filter((issue) => !DRG_GROUPING_ISSUE_KINDS.has(issue.kind))
      for (const issue of materialIssues) {
        for (const reference of issue.evidence) {
          if (!sources.some((source) => source.reference === reference)) {
            sources.push({
              reference,
              target: issue.ownerRole === 'medical-records' ? 'record' : 'surgery',
              display: `${issue.procedureDisplay ?? '本次住院'}：${issue.display}`.slice(0, 2000),
            })
          }
        }
      }
      return inpatientDrgRecordChecksSchema.parse({
        ...checks,
        issues: [...materialIssues, ...checks.issues],
        sources,
        fingerprint: canonicalJsonHash({ recordChecks: checks.fingerprint, materialIssues }),
      })
    })
  }

  #recordChecks(
    context: ActorContext,
    admissionId: string,
    evaluated?: InpatientDrgRecordChecks['simulation'],
  ): InpatientDrgRecordChecks {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'medical-records'])
    const admission = this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    const surgery = this.deps.inpatientContext.readSurgery(context, admissionId)
    const diagnosis = this.deps.inpatientContext.readOrderDiagnosis(context, admissionId)
    const revision = this.deps.inpatientContext.readLatestRecordRevision(context, admissionId)
    const primaryId = revision
      ? inpatientRecordSnapshotSchema.parse(JSON.parse(revision.snapshot_json)).clinical.mainProcedureExecutionId
      : null
    const primary = surgery.executions.find((item) => item.id === primaryId)
    const frozen = admission.recordStatus === 'archived'
    const sources: InpatientDrgRecordChecks['sources'] = [
      {
        reference: `InpatientRecord/${admissionId}/revision/${revision?.revision ?? 0}`,
        target: 'record',
        display: `首页主操作：${primary ? `${primary.actualProcedure.coding.display}（${primary.actualProcedure.coding.code}）` : '尚未选择'}`,
      },
      ...diagnosis.entries.map((item) => ({
        reference: `Condition/${item.conditionId}`,
        target: 'orders' as const,
        display: `${item.role === 'primary' ? '主诊断' : '其他诊断'}：${item.coding.display}（${item.coding.code}）`,
      })),
      ...surgery.executions.map((item) => ({
        reference: `Procedure/${item.id}`,
        target: 'surgery' as const,
        display: `实际操作：${item.actualProcedure.coding.display}（${item.actualProcedure.coding.code}）`,
      })),
      ...surgery.inProgress.map((item) => ({
        reference: `Procedure/${item.id}`,
        target: 'surgery' as const,
        display: `术中实际操作（参与计划推演，尚未完成）：${item.actualProcedure.coding.display}（${item.actualProcedure.coding.code}）`,
      })),
      ...surgery.requests.flatMap((item) => {
        if (item.status === 'requested' || item.status === 'ready') {
          return [{
            reference: `ServiceRequest/${item.id}/version/${item.version}`,
            target: 'surgery' as const,
            display: `计划操作：${item.plannedProcedure.coding.display}（${item.plannedProcedure.coding.code}），${item.reason.slice(0, 1000)}`,
          }]
        }
        if (item.status === 'standby-pci' && item.adHocPci?.status === 'converted') {
          return [{
            reference: `ServiceRequest/${item.id}/version/${item.version}`,
            target: 'surgery' as const,
            display: `计划操作（同台转行）：${item.adHocPci.procedure.coding.display}（${item.adHocPci.procedure.coding.code}），${item.adHocPci.note.slice(0, 1000)}`,
          }]
        }
        return []
      }),
    ]
    const issues: InpatientDrgRecordChecks['issues'] = []
    const missing: string[] = []
    let simulation: InpatientDrgRecordChecks['simulation'] = evaluated ?? null
    let frozenGrouping: InpatientDrgRecordChecks['frozenGrouping'] = null
    if (frozen) {
      try {
        frozenGrouping = this.deps.drg.pregroup(context, admissionId)
      } catch (error) {
        if (!isDomainCodedError(error) || error.code !== 'DRG_FROZEN_RESULT_MISSING') throw error
        missing.push(error.message)
      }
    } else {
      try {
        if (evaluated === undefined) simulation = this.deps.drg.simulate(context, admissionId, undefined)
      } catch (error) {
        if (!isDomainCodedError(error) || error.code !== 'DRG_RULES_NOT_CONFIGURED') throw error
        missing.push(error.message)
      }
      const pci = surgery.executions.filter((item) => pciSelectionProcedureCodes.includes(item.actualProcedure.coding.code))
      if (pci.length > 0 && (!primary || !pciSelectionProcedureCodes.includes(primary.actualProcedure.coding.code))) {
        issues.push({
          key: 'primary-procedure-difference',
          kind: 'primary-procedure-difference',
          ownerRole: 'medical-records',
          materialId: null,
          display: '实际 PCI 与首页主操作选择需核对',
          plannedQuantity: null,
          actualQuantity: null,
          explanation: `已记录实际 PCI；${sources[0]!.display}。请根据原记录核实主操作选择，系统不判定选择错误，也不自动改写首页。`,
          evidence: [sources[0]!.reference, ...pci.map((item) => `Procedure/${item.id}`)],
        })
      }
      if (
        !simulation
        || simulation.grouping.formal.status !== 'grouped'
        || (simulation.grouping.projected !== null && simulation.grouping.projected.status !== 'grouped')
      ) {
        const reason = [simulation?.grouping.formal.reason, simulation?.grouping.projected?.reason, ...missing]
          .filter(Boolean)
          .join('；')
        issues.push({
          key: 'grouping-incomplete',
          kind: 'grouping-incomplete',
          ownerRole: 'medical-records',
          materialId: null,
          display: '分组记录缺项或编码不兼容',
          plannedQuantity: null,
          actualQuantity: null,
          explanation: reason.slice(0, 2000) || '正式诊断、实际主操作或计划分组依据不完整，请在原记录核对。',
          evidence: sources.map((item) => item.reference).slice(0, 99),
        })
      }
      const formal = simulation?.grouping.formal
      const projected = simulation?.grouping.projected
      if (formal?.status === 'grouped' && projected?.status === 'grouped' && formal.drgCode !== projected.drgCode) {
        issues.push({
          key: 'grouping-difference',
          kind: 'grouping-difference',
          ownerRole: 'medical-records',
          materialId: null,
          display: '正式分组与计划推演不同',
          plannedQuantity: null,
          actualQuantity: null,
          explanation: `正式事实分组 ${formal.drgCode}；若当前计划实施的推演分组 ${projected.drgCode}。计划与预留不改变正式病组，请分别核对诊断、实际主操作和计划依据。`,
          evidence: sources.map((item) => item.reference).slice(0, 99),
        })
      }
    }
    const rules = frozenGrouping ?? simulation
    if (rules) {
      sources.push({
        reference: `DrgRules/${canonicalJsonHash({ id: rules.rulesId, version: rules.rulesVersion })}`,
        target: 'drg',
        display: `分组规则：${rules.rulesId} / ${rules.rulesVersion}`,
      })
    }
    // 每项说明只引用已公开的来源；分组说明同时保留规则身份。
    for (const issue of issues) {
      if (simulation && (issue.kind === 'grouping-difference' || issue.kind === 'grouping-incomplete')) {
        issue.evidence.push(sources.at(-1)!.reference)
      }
    }
    const grouping = frozenGrouping?.result ?? simulation?.grouping.formal
    const paymentReference = frozen ? frozenGrouping?.paymentEstimate : simulation?.paymentReference
    const paymentStatus = grouping?.status !== 'grouped'
      ? 'grouping-incomplete'
      : paymentReference == null
        ? 'missing'
        : 'available'
    const paymentMessage = frozen
      ? frozenGrouping === null
        ? '病案已归档，未形成冻结分组，请核对原归档记录。'
        : paymentStatus === 'missing'
          ? '病案已归档，冻结分组成功，金额暂不可估：归档时未保留适用的医院支付参考。'
          : paymentStatus === 'available'
            ? '病案已归档，使用原冻结分组及医院支付参考。'
            : '病案已归档，冻结分组未完成，暂不估算医院支付参考。'
      : paymentStatus === 'missing'
        ? '分组成功，金额暂不可估：缺少适用的医院支付参数。'
        : paymentStatus === 'available'
          ? '医院支付参考可估，与患者医保待遇及正式费用分别核对。'
          : '分组尚未完成，暂不估算医院支付参考。'
    const basis = {
      admissionId,
      encounterVersion: surgery.encounterVersion,
      status: frozen
        ? ('frozen' as const)
        : issues.some((item) => item.kind === 'grouping-incomplete')
          ? ('incomplete' as const)
          : ('complete' as const),
      simulation,
      frozenGrouping,
      issues,
      sources,
      paymentStatus,
      paymentMessage,
      missing,
      costs: frozen ? null : this.deps.billing.readInpatientCosts(context, admissionId, undefined, simulation),
      usage: frozen ? [] : this.deps.billing.readInpatientSurgeryUsage(context, admissionId),
    }
    return inpatientDrgRecordChecksSchema.parse({
      ...basis,
      fingerprint: canonicalJsonHash({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        diagnosisRevision: diagnosis.revision,
        ...basis,
        frozenGrouping: frozen ? frozenGrouping : undefined,
        simulation: simulation ? { ...simulation, evaluatedAt: undefined } : null,
      }),
    })
  }

  readRecordChecks(context: ActorContext, admissionId: string) {
    try {
      const result = this.recordChecks(context, admissionId)
      this.deps.commands.auditRead(context, 'inpatient.drg.record-checks.read', { admissionId }, 'success')
      return result
    } catch (error) {
      try {
        this.deps.commands.auditRead(context, 'inpatient.drg.record-checks.read', { admissionId }, 'failed')
      } catch {
        /* Preserve the original rejection. */
      }
      throw error
    }
  }

  #materialBasis(context: RepositoryContext, admissionId: string): InpatientDrgReviewBasis | undefined {
    const executions = this.deps.inpatientContext.readSurgeryExecutionFacts(context, admissionId, 'completed')
    if (executions.length === 0) return undefined
    const scoped = executions.map((execution) => ({
      execution,
      planBasis: this.deps.billing.materialPlansForRequestFacts(
        context,
        admissionId,
        execution.requestId,
        execution.executionStage ?? 'primary',
      ),
    })).filter(({ execution, planBasis }) => (
      pciSelectionProcedureCodes.includes(execution.actualProcedure.coding.code)
      || planBasis.history.length > 0
      || planBasis.status === 'unverifiable'
    ))
    const clinicalExecutions = new Set(scoped.map((item) => item.execution.id))
    const charges = this.deps.inpatientContext.readOrderChargeFacts(context as ActorContext, admissionId).charges
    const issues: z.infer<typeof inpatientDrgReviewIssueSchema>[] = []
    const comparisons: InpatientDrgReviewBasis['comparisons'] = []
    for (const { execution, planBasis } of scoped) {
      const plan = planBasis.history.find((item) => item.reference === planBasis.effectiveReference)
      const scope = {
        requestId: execution.requestId,
        executionId: execution.id,
        ...(execution.executionStage === 'ad-hoc-pci' ? { surgeryStage: 'ad-hoc-pci' as const } : {}),
        procedureDisplay: execution.actualProcedure.coding.display,
      }
      const planRef = plan?.reference ?? `ServiceRequest/${execution.requestId}`
      if (!plan) {
        issues.push({
          ...scope,
          key: `${planBasis.status === 'conflict' ? 'plan-conflict' : 'missing-plan'}:${execution.id}`,
          kind: planBasis.status === 'conflict' ? 'plan-conflict' : 'missing-plan',
          ownerRole: 'inpatient-doctor',
          materialId: null,
          display: planBasis.status === 'conflict'
            ? '术前确认来源冲突，请核实'
            : planBasis.status === 'unverifiable'
              ? '历史术前确认缺少可核验快照'
              : '缺少术前确认清单',
          plannedQuantity: null,
          actualQuantity: null,
          explanation: planBasis.status === 'conflict'
            ? '本手术同时存在单次清单和持续跟进的确认，未建立跨来源取代关系；请核实两份原记录，不自动合并或选择其中一份。'
            : planBasis.status === 'unverifiable'
              ? '历史记录虽保留确认标记，但缺少当时的完整确认快照，不能从当前工作稿、预留余额或实际使用回填术前依据。'
              : '该手术尚无可核验的医生术前确认清单；其他手术、未确认草稿、单项预留或模型建议均不能作为原计划。',
          evidence: [planRef, ...planBasis.history.map((item) => item.reference), `Procedure/${execution.id}`].slice(0, 100),
        })
      }
      const products = new Map<string, {
        materialId: string
        version: number
        display: string
        planned: number
        actual: number
        uses: string[]
      }>()
      for (const item of plan?.items ?? []) {
        products.set(`${item.materialId}@${item.catalogVersion}`, {
          materialId: item.materialId,
          version: item.catalogVersion,
          display: item.display,
          planned: item.quantity,
          actual: 0,
          uses: [],
        })
      }
      for (const use of execution.materials) {
        const key = `${use.item.id}@${use.item.version}`
        const value = products.get(key) ?? {
          materialId: use.item.id,
          version: use.item.version,
          display: use.item.display,
          planned: 0,
          actual: 0,
          uses: [],
        }
        value.actual += use.quantity
        value.uses.push(`InpatientSurgeryMaterial/${use.id}`)
        products.set(key, value)
      }
      for (const [key, item] of products) {
        comparisons.push({
          ...scope,
          materialId: item.materialId,
          catalogVersion: item.version,
          display: item.display,
          plannedQuantity: plan ? item.planned : null,
          actualQuantity: item.actual,
        })
        if (!plan || item.actual === item.planned) continue
        const kind = item.planned === 0 ? 'unplanned-product' : item.actual > item.planned ? 'extra-use' : 'unused-plan'
        issues.push({
          ...scope,
          key: `${kind}:${execution.id}:${key}`,
          kind,
          ownerRole: 'inpatient-doctor',
          materialId: item.materialId,
          display: item.display,
          plannedQuantity: item.planned,
          actualQuantity: item.actual,
          explanation: kind === 'unused-plan'
            ? '术前计划与实际使用存在未使用差异，需核实原因。'
            : kind === 'extra-use'
              ? '实际使用数量超过术前人工计划，需术者核实额外用途。'
              : '实际使用了术前人工计划之外的具体产品，需核实选型及原因。',
          evidence: [planRef, ...item.uses, `Procedure/${execution.id}`],
        })
      }
    }
    const chargeNet = (kind: string, sourceId: string) => {
      const original = charges.filter((charge) => charge.kind === kind && charge.sourceId === sourceId)
      const ids = new Set(original.map((item) => item.id))
      const related = charges.filter(
        (charge) => ids.has(charge.id) || (charge.reversalOf !== undefined && ids.has(charge.reversalOf)),
      )
      return { original, related, net: related.reduce((sum, charge) => sum + charge.amountFen, 0) }
    }
    for (const execution of executions) {
      for (const use of execution.materialHistory.length > 0
        ? execution.materialHistory
        : execution.materials.map((item) => ({ ...item, correction: null }))) {
        const expected = use.correction === null ? use.amountFen : 0
        const { original, related, net } = chargeNet('material', use.id)
        if (original.length !== 1 || net !== expected) {
          issues.push({
            requestId: execution.requestId,
            executionId: execution.id,
            procedureDisplay: execution.actualProcedure.coding.display,
            key: `billing-mismatch:${execution.id}:${use.id}`,
            kind: 'billing-mismatch',
            ownerRole: 'cashier',
            materialId: use.item.id,
            display: use.item.display,
            plannedQuantity: null,
            actualQuantity: use.quantity,
            expectedChargeFen: expected,
            actualChargeFen: net,
            chargeDifferenceFen: net - expected,
            explanation: '耗材有效使用与正式收费净额不一致，须在正式记录和账务入口核实更正。',
            evidence: [
              `InpatientSurgeryMaterial/${use.id}`,
              ...related.map((charge) => `ChargeItem/${charge.id}/version/${charge.version}`),
            ],
          })
        }
        if (clinicalExecutions.has(execution.id) && use.correction?.replacementMaterialUseId) {
          issues.push({
            requestId: execution.requestId,
            executionId: execution.id,
            procedureDisplay: execution.actualProcedure.coding.display,
            key: `replacement:${execution.id}:${use.id}`,
            kind: 'replacement',
            ownerRole: 'inpatient-doctor',
            materialId: use.item.id,
            display: use.item.display,
            plannedQuantity: null,
            actualQuantity: use.quantity,
            explanation: use.correction.note,
            evidence: [
              `InpatientSurgeryMaterial/${use.id}`,
              `InpatientSurgeryMaterial/${use.correction.replacementMaterialUseId}`,
              `ChargeItem/${use.correction.originalChargeId}`,
              `ChargeItem/${use.correction.reversalChargeId}`,
            ],
          })
        }
      }
    }
    for (const execution of executions) {
      const procCharge = chargeNet('surgery', execution.id)
      if (procCharge.original.length !== 1 || procCharge.net !== execution.actualProcedure.chargeDefinition.priceFen) {
        issues.push({
          requestId: execution.requestId,
          executionId: execution.id,
          procedureDisplay: execution.actualProcedure.coding.display,
          key: `billing-mismatch:Procedure/${execution.id}`,
          kind: 'billing-mismatch',
          ownerRole: 'cashier',
          materialId: null,
          display: execution.actualProcedure.coding.display,
          plannedQuantity: null,
          actualQuantity: 1,
          explanation: '已完成手术与正式术式收费净额不一致，须核实原收费及关联更正。',
          expectedChargeFen: execution.actualProcedure.chargeDefinition.priceFen,
          actualChargeFen: procCharge.net,
          chargeDifferenceFen: procCharge.net - execution.actualProcedure.chargeDefinition.priceFen,
          evidence: [
            `Procedure/${execution.id}`,
            ...procCharge.related.map((charge) => `ChargeItem/${charge.id}/version/${charge.version}`),
          ],
        })
      }
      for (const med of execution.medications ?? []) {
        const medCharge = chargeNet('medication', med.id)
        if (medCharge.original.length !== 1 || medCharge.net !== med.amountFen) {
          issues.push({
            requestId: execution.requestId,
            executionId: execution.id,
            procedureDisplay: execution.actualProcedure.coding.display,
            key: `billing-mismatch:InpatientSurgeryMedication/${med.id}`,
            kind: 'billing-mismatch',
            ownerRole: 'cashier',
            materialId: null,
            display: med.display,
            plannedQuantity: null,
            actualQuantity: med.quantity,
            explanation: '台内基数药有效使用与正式收费净额不一致，须在正式记录和账务入口核实更正。',
            expectedChargeFen: med.amountFen,
            actualChargeFen: medCharge.net,
            chargeDifferenceFen: medCharge.net - med.amountFen,
            evidence: [
              `MedicationAdministration/${med.administrationId}`,
              `Procedure/${execution.id}`,
              ...medCharge.related.map((charge) => `ChargeItem/${charge.id}/version/${charge.version}`),
            ],
          })
        }
      }
      if (execution.linkedNursing) {
        const nursingCharge = chargeNet('service', execution.id)
        if (nursingCharge.original.length !== 1 || nursingCharge.net !== execution.linkedNursing.amountFen) {
          issues.push({
            requestId: execution.requestId,
            executionId: execution.id,
            procedureDisplay: execution.actualProcedure.coding.display,
            key: `billing-mismatch:SurgicalNursing/${execution.id}`,
            kind: 'billing-mismatch',
            ownerRole: 'cashier',
            materialId: null,
            display: execution.linkedNursing.display,
            plannedQuantity: null,
            actualQuantity: 1,
            explanation: '已完成手术与术中联动专科护理收费净额不一致，须核实原收费及关联更正。',
            expectedChargeFen: execution.linkedNursing.amountFen,
            actualChargeFen: nursingCharge.net,
            chargeDifferenceFen: nursingCharge.net - execution.linkedNursing.amountFen,
            evidence: [
              `Procedure/${execution.id}`,
              ...nursingCharge.related.map((charge) => `ChargeItem/${charge.id}/version/${charge.version}`),
            ],
          })
        }
      }
    }
    for (const issue of issues) {
      issue.target = issue.ownerRole === 'cashier' ? 'charges' : issue.ownerRole === 'medical-records' ? 'record' : 'surgery'
    }
    const basis = {
      planBases: scoped.map((item) => item.planBasis),
      summary: {
        formalDrgCode: null,
        formalChargesFen: charges.reduce((sum, charge) => sum + charge.amountFen, 0),
        projectedTotalFen: null,
      },
      simulation: null,
      issues,
      comparisons,
      missing: [],
    }
    return inpatientDrgReviewBasisSchema.parse({ ...basis, fingerprint: canonicalJsonHash({ ...basis, executions }) })
  }

  #compute(current: ReturnType<InpatientDrgFollowup['current']>) {
    const { context, task, simulation } = current
    const material = this.#materialBasis(context, task.admissionId)
    if (!material) return undefined
    const checks = this.#recordChecks(context, task.admissionId, simulation)
    const basis = {
      ...material,
      summary: {
        formalDrgCode: simulation?.grouping.formal.drgCode ?? null,
        formalChargesFen: material.summary.formalChargesFen,
        projectedTotalFen: simulation?.coverage.estimatedTotalFen ?? null,
      },
      simulation,
      issues: [...material.issues, ...checks.issues],
      missing: checks.missing,
    }
    return inpatientDrgReviewBasisSchema.parse({
      ...basis,
      fingerprint: canonicalJsonHash({
        ...basis,
        simulation: simulation === null ? null : { ...simulation, evaluatedAt: undefined },
      }),
    })
  }

  #save(
    context: RepositoryContext,
    admissionId: string,
    basis: InpatientDrgReviewBasis,
    followup?: { id: string; version: number },
  ): void {
    const previous = this.#state(context, admissionId)
    const task = { admissionId, version: followup?.version ?? previous?.task_version ?? 1 }
    const taskId = previous?.task_id ?? followup?.id ?? uuidv7()
    if (previous && previous.task_version !== task.version) {
      this.deps.repository.updateReviewTaskVersion(context, task.admissionId, task.version)
    }
    if (
      previous?.snapshot_json
      && inpatientDrgReviewBasisSchema.parse(JSON.parse(previous.snapshot_json)).fingerprint === basis.fingerprint
    ) {
      return
    }
    this.deps.runtimeContext.transaction(() => {
      const storedRevisionId = this.deps.repository.findReviewRevisionId(context, taskId, basis.fingerprint)
      const revisionId = storedRevisionId ?? uuidv7()
      const now = new Date().toISOString()
      if (storedRevisionId === undefined) {
        this.deps.repository.insertReviewRevision({
          workspaceId: context.workspaceId,
          epoch: context.epoch,
          revisionId,
          taskId,
          admissionId: task.admissionId,
          fingerprint: basis.fingerprint,
          snapshotJson: JSON.stringify(basis),
          createdAt: now,
        })
      }
      this.deps.repository.upsertReviewRevisionPointer({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        admissionId: task.admissionId,
        taskId,
        taskVersion: task.version,
        revisionId,
      })
      const existing = this.#todos(context, task.admissionId)
      const retained = new Set<string>()
      for (const issue of basis.issues) {
        const fingerprint = canonicalJsonHash(issue)
        const old = existing.find((item) => item.issue_key === issue.key) ?? existing.find((item) => {
          if (retained.has(item.todo_id)) return false
          const prevIssue = item.issue
          return prevIssue.executionId === undefined
            && issue.executionId !== undefined
            && prevIssue.kind === issue.kind
            && prevIssue.materialId === issue.materialId
            && (
              prevIssue.evidence.includes(`Procedure/${issue.executionId}`)
              || prevIssue.evidence.some(
                (source) => source.startsWith('InpatientSurgeryMaterial/') && issue.evidence.includes(source),
              )
            )
        })
        if (old) retained.add(old.todo_id)
        if (old && old.issue_key !== issue.key) {
          const unchanged = old.issue.plannedQuantity === issue.plannedQuantity
            && old.issue.actualQuantity === issue.actualQuantity
            && canonicalJsonHash(old.issue.evidence) === canonicalJsonHash(issue.evidence)
          this.deps.repository.rekeyReviewTodo({
            workspaceId: context.workspaceId,
            epoch: context.epoch,
            todoId: old.todo_id,
            issueKey: issue.key,
            evidenceFingerprint: fingerprint,
            issueJson: JSON.stringify(issue),
            unchanged,
          })
          continue
        }
        if (old?.evidence_fingerprint === fingerprint && old.status !== 'resolved') continue
        this.deps.repository.upsertReviewTodo({
          workspaceId: context.workspaceId,
          epoch: context.epoch,
          todoId: old?.todo_id ?? uuidv7(),
          taskId,
          admissionId: task.admissionId,
          issueKey: issue.key,
          evidenceFingerprint: fingerprint,
          issueJson: JSON.stringify(issue),
        })
      }
      for (const old of existing) {
        if (!retained.has(old.todo_id) && !basis.issues.some((issue) => issue.key === old.issue_key) && old.status !== 'resolved') {
          this.deps.repository.resolveReviewTodo(context, old.todo_id, '已按最新业务事实复查，原问题已消除。')
        }
      }
    })
  }

  refreshPending(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void {
    const refreshed = new Set<string>()
    const taskIds = preloadedTaskIds ?? this.deps.repository.listActiveFollowupTaskIds(workspaceId, epoch)
    for (const taskId of taskIds) {
      try {
        const current = this.deps.followup.current(taskId)
        const basis = this.#compute(current)
        if (basis) this.#save(current.context, current.task.admissionId, basis, current.task)
        refreshed.add(`${current.context.workspaceId}:${current.context.epoch}:${current.task.admissionId}`)
      } catch (error) {
        if (!isDomainCodedError(error) && !(error instanceof WorkspaceContextError)) throw error
      }
    }
    const admissions = this.deps.inpatientContext.listCompletedSurgeryAdmissions(workspaceId, epoch)
    for (const admission of admissions) {
      if (refreshed.has(`${admission.workspaceId}:${admission.epoch}:${admission.admissionId}`)) continue
      const material = this.#materialBasis(admission, admission.admissionId)
      if (!material) continue
      const state = this.#state(admission, admission.admissionId)
      const previous = state?.snapshot_json ? inpatientDrgReviewBasisSchema.parse(JSON.parse(state.snapshot_json)) : undefined
      const materialFacts = (basis: InpatientDrgReviewBasis) => ({
        issues: basis.issues.filter((issue) => !DRG_GROUPING_ISSUE_KINDS.has(issue.kind)),
        comparisons: basis.comparisons,
        planBases: basis.planBases,
        formalChargesFen: basis.summary.formalChargesFen,
      })
      if (previous && canonicalJsonHash(materialFacts(previous)) === canonicalJsonHash(materialFacts(material))) continue
      // 模型任务已停用时仍核对正式材料/收费；原分组责任保留，新的分组结论由授权读取产生。
      const retained = previous?.issues.filter((issue) => DRG_GROUPING_ISSUE_KINDS.has(issue.kind)) ?? []
      this.#save(admission, admission.admissionId, {
        ...material,
        issues: [...material.issues, ...retained],
        fingerprint: canonicalJsonHash({ material: material.fingerprint, retained }),
      })
    }
  }

  modelBasis(context: ActorContext, admissionId: string): InpatientDrgReviewBasis | undefined {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    this.refreshPending(context.workspaceId, context.epoch)
    const state = this.#state(context, admissionId)
    return state?.snapshot_json ? inpatientDrgReviewBasisSchema.parse(JSON.parse(state.snapshot_json)) : undefined
  }

  act(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgReviewTodoActionInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.drg.review.todo.act',
      expectedVersions: {},
      dataSchema: inpatientDrgReviewSchema,
      authorize: () => {
        this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'medical-records', 'cashier'])
        this.deps.inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.deps.inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      this.refreshPending(context.workspaceId, context.epoch)
      const state = this.#state(context, input.admissionId)
      const row = this.#todos(context, input.admissionId).find((item) => item.todo_id === input.todoId)
      if (!state?.snapshot_json || !row) throw new DrgCnError('INPATIENT_DRG_TODO_NOT_FOUND', '未找到本次住院待办', 404)
      const issue = row.issue
      if (context.roleCode !== issue.ownerRole) {
        throw new DrgCnError('INPATIENT_DRG_TODO_FORBIDDEN', '当前岗位不能处理该待办', 403)
      }
      const basis = inpatientDrgReviewBasisSchema.parse(JSON.parse(state.snapshot_json))
      if (input.expectedFingerprint !== basis.fingerprint || input.expectedTodoVersion !== row.version) {
        throw new DrgCnError('INPATIENT_DRG_REVIEW_STALE', '待办或依据已变化，请刷新后核实')
      }
      const exists = basis.issues.some((item) => item.key === row.issue_key)
      if (input.action === 'resolve' && exists) {
        throw new DrgCnError('INPATIENT_DRG_TODO_UNRESOLVED', '最新业务事实仍有此问题，不能只关闭提示作为解决证据')
      }
      if (!exists && (input.action === 'dismiss' || input.action === 'in-progress')) {
        throw new DrgCnError('INPATIENT_DRG_TODO_RESOLVED', '问题已由最新事实消除，不能以人工状态重新打开')
      }
      const status = input.action === 'dismiss'
        ? 'dismissed'
        : input.action === 'in-progress'
          ? 'in-progress'
          : input.action === 'resolve'
            ? 'resolved'
            : row.status
      const reason = input.action === 'resolve'
        ? '已按最新业务事实复查，原问题已消除。'
        : input.action === 'recheck'
          ? row.reason
          : input.note
      this.deps.repository.updateReviewTodoStatus({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        todoId: row.todo_id,
        expectedVersion: row.version,
        status,
        reason,
      })
      this.deps.repository.bumpReviewVersion(context, input.admissionId)
      this.deps.repository.insertReviewAction({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        actionId: uuidv7(),
        admissionId: input.admissionId,
        todoId: row.todo_id,
        action: input.action,
        note: input.note,
        actorId: context.actorId,
        roleCode: context.roleCode,
        recordedAt: new Date().toISOString(),
        evidenceFingerprint: row.evidence_fingerprint,
      })
      return {
        data: this.#snapshot(context, input.admissionId),
        effects: [{
          kind: 'updated' as const,
          reference: `InpatientDrgReviewTodo/${row.todo_id}`,
          versionId: String(row.version + 1),
        }],
      }
    })
  }

  handoff(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgReviewHandoffInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      contextRequirement: 'current',
      input,
      idempotencyKey,
      operation: 'inpatient.drg.review.handoff',
      expectedVersions: {},
      dataSchema: inpatientDrgReviewSchema,
      authorize: () => {
        this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'medical-records'])
        this.deps.inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      },
    }, () => {
      this.deps.inpatientContext.admissionBinding(context, input.admissionId, { allowCompletedContext: true })
      this.refreshPending(context.workspaceId, context.epoch)
      const task = this.deps.repository.findFollowupByAdmission(context.workspaceId, context.epoch, input.admissionId)
      if (!task) throw new DrgCnError('INPATIENT_DRG_FOLLOWUP_NOT_FOUND', '未找到住院跟进任务', 404)
      if (task.status === 'active') {
        throw new DrgCnError('INPATIENT_DRG_HANDOFF_NOT_READY', '归档、停止或失权后再收拢本轮结果与责任')
      }
      const previous = this.#state(context, input.admissionId)
      if (input.expectedVersion !== (previous?.version ?? 0)) {
        throw new DrgCnError('INPATIENT_DRG_REVIEW_STALE', '核查或待办已变化，请刷新后交接')
      }
      if (previous?.handoff_json && previous.task_version === task.version) {
        throw new DrgCnError('INPATIENT_DRG_HANDOFF_COMPLETED', '本轮已交接，原结果与未解决责任继续保留')
      }
      const at = new Date().toISOString()
      const handedOver = { by: context.actorId, role: context.roleCode, at, note: input.note }
      this.deps.repository.upsertReviewHandoff({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        admissionId: input.admissionId,
        taskId: task.task_id,
        taskVersion: task.version,
        handoffJson: JSON.stringify(handedOver),
      })
      this.deps.repository.insertReviewAction({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        actionId: uuidv7(),
        admissionId: input.admissionId,
        todoId: null,
        action: 'handoff',
        note: input.note,
        actorId: context.actorId,
        roleCode: context.roleCode,
        recordedAt: at,
        evidenceFingerprint: previous?.snapshot_json
          ? inpatientDrgReviewBasisSchema.parse(JSON.parse(previous.snapshot_json)).fingerprint
          : canonicalJsonHash({ taskId: task.task_id, version: task.version }),
      })
      return {
        data: this.#snapshot(context, input.admissionId),
        effects: [{
          kind: 'updated' as const,
          reference: `InpatientDrgReview/${input.admissionId}`,
          versionId: String((previous?.version ?? 0) + 1),
        }],
      }
    })
  }

  read(context: ActorContext, admissionId: string) {
    try {
      const result = this.#snapshot(context, admissionId)
      this.deps.commands.auditRead(context, 'inpatient.drg.review.read', { admissionId }, 'success')
      return result
    } catch (error) {
      try {
        this.deps.commands.auditRead(context, 'inpatient.drg.review.read', { admissionId }, 'failed')
      } catch {
        /* Preserve the rejection. */
      }
      throw error
    }
  }

  #snapshot(context: ActorContext, admissionId: string) {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records', 'cashier'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    this.refreshPending(context.workspaceId, context.epoch)
    const state = this.#state(context, admissionId)
    const basis = state?.snapshot_json ? inpatientDrgReviewBasisSchema.parse(JSON.parse(state.snapshot_json)) : undefined
    const task = this.deps.repository.findFollowupByAdmission(context.workspaceId, context.epoch, admissionId)
    const financial = context.roleCode === 'cashier'
    const todos = this.#todos(context, admissionId).map((row) => inpatientDrgReviewTodoSchema.parse({
      ...row.issue,
      id: row.todo_id,
      version: row.version,
      evidenceFingerprint: row.evidence_fingerprint,
      status: row.status,
      reason: row.reason,
    }))
    const model = financial ? undefined : this.#readAgent?.(context, admissionId)
    const modelCurrent = task?.status === 'active' && model?.status === 'succeeded' && model.stage === 'postoperative'
    const retainedAnalysis = modelCurrent ? model?.analysis : model?.lastAnalysis
    return inpatientDrgReviewSchema.parse({
      admissionId,
      taskId: task?.task_id ?? null,
      version: state?.version ?? 0,
      status: task && task.status !== 'active'
        ? 'frozen'
        : !basis
          ? task
            ? 'waiting-surgery'
            : 'inactive'
          : basis.missing.length > 0
            ? 'incomplete'
            : 'complete',
      fingerprint: basis?.fingerprint ?? null,
      freezeReason: task?.status === 'archived'
        ? '病案已归档，停止新的临床分析。'
        : task?.status === 'authorization-lost'
          ? '原病例授权或责任已变化，停止新分析并保留待交接结果。'
          : task?.status === 'stopped'
            ? '本轮由医生停止，保留既有结果与待办。'
            : null,
      summary: {
        formalDrgCode: financial ? null : basis?.summary.formalDrgCode ?? null,
        formalChargesFen: basis?.summary.formalChargesFen ?? null,
        projectedTotalFen: financial ? null : basis?.summary.projectedTotalFen ?? null,
      },
      simulation: financial ? null : basis?.simulation ?? null,
      comparisons: financial ? [] : basis?.comparisons ?? [],
      missing: financial ? [] : basis?.missing ?? ['尚未形成术后核查结果'],
      planBases: financial ? [] : basis?.planBases ?? [],
      todos: todos.filter((item) => item.status !== 'resolved' && (!financial || item.ownerRole === 'cashier')),
      resolvedTodos: todos.filter((item) => item.status === 'resolved' && (!financial || item.ownerRole === 'cashier')),
      actions: this.deps.repository.listReviewActions(context, admissionId)
        .filter((item) => !financial || todos.some((todo) => todo.id === item.todo_id && todo.ownerRole === 'cashier'))
        .map((item) => ({
          todoId: item.todo_id,
          action: item.action,
          note: item.note,
          actorId: item.actor_id,
          role: item.role_code,
          at: item.recorded_at,
        })),
      model: financial
        ? null
        : {
            current: modelCurrent,
            status: task?.status === 'active' ? model?.status ?? 'inactive' : model?.lastStatus ?? 'inactive',
            failureCode: model?.failureCode ?? null,
            observations: retainedAnalysis?.stage === 'postoperative' ? retainedAnalysis.observations : [],
          },
      handedOver: state?.handoff_json
        ? { ...JSON.parse(state.handoff_json), ...(financial ? { note: '已完成岗位责任交接。' } : {}) }
        : null,
    })
  }
}
