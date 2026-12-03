import type { DrgGroupingInput, DrgGroupingResult, DrgRules } from '@clinmesh/contracts/drg'
import type { inpatientOrderIssueInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientDrgPregroupResultSchema, type InpatientDrgPregroupResult } from '@clinmesh/contracts/inpatient-drg'
import {
  inpatientDrgPayerReviewCreateInputSchema,
  inpatientDrgPayerReviewListSchema,
  inpatientDrgPayerReviewPreviewSchema,
  inpatientDrgPayerReviewSchema,
  type InpatientDrgPayerReviewList,
} from '@clinmesh/contracts/inpatient-drg-payer'
import {
  inpatientDrgSimulationSchema,
  type InpatientDrgSimulation,
  type InpatientDrgSimulationInput,
  type InpatientMaterialReservationBatchInput,
  type InpatientMaterialReservationList,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientRecordSnapshotSchema } from '@clinmesh/contracts/inpatient-record'
import type { SurgeryExecutionStage } from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import type { ActorContext, CommandEffect, CommandExecutor } from '../../../kernel/index.ts'
import type {
  BillingInpatientOrderFacts,
  BillingPlannedMaterialInput,
  BillingPort,
  InpatientSurgeryView,
} from '../../billing/ports.ts'
import { getDefaultCompiledHospitalPack } from '../../hospital-catalog/index.ts'
import { groupDrgCase } from '../domain/drg-grouping.ts'
import {
  computeDrgPaymentReference,
  DRG_CLINICAL_CODING_NOTE,
  DRG_PROJECTED_NOTE,
  genderOf,
  groupingDiagnoses,
  stayDemographics,
  type DrgPaymentParameterSets,
} from '../domain/drg-helpers.ts'
import type { DrgRepository } from '../infra/drg-repository.ts'
import {
  DrgCnError,
  type DrgAdmissionBinding,
  type DrgInpatientContextPort,
  type InpatientDrgPayerReviewPreview,
  type InpatientRecordSnapshot,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'

export interface InpatientDrgDeps {
  readonly repository: DrgRepository
  readonly commands: CommandExecutor
  readonly inpatientContext: DrgInpatientContextPort
  readonly billing: BillingPort
  readonly rules: DrgRules | null
  readonly paymentParameters?: DrgPaymentParameterSets
}

function defaultPaymentParameterSets(): DrgPaymentParameterSets {
  const policies = getDefaultCompiledHospitalPack().policies
  return {
    defaultParameters: policies.drgPaymentParameters,
    pciParameters: policies.pciDrgPaymentParameters,
    angiographyParameters: policies.angiographyDrgPaymentParameters,
  }
}

/**
 * DRG 评估域：预分组（冻结首页快照）与处方推演（在院 live 事实 + 草稿对照），
 * 以及医保办模拟核定。耗材预留与费用推演通过 `BillingPort` 协作。
 */
export class InpatientDrg {
  readonly #paymentParameters: DrgPaymentParameterSets

  constructor(private readonly deps: InpatientDrgDeps) {
    this.#paymentParameters = deps.paymentParameters ?? defaultPaymentParameterSets()
  }

  get rules(): DrgRules | null {
    return this.deps.rules
  }

  #auditedRead<T>(context: ActorContext, operation: string, admissionId: string, query: () => T): T {
    let result: T
    try {
      result = query()
    } catch (error) {
      try {
        this.deps.commands.auditRead(context, operation, { admissionId }, 'failed')
      } catch {
        /* Preserve the original rejection when its audit cannot be stored. */
      }
      throw error
    }
    this.deps.commands.auditRead(context, operation, { admissionId }, 'success')
    return result
  }

  readReservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    return this.deps.billing.readReservations(context, admissionId)
  }

  reservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    return this.deps.billing.reservations(context, admissionId)
  }

  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.deps.billing.createReservation(context, raw, idempotencyKey)
  }

  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.deps.billing.batchReservations(context, raw, idempotencyKey)
  }

  replaceReservationsInTransaction(
    context: ActorContext,
    input: InpatientMaterialReservationBatchInput,
    effects: CommandEffect[],
  ): InpatientMaterialReservationList {
    return this.deps.billing.replaceReservationsInTransaction(context, input, effects)
  }

  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    return this.deps.billing.releaseReservation(context, raw, idempotencyKey)
  }

  releaseStageReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    releaseReason: string,
    effects: CommandEffect[],
  ): void {
    this.deps.billing.releaseStageReservationsInTransaction(
      context,
      admissionId,
      requestId,
      stage,
      releaseReason,
      effects,
    )
  }

  costProjection(
    context: ActorContext,
    admissionId: string,
    draft?: InpatientDrgSimulationInput,
    planned?: BillingPlannedMaterialInput,
    loaded?: { facts: BillingInpatientOrderFacts; surgery: InpatientSurgeryView },
  ) {
    return this.deps.billing.costProjection(context, admissionId, draft, planned, loaded)
  }

  readPregroup(context: ActorContext, admissionId: string): InpatientDrgPregroupResult {
    return this.#auditedRead(context, 'inpatient.drg.pregroup', admissionId, () => this.pregroup(context, admissionId))
  }

  readSimulation(
    context: ActorContext,
    admissionId: string,
    draft: InpatientDrgSimulationInput | undefined,
  ): InpatientDrgSimulation {
    return this.#auditedRead(context, 'inpatient.drg.simulate', admissionId, () => {
      this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'medical-records'])
      return this.simulate(context, admissionId, draft)
    })
  }

  readPayerReviews(context: ActorContext, admissionId: string): InpatientDrgPayerReviewList {
    return this.#auditedRead(context, 'inpatient.drg.payer-reviews.read', admissionId, () => this.payerReviews(context, admissionId))
  }

  readPayerReviewPreview(context: ActorContext, admissionId: string): InpatientDrgPayerReviewPreview {
    return this.#auditedRead(context, 'inpatient.drg.payer.review.preview', admissionId, () => this.payerReviewPreview(context, admissionId))
  }

  pregroup(context: ActorContext, admissionId: string): InpatientDrgPregroupResult {
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'])
    const admission = this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    // 归档病例回看冻结结果不依赖当前规则包；未归档病例保持规则未配置优先报错。
    if (context.roleCode === 'medical-insurance' || admission.recordStatus === 'archived') {
      return this.#frozenArchive(context, admissionId).frozen
    }
    const record = this.deps.inpatientContext.readRecord(context, admissionId)
    if (this.deps.rules === null) {
      throw new DrgCnError('DRG_RULES_NOT_CONFIGURED', '分组规则数据包未配置，无法预分组', 409)
    }
    return this.#groupedResult(
      admissionId,
      record.revision?.revision ?? 0,
      false,
      this.#snapshotGroupingInput(record.snapshot),
    )
  }

  #groupedResult(
    admissionId: string,
    recordRevision: number,
    frozen: boolean,
    input: DrgGroupingInput,
  ): InpatientDrgPregroupResult {
    return inpatientDrgPregroupResultSchema.parse({
      admissionId,
      recordRevision,
      rulesId: this.deps.rules!.rulesId,
      rulesVersion: this.deps.rules!.version,
      inputCoding: 'nhc-icd10-clinical@2022.r4',
      codingNote: DRG_CLINICAL_CODING_NOTE,
      frozen,
      result: groupDrgCase(this.deps.rules!, input),
    })
  }

  #activePlanEntries(surgery: InpatientSurgeryView) {
    return surgery.requests.flatMap((request) => {
      if (request.status === 'requested' || request.status === 'ready') {
        const ongoing = surgery.inProgress.find(
          (execution) => execution.requestId === request.id && (execution.executionStage ?? 'primary') === 'primary',
        )
        return [{
          request,
          stage: 'primary' as SurgeryExecutionStage,
          procedure: ongoing?.actualProcedure ?? request.plannedProcedure,
        }]
      }
      if (request.status === 'standby-pci' && request.adHocPci?.status === 'converted') {
        const ongoing = surgery.inProgress.find(
          (execution) => execution.requestId === request.id && execution.executionStage === 'ad-hoc-pci',
        )
        return [{
          request,
          stage: 'ad-hoc-pci' as SurgeryExecutionStage,
          procedure: ongoing?.actualProcedure ?? request.adHocPci.procedure,
        }]
      }
      return []
    })
  }

  #frozenArchive(context: ActorContext, admissionId: string) {
    const row = this.deps.inpatientContext.readLatestRecordArchive(context, admissionId)
    if (row === undefined) {
      throw new DrgCnError('INPATIENT_DRG_NOT_ARCHIVED', '病案归档后才能读取冻结分组', 409)
    }
    if (row.drg_result_json === null) {
      throw new DrgCnError('DRG_FROZEN_RESULT_MISSING', '归档时未形成冻结分组（规则包未配置）', 409)
    }
    const snapshot = inpatientRecordSnapshotSchema.parse(JSON.parse(row.snapshot_json))
    return {
      frozen: inpatientDrgPregroupResultSchema.parse(JSON.parse(row.drg_result_json)),
      sourcesHash: row.sources_hash,
      chargesFen: snapshot.fees.chargesFen,
      snapshot,
    }
  }

  /** 归档事务内冻结分组：与首页快照同事务落盘；规则包未配置时返回 null，归档不带冻结结果。 */
  freezeForArchive(recordRevision: number, snapshot: InpatientRecordSnapshot): string | null {
    if (this.deps.rules === null) return null
    const frozen = this.#groupedResult(snapshot.stay.admissionId, recordRevision, true, this.#snapshotGroupingInput(snapshot))
    return JSON.stringify({ ...frozen, paymentEstimate: this.paymentReference(frozen.result) })
  }

  #snapshotGroupingInput(snapshot: InpatientRecordSnapshot): DrgGroupingInput {
    const { patient, stay, clinical } = snapshot
    return {
      diagnoses: groupingDiagnoses(clinical.diagnosis.entries),
      operations: clinical.operations.map((operation) => ({
        code: operation.actualProcedure.coding.code,
        primary: operation.primary,
      })),
      gender: genderOf(patient.gender),
      ...stayDemographics(patient.birthDate, stay.admittedAt, stay.departedAt, stay.departureMethod ?? 'unknown'),
      birthWeightGrams: patient.birthWeight?.grams ?? null,
    }
  }

  simulate(
    context: ActorContext,
    admissionId: string,
    draft: InpatientDrgSimulationInput | undefined,
  ): InpatientDrgSimulation {
    const rules = this.deps.rules
    if (rules === null) {
      throw new DrgCnError('DRG_RULES_NOT_CONFIGURED', '分组规则数据包未配置，无法推演', 409)
    }
    this.deps.inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    const admission = this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    const facts = this.deps.inpatientContext.readOrderFacts(context, admissionId)
    const { input, demographics, executions, confirmedOperationIds } = this.#liveGroupingInput(context, admission)
    const dependencies = { ...this.#dependencies(context, admissionId, facts.charges, demographics), groupingInput: input }
    const formal = groupDrgCase(rules, input)
    const surgery = this.deps.inpatientContext.readSurgery(context, admissionId)
    const activePlanEntries = this.#activePlanEntries(surgery)
    const primaryRequestId = draft?.primarySurgeryRequestId ?? (activePlanEntries.length === 1 ? activePlanEntries[0]!.request.id : undefined)
    if (draft?.primarySurgeryRequestId !== undefined && !activePlanEntries.some((entry) => entry.request.id === primaryRequestId)) {
      throw new DrgCnError('INPATIENT_DRG_PLAN_CONFLICT', '计划主操作已取消、完成或不属于本次住院，请刷新后重新选择')
    }
    const plannedOperations = activePlanEntries.map(({ request, procedure }) => ({
      code: procedure.coding.code,
      primary: request.id === primaryRequestId,
    }))
    const projected = plannedOperations.length > 0
      ? groupDrgCase(rules, {
          ...input,
          operations: [
            ...input.operations.map((operation) => ({ ...operation, primary: false })),
            ...plannedOperations,
          ],
        })
      : null
    const pending = executions.filter((execution) => !confirmedOperationIds.includes(execution.id))
    const hypotheses = pending.map((primary) => {
      const grouping = groupDrgCase(rules, {
        ...input,
        operations: executions.map((execution) => ({
          code: execution.actualProcedure.coding.code,
          primary: execution.id === primary.id,
        })),
      })
      return { grouping, paymentReference: this.paymentReference(grouping) }
    })
    const first = hypotheses[0]
    const common = first !== undefined && hypotheses.every((hypothesis) => (
      hypothesis.grouping.status === 'grouped'
      && hypothesis.grouping.drgCode === first.grouping.drgCode
      && canonicalJsonHash(hypothesis.paymentReference) === canonicalJsonHash(first.paymentReference)
    ))
      ? first
      : null
    const postoperativeEstimate = pending.length === 0
      ? null
      : {
          pendingExecutionIds: pending.map((execution) => execution.id),
          grouping: common?.grouping ?? null,
          paymentReference: common?.paymentReference ?? null,
        }

    const priced = this.deps.billing.costProjection(context, admissionId, draft, undefined, { facts, surgery })
    const paymentReference = this.paymentReference(formal)
    return inpatientDrgSimulationSchema.parse({
      admissionId,
      evaluatedAt: this.deps.inpatientContext.virtualTime(context),
      fingerprint: canonicalJsonHash({ ...dependencies, draft: draft ?? null, postoperativeEstimate }),
      rulesId: rules.rulesId,
      rulesVersion: rules.version,
      ...priced,
      grouping: { formal, projected, note: DRG_PROJECTED_NOTE },
      postoperativeEstimate,
      paymentReference,
      incompleteness: { costMissing: true, paymentReferenceMissing: paymentReference === null },
    })
  }

  /** 复核绑定实际开具选择，客户端只提交已审阅的指纹。 */
  assertOrderReview(
    context: ActorContext,
    admissionId: string,
    selection: z.infer<typeof inpatientOrderIssueInputSchema>['selection'],
    fingerprint: string,
  ): void {
    const draft: InpatientDrgSimulationInput = selection.kind === 'medication'
      ? {
          medications: [{
            catalogItemId: selection.catalogItemId,
            catalogVersion: selection.catalogVersion,
            doseText: selection.doseText,
            frequencyCode: selection.frequencyCode,
            doseQuantity: selection.doseQuantity,
          }],
          services: [],
        }
      : {
          medications: [],
          services: [{
            serviceId: selection.serviceId,
            serviceVersion: selection.serviceVersion,
            quantity: selection.quantity,
          }],
        }
    if (this.simulate(context, admissionId, draft).fingerprint !== fingerprint) {
      throw new DrgCnError('INPATIENT_DRG_EVALUATION_STALE', '病例、医嘱、费用或规则已变化，请重新推演并审阅')
    }
  }

  paymentReference(result: DrgGroupingResult): InpatientDrgSimulation['paymentReference'] {
    return computeDrgPaymentReference(result, this.#paymentParameters)
  }

  #dependencies(
    context: ActorContext,
    admissionId: string,
    charges: Array<{ id: string; version: number; amountFen: number }>,
    demographics: { patientVersion: string; birthWeightObservations: Array<{ id: string; version: string }> },
  ) {
    const diagnosis = this.deps.inpatientContext.readOrderDiagnosis(context, admissionId)
    const depFacts = this.deps.inpatientContext.readSimulationDependencyFacts(context, admissionId)
    const reservations = this.deps.billing.listReservationDependencyRows(context, admissionId)
    const surgeryCatalog = this.deps.inpatientContext.readSurgeryCatalog(context)
    return {
      workspaceId: context.workspaceId,
      epoch: context.epoch,
      admissionId,
      demographics,
      encounter: depFacts.encounterVersion,
      diagnosisRevision: diagnosis.revision,
      orders: depFacts.orders,
      executions: depFacts.executions,
      requests: depFacts.requests,
      surgeryExecutions: depFacts.surgeryExecutions,
      reservations,
      charges: charges.map((charge) => ({ id: charge.id, version: charge.version, amountFen: charge.amountFen })),
      prices: {
        medications: depFacts.catalogPrices.medications,
        services: depFacts.catalogPrices.services,
        procedures: surgeryCatalog.procedures.map((item) => [item.id, item.version, item.chargeDefinition.priceFen]),
        nursingBindings: surgeryCatalog.nursingBindings.map((item) => [
          item.serviceId,
          item.serviceVersion,
          item.priceFen,
          item.procedureIds,
        ]),
        // 计价单位未确认的耗材无价格，指纹以 null 占位；补价后指纹随之变化即过期。
        materials: surgeryCatalog.materials.map((item) => [
          item.id,
          item.version,
          'chargeDefinition' in item ? item.chargeDefinition.priceFen : null,
        ]),
      },
      rulesId: this.deps.rules!.rulesId,
      rulesVersion: this.deps.rules!.version,
      paymentParameters: [
        this.#paymentParameters.defaultParameters,
        this.#paymentParameters.pciParameters,
        this.#paymentParameters.angiographyParameters,
      ],
    }
  }

  #liveGroupingInput(context: ActorContext, admission: DrgAdmissionBinding) {
    const diagnosis = this.deps.inpatientContext.readOrderDiagnosis(context, admission.id)
    const executions = this.deps.inpatientContext.readExecutedSurgeries(context, admission.id)
    const revisionRow = this.deps.inpatientContext.readLatestRecordRevision(context, admission.id)
    const confirmation = revisionRow === undefined
      ? null
      : inpatientRecordSnapshotSchema.pick({ clinical: true }).strip().parse(JSON.parse(revisionRow.snapshot_json)).clinical
    const mainProcedureExecutionId = confirmation?.mainProcedureExecutionId ?? null
    const confirmedOperationIds = mainProcedureExecutionId === null ? [] : confirmation!.operations.map((operation) => operation.id)
    const patient = this.deps.inpatientContext.readPatientDemographics(context, admission.patientId)
    const departure = this.deps.inpatientContext.readActiveDeparture(context, admission.id)
    const admittedAt = admission.admittedAt ?? undefined
    const departedAt = departure?.virtualTime
    const input: DrgGroupingInput = {
      diagnoses: groupingDiagnoses(diagnosis.entries),
      operations: executions.map((item) => ({
        code: item.actualProcedure.coding.code,
        primary: item.id === mainProcedureExecutionId,
      })),
      gender: genderOf(patient.gender),
      ...stayDemographics(patient.birthDate, admittedAt, departedAt, departure?.departureMethod ?? 'unknown'),
      birthWeightGrams: patient.birthWeightGrams,
    }
    return {
      input,
      executions,
      confirmedOperationIds,
      demographics: {
        patientVersion: patient.patientVersion,
        birthWeightObservations: patient.birthWeightObservations,
      },
    }
  }

  payerReviewPreview(context: ActorContext, admissionId: string): InpatientDrgPayerReviewPreview {
    this.deps.inpatientContext.assertReadRole(context, ['medical-insurance', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    return this.#payerBasis(context, admissionId).preview
  }

  #payerBasis(context: ActorContext, admissionId: string) {
    const { frozen, sourcesHash, chargesFen, snapshot } = this.#frozenArchive(context, admissionId)
    if (frozen.result.status !== 'grouped' || frozen.result.drgCode === null) {
      throw new DrgCnError('DRG_FROZEN_UNGROUPED', '归档冻结分组未确定病组，无法模拟核定', 409)
    }
    const reference = this.paymentReference(frozen.result)
    if (reference === null) {
      throw new DrgCnError('DRG_PAYMENT_PARAMETER_MISSING', `病组 ${frozen.result.drgCode} 不在合成支付参数覆盖范围内`, 409)
    }
    const basis = {
      admissionId,
      encounterVersion: this.deps.inpatientContext.readEncounterVersion(context, admissionId),
      archiveSourcesHash: sourcesHash,
      frozenResultHash: canonicalJsonHash(frozen),
      drgCode: reference.drgCode,
      parameterSetId: reference.parameterSetId,
      parameterVersion: reference.parameterVersion,
      simulatedPaymentFen: reference.referenceFen,
      hospitalChargesFen: chargesFen,
      differenceFen: reference.referenceFen - chargesFen,
      note: reference.note,
      paymentEstimate: frozen.paymentEstimate ?? null,
      estimateDifferenceFen: frozen.paymentEstimate == null ? null : reference.referenceFen - frozen.paymentEstimate.referenceFen,
      caseSummary: {
        recordRevision: frozen.recordRevision,
        rulesId: frozen.rulesId,
        rulesVersion: frozen.rulesVersion,
        inputCoding: frozen.inputCoding,
        codingNote: frozen.codingNote,
        groupingInput: this.#snapshotGroupingInput(snapshot),
        diagnoses: snapshot.clinical.diagnosis.entries.map(({ note: _note, ...entry }) => entry),
        operations: snapshot.clinical.operations.map((operation) => ({
          executionId: operation.id,
          procedureVersion: operation.procedureVersion,
          primary: operation.primary,
          coding: operation.actualProcedure.coding,
        })),
      },
    }
    const preview = inpatientDrgPayerReviewPreviewSchema.parse({
      ...basis,
      fingerprint: canonicalJsonHash({ workspaceId: context.workspaceId, epoch: context.epoch, ...basis }),
    })
    return { frozen, preview }
  }

  /** 医保办模拟核定：重验已审阅预览，归档冻结分组与合成参数共同确定金额。 */
  payerReview(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDrgPayerReviewCreateInputSchema.parse(raw)
    return this.deps.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.payer.review',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientDrgPayerReviewListSchema,
      authorize: () => this.deps.inpatientContext.assertRole(context, ['medical-insurance']),
    }, () => {
      const { frozen, preview } = this.#payerBasis(context, input.admissionId)
      if (input.expectedFingerprint !== preview.fingerprint) {
        throw new DrgCnError('INPATIENT_DRG_PAYER_PREVIEW_STALE', '分组或支付参数已变化，请重新读取核定预览并审阅')
      }
      const id = uuidv7()
      this.deps.repository.insertPayerReview({
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        reviewId: id,
        admissionId: input.admissionId,
        archiveSourcesHash: preview.archiveSourcesHash,
        recordRevision: frozen.recordRevision,
        frozenRulesId: frozen.rulesId,
        frozenRulesVersion: frozen.rulesVersion,
        frozenResultHash: preview.frozenResultHash,
        drgCode: preview.drgCode,
        parameterSetId: preview.parameterSetId,
        parameterVersion: preview.parameterVersion,
        simulatedPaymentFen: preview.simulatedPaymentFen,
        hospitalChargesFen: preview.hospitalChargesFen,
        differenceFen: preview.differenceFen,
        reason: input.reason,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        createdAt: this.deps.inpatientContext.virtualTime(context),
      })
      return {
        data: this.#payerReviews(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientDrgPayerReview/${id}`, versionId: '1' }],
      }
    })
  }

  payerReviews(context: ActorContext, admissionId: string): InpatientDrgPayerReviewList {
    this.deps.inpatientContext.assertReadRole(context, ['medical-insurance', 'medical-records'])
    this.deps.inpatientContext.readAdmissionBinding(context, admissionId)
    return this.#payerReviews(context, admissionId)
  }

  #payerReviews(context: ActorContext, admissionId: string): InpatientDrgPayerReviewList {
    const rows = this.deps.repository.listPayerReviews(context, admissionId)
    const archive = rows.length === 0 ? null : this.#frozenArchive(context, admissionId)
    const frozenResultHash = archive === null ? null : canonicalJsonHash(archive.frozen)
    const parameterList = [
      this.#paymentParameters.defaultParameters,
      this.#paymentParameters.pciParameters,
      this.#paymentParameters.angiographyParameters,
    ]
    return inpatientDrgPayerReviewListSchema.parse({
      admissionId,
      reviews: rows.map((row) => inpatientDrgPayerReviewSchema.parse({
        id: row.review_id,
        admissionId,
        archiveSourcesHash: row.archive_sources_hash,
        recordRevision: row.record_revision,
        frozenRulesId: row.frozen_rules_id,
        frozenRulesVersion: row.frozen_rules_version,
        frozenResultHash: row.frozen_result_hash,
        drgCode: row.drg_code,
        parameterSetId: row.parameter_set_id,
        parameterVersion: row.parameter_version,
        simulatedPaymentFen: row.simulated_payment_fen,
        hospitalChargesFen: row.hospital_charges_fen,
        paymentEstimate: archive?.sourcesHash === row.archive_sources_hash && frozenResultHash === row.frozen_result_hash
          ? archive.frozen.paymentEstimate ?? null
          : null,
        estimateDifferenceFen: archive?.sourcesHash === row.archive_sources_hash && frozenResultHash === row.frozen_result_hash
          && archive.frozen.paymentEstimate != null
          ? row.simulated_payment_fen - archive.frozen.paymentEstimate.referenceFen
          : null,
        differenceFen: row.difference_fen,
        note: parameterList.find(
          (parameters) => parameters.parameterSetId === row.parameter_set_id && parameters.version === row.parameter_version,
        )?.note ?? '历史版本的合成支付参数说明不可用；核定金额按原记录保留，不代表地区真实结算或完整盈亏。',
        reason: row.reason,
        reviewedAt: row.created_at,
      })),
    })
  }
}
