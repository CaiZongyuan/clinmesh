import { createHash } from 'node:crypto'
import { inpatientDischargeGroupPayloadSchema } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import {
  inpatientDepartInputSchema,
  inpatientDischargeEventsSchema,
  inpatientDischargeInputSchema,
  inpatientDischargeIssueInputSchema,
  inpatientDischargeResponseSchema,
  inpatientSettleInputSchema,
  inpatientSettlementPreviewSchema,
  inpatientSettlementResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  provenanceAgents,
  type ActorContext,
  type CommandEffect,
} from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import { dischargeActionTransition } from '../domain/inpatient-rules.ts'
import type {
  InpatientChangesetExecutionResult,
  InpatientDischargeChangesetExtension,
} from '../ports.ts'
import type { InpatientSurgeryService } from './inpatient-surgery.ts'
import type { InpatientTransfersService } from './inpatient-transfers.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

export class InpatientDischargeService {
  readonly #unit: InpatientUnitContext
  readonly #surgery: InpatientSurgeryService
  readonly #transfers: InpatientTransfersService
  #changesetExtension: InpatientDischargeChangesetExtension | undefined

  constructor(
    unit: InpatientUnitContext,
    surgery: InpatientSurgeryService,
    transfers: InpatientTransfersService,
  ) {
    this.#unit = unit
    this.#surgery = surgery
    this.#transfers = transfers
  }

  setChangesetExtension(extension: InpatientDischargeChangesetExtension | undefined): void {
    this.#changesetExtension = extension
  }

  read(context: ActorContext, admissionId: string) {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#unit.readAdmissionBinding(context, admissionId)
    return inpatientDischargeEventsSchema.parse({ admissionId, events: this.events(context, admissionId) })
  }

  events(context: ActorContext, admissionId: string) {
    return this.#unit.listDischargeEvents(context, admissionId)
  }

  activeDeparture(context: ActorContext, admissionId: string) {
    return this.#unit.activeDeparture(context, admissionId)
  }

  action(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'issue' | 'depart' | 'recall' | 'clear',
    options?: { readonly draftingAgentActorIds?: readonly string[] | undefined },
  ) {
    const issueInput = action === 'issue' ? inpatientDischargeIssueInputSchema.parse(raw) : undefined
    const input = action === 'depart'
      ? inpatientDepartInputSchema.parse(raw)
      : issueInput ?? inpatientDischargeInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.discharge.${action}`,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientDischargeResponseSchema.shape.data,
      authorize: () => {
        this.#unit.assertRole(context, ['depart', 'clear'].includes(action) ? ['ward-nurse'] : ['inpatient-doctor'])
        this.#unit.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#unit.admissionBinding(context, input.admissionId)
      const admission = this.#unit.detail(context, input.admissionId).admission
      this.#unit.assertNotArchived(context, input.admissionId)
      const { fromStatus, toStatus, requiredFinancialStatus } = dischargeActionTransition(action)
      if (
        admission.status !== fromStatus
        || admission.financialStatus !== requiredFinancialStatus
        || admission.bedId === undefined
      ) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '当前住院、财务或床位状态不允许此出院动作')
      }
      this.#assertNoPending(context, input.admissionId)
      const departure = action === 'recall'
        ? this.events(context, input.admissionId).filter(event => event.kind === 'depart').at(-1)
        : undefined
      if (action === 'recall' && (departure === undefined || departure.bedId !== admission.bedId)) {
        throw new InpatientError('INPATIENT_RECALL_WINDOW_CLOSED', '原床未保留，不能召回')
      }
      if (action === 'depart') this.assertOrdersFinished(context, input.admissionId)
      const id = uuidv7()
      const now = this.#unit.virtualTime(context)
      const quality = action === 'issue'
        ? this.#unit.cds.enforceClinicalQuality(context, {
            check: this.#unit.cds.evaluateInpatientDischargeQuality(context, {
              admissionId: input.admissionId,
              patientId: admission.patientId,
              cutoff: now,
            }),
            operation: 'inpatient.discharge.issue',
            override: issueInput?.clinicalOverride,
            patientId: admission.patientId,
            subjectReference: `Encounter/${input.admissionId}`,
          })
        : { effects: [] }
      const transitioned = this.#unit.admissionRepo.transitionAdmissionStatus(context, {
        admissionId: input.admissionId,
        fromStatus,
        toStatus,
        requiredFinancialStatus,
      })
      if (!transitioned) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '住院状态已变化')
      }
      if (action === 'clear') {
        this.#unit.admissionRepo.endActiveOccupancy(context, input.admissionId, now)
      }
      if (action === 'depart' || action === 'clear') {
        this.#unit.agentActionProposalLifecycle?.expirePendingProposalsForSubject(context, {
          subjectKind: 'inpatient',
          subjectId: input.admissionId,
          expiredAt: now,
        })
      }
      this.#unit.admissionRepo.insertDischargeEvent(context, {
        eventId: id,
        admissionId: input.admissionId,
        kind: action,
        reason: input.reason,
        bedId: admission.bedId,
        departureMethod: 'departureMethod' in input && typeof input.departureMethod === 'string'
          ? input.departureMethod
          : null,
        reversesEventId: departure?.id ?? null,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        virtualTime: now,
      })
      const existing = this.#unit.fhir.read(context, 'Encounter', input.admissionId)
      const locations = z.array(z.object({
        location: z.object({ reference: z.string() }),
        status: z.string(),
        period: z.object({ start: z.string(), end: z.string().optional() }),
      })).parse(existing.location)
      const actualPeriod = z.object({ start: z.string(), end: z.string().optional() }).parse(existing.actualPeriod)
      const encounter = this.#unit.fhir.update(context, {
        ...existing,
        status: action === 'clear' ? 'completed' : action === 'depart' ? 'discharged' : 'in-progress',
        actualPeriod: action === 'depart'
          ? { ...actualPeriod, end: now }
          : action === 'recall'
            ? { start: actualPeriod.start }
            : actualPeriod,
        extension: [
          ...(Array.isArray(existing.extension)
            ? existing.extension.filter(value =>
                z.object({ url: z.string() }).parse(value).url
                !== 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-administrative-status',
              )
            : []),
          {
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-administrative-status',
            valueCode: toStatus,
          },
        ],
        location: action === 'depart'
          ? locations.map(location =>
              location.status === 'active'
                ? { ...location, status: 'completed', period: { ...location.period, end: now } }
                : location,
            )
          : action === 'recall'
            ? [...locations, { location: { reference: `Location/${admission.bedId}` }, status: 'active', period: { start: now } }]
            : locations,
      }, input.encounterVersion)
      const effects: CommandEffect[] = [
        { kind: 'updated' as const, reference: `Encounter/${input.admissionId}`, versionId: encounter.meta!.versionId! },
        { kind: 'created' as const, reference: `InpatientDischargeEvent/${id}`, versionId: '1' },
        ...quality.effects,
      ]
      const warnings: string[] = []
      if (action === 'issue') {
        const unsignedOrderDraftCount = this.#changesetExtension?.countUnsignedOrderDrafts(
          context,
          input.admissionId,
        ) ?? 0
        if (unsignedOrderDraftCount > 0) {
          warnings.push(
            `当前住院仍有 ${unsignedOrderDraftCount} 条未签批的住院医嘱草稿，请确认是否继续开立出院医嘱；患者离院时未签批草稿将自动丢弃`,
          )
        }
        if (options?.draftingAgentActorIds !== undefined) {
          const provenanceId = uuidv7()
          const provenance = transaction.fhir.createImmutable(context, {
            resourceType: 'Provenance',
            id: provenanceId,
            target: [{ reference: `Encounter/${input.admissionId}` }],
            recorded: now,
            activity: { text: 'Inpatient discharge order signing' },
            agent: provenanceAgents(context, 'Inpatient discharge order signer', {
              draftingAgentActorIds: options.draftingAgentActorIds,
            }),
          })
          effects.push({
            kind: 'created' as const,
            reference: `Provenance/${provenance.id}`,
            versionId: provenance.meta?.versionId ?? '1',
          })
        }
      }
      if (action === 'depart') {
        this.#changesetExtension?.onPatientDeparted(context, {
          admissionId: input.admissionId,
          departedAt: now,
          departureMethod: 'departureMethod' in input && typeof input.departureMethod === 'string'
            ? input.departureMethod
            : undefined,
        })
      }
      return {
        data: this.#unit.detail(context, input.admissionId),
        effects,
        ...(warnings.length === 0 ? {} : { warnings }),
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  executeChangesetDischargeGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): InpatientChangesetExecutionResult {
    const encounterRef = `Encounter/${input.admissionId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw new InpatientError('INPATIENT_STATE_CONFLICT', `期望版本必须包含 ${encounterRef}`)
    }
    const parsed = inpatientDischargeGroupPayloadSchema.parse(input.payload)
    const reason = parsed.reason?.trim()
    if (reason === undefined || reason.length === 0) {
      throw new InpatientError('INPATIENT_STATE_CONFLICT', '出院医嘱草稿缺少出院原因（reason）')
    }
    const issueResult = this.action(
      input.context,
      {
        admissionId: input.admissionId,
        encounterVersion,
        reason,
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
      },
      input.idempotencyKey,
      'issue',
      { draftingAgentActorIds: input.draftingAgentActorIds ?? [] },
    )
    const provenanceRef = issueResult.effects.find(effect => effect.reference.startsWith('Provenance/'))?.reference
    return {
      catalogOperationId: 'inpatient.discharge.issue',
      commandOperation: 'inpatient.discharge.issue',
      data: {
        admissionId: input.admissionId,
        admission: issueResult.data.admission,
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
        ...(parsed.followUpPlan === undefined ? {} : { followUpPlan: parsed.followUpPlan }),
        ...(parsed.dischargeSummary === undefined ? {} : { dischargeSummary: parsed.dischargeSummary }),
        ...(parsed.medicationsNote === undefined ? {} : { medicationsNote: parsed.medicationsNote }),
      },
      effects: issueResult.effects,
      warnings: issueResult.warnings,
      updatedVersions: {
        [encounterRef]: issueResult.data.admission.versionId,
      },
    }
  }

  #assertNoPending(context: ActorContext, admissionId: string): void {
    this.#surgery.assertNoPending(context, admissionId)
    this.#unit.diagnostics.assertNoPendingInpatientInvestigations(context, admissionId)
    this.#transfers.assertNoPending(context, admissionId)
  }

  assertOrdersFinished(context: ActorContext, admissionId: string): void {
    if (
      this.#unit.pharmacy.hasPendingInpatientOrders(context, admissionId)
      || this.#unit.pharmacy.hasPendingInpatientExecutions(context, admissionId)
    ) {
      throw new InpatientError('INPATIENT_DISCHARGE_PENDING_ORDERS', '请先停嘱并核停，完成或取消在途执行单')
    }
  }

  preview(context: ActorContext, admissionId: string) {
    this.#unit.assertReadRole(context, ['cashier'])
    return this.#unit.external.consistentRead(() => this.snapshot(context, admissionId))
  }

  snapshot(context: ActorContext, admissionId: string) {
    const admission = this.#unit.readAdmissionBinding(context, admissionId)
    const encounterVersion = this.#unit.fhir.read(context, 'Encounter', admissionId).meta!.versionId!
    const facts = this.#unit.billing.readInpatientChargeFacts(context, admissionId)
    const ledger = this.#unit.billing.readInpatientSettlementLedger(context, admissionId)
    const depositFen = z.number().int().nonnegative().safe().parse(
      ledger.deposits.reduce((sum, row) => sum + row.amount_fen, 0),
    )
    const transactions = [
      ...ledger.deposits.map(row => ({
        id: row.transaction_id,
        kind: 'deposit' as const,
        amountFen: row.amount_fen,
        virtualTime: row.virtual_time,
      })),
      ...ledger.settlementTransactions.map(row => ({
        id: row.transaction_id,
        kind: row.kind,
        amountFen: row.amount_fen,
        virtualTime: row.virtual_time,
        ...(row.source_deposit_id === null ? {} : { sourceDepositId: row.source_deposit_id }),
      })),
      ...ledger.supplementRefunds.map(row => ({
        id: row.refund_id,
        kind: 'refund' as const,
        amountFen: row.amount_fen,
        virtualTime: row.virtual_time,
        sourceSupplementId: row.source_payment_id,
      })),
    ]
    const stored = ledger.settlementRow
    const settledPreview = stored === undefined
      ? undefined
      : inpatientSettlementPreviewSchema.parse(JSON.parse(stored.preview_json))
    // Once settled, records keep the exact original allocation even after later compensation.
    const insurance = settledPreview === undefined
      ? this.#currentInsurance(context, admissionId)
      : settledPreview.insurance
    const patientFen = insurance?.patientFen ?? facts.chargesFen
    const data = {
      admissionId,
      encounterVersion,
      status: admission.status,
      financialStatus: admission.financialStatus,
      ...facts,
      depositFen,
      balanceFen: patientFen - depositFen,
      ...(insurance === undefined ? {} : { insurance }),
      transactions,
      ...(stored === undefined || settledPreview === undefined
        ? {}
        : {
            settlement: {
              id: stored.settlement_id,
              fingerprint: settledPreview.fingerprint,
              chargesFen: settledPreview.chargesFen,
              depositFen: settledPreview.depositFen,
              balanceFen: settledPreview.balanceFen,
              settledAt: stored.settled_at,
            },
          }),
    }
    const accountVersion = this.#unit.fhir.read(context, 'Account', admissionId).meta!.versionId!
    const fundingFingerprint = admission.financialStatus === 'open'
      ? this.#unit.billing.readInpatientFundingFingerprint(context, admissionId)
      : undefined
    return inpatientSettlementPreviewSchema.parse({
      ...data,
      fingerprint: createHash('sha256').update(JSON.stringify({
        ...data,
        accountVersion,
        ...(fundingFingerprint === undefined ? {} : { fundingFingerprint }),
      })).digest('hex'),
    })
  }

  #currentInsurance(context: ActorContext, admissionId: string) {
    const result = this.#unit.billing.readCurrentInpatientInsuranceAllocation(context, admissionId)
    if (result.stale) {
      throw new InpatientError('INSURANCE_SOURCE_STALE', '住院费用已变化，请撤销原待遇并重新审阅医保分配')
    }
    return result.allocation
  }

  settle(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSettleInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.discharge.settle',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientSettlementResponseSchema.shape.data,
      authorize: () => {
        this.#unit.assertRole(context, ['cashier'])
        this.#unit.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#unit.admissionBinding(context, input.admissionId)
      const preview = this.snapshot(context, input.admissionId)
      this.#unit.assertNotArchived(context, input.admissionId)
      if (preview.status !== 'departed' || preview.financialStatus !== 'open') {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '仅已出区且未结算住院可结算')
      }
      this.#assertNoPending(context, input.admissionId)
      this.assertOrdersFinished(context, input.admissionId)
      if (
        preview.fingerprint !== input.fingerprint
        || preview.chargesFen !== input.expectedChargesFen
        || preview.balanceFen !== input.expectedBalanceFen
      ) {
        throw new InpatientError('INPATIENT_SETTLEMENT_PREVIEW_STALE', '账目或资金已变化，请明确重新预览后结算')
      }
      this.#unit.billing.prepareInpatientFirstSettlement(context, input.admissionId)
      if (!this.#unit.admissionRepo.markAdmissionSettled(context, input.admissionId)) {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '出区或财务状态已变化')
      }
      const id = uuidv7()
      const now = this.#unit.virtualTime(context)
      const effects: CommandEffect[] = []
      this.#unit.billing.commitInpatientFirstSettlementLedger(context, {
        admissionId: input.admissionId,
        settlementId: id,
        previewJson: JSON.stringify(preview),
        settledAt: now,
      }, effects)
      const account = this.#unit.fhir.read(context, 'Account', input.admissionId)
      const updatedAccount = this.#unit.fhir.update(context, { ...account, status: 'inactive' }, account.meta!.versionId!)
      const encounter = this.#unit.fhir.read(context, 'Encounter', input.admissionId)
      const updatedEncounter = this.#unit.fhir.update(
        context,
        {
          ...encounter,
          extension: [
            ...(Array.isArray(encounter.extension) ? encounter.extension : []),
            {
              url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-financial-status',
              valueCode: 'settled',
            },
          ],
        },
        input.encounterVersion,
      )
      effects.push(
        { kind: 'updated', reference: `Account/${input.admissionId}`, versionId: updatedAccount.meta!.versionId! },
        { kind: 'updated', reference: `Encounter/${input.admissionId}`, versionId: updatedEncounter.meta!.versionId! },
      )
      return { data: this.snapshot(context, input.admissionId), effects }
    })
  }
}
