import {
  inpatientPciSelectionConfirmInputSchema,
  inpatientPciSelectionConfirmationSchema,
  inpatientPciSelectionDraftSchema,
  inpatientPciSelectionSaveInputSchema,
  inpatientPciSelectionSchema,
  pciSelectionProcedureCodes,
  type InpatientPciSelection,
  type InpatientPciSelectionParameters,
} from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientAdHocPciConversionSchema } from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import { pciPlanQuantityBasis } from '../domain/inpatient-pci-plan-basis.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

export class InpatientPciSelectionService {
  readonly #unit: InpatientUnitContext

  constructor(unit: InpatientUnitContext) {
    this.#unit = unit
  }

  read(
    context: ActorContext,
    admissionId: string,
    requestId?: string,
    source: 'current' | 'confirmation' = 'current',
  ): InpatientPciSelection {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#unit.readAdmissionBinding(context, admissionId)
    const history = this.#unit.surgeryRepo
      .listPciSelectionConfirmations(context, admissionId)
      .map(json => inpatientPciSelectionConfirmationSchema.parse(JSON.parse(json)))
    const confirmation = (requestId === undefined
      ? history[0]
      : history.find(item => item.parameters.requestId === requestId)) ?? null
    const selectionRequestId = requestId ?? confirmation?.parameters.requestId
    const drafts = source === 'confirmation'
      ? []
      : this.drafts(context, admissionId).filter(item => requestId === undefined || item.requestId === requestId)
    const draft = drafts.find(item =>
      (selectionRequestId === undefined ? confirmation === null : item.requestId === selectionRequestId)
      && (confirmation === null || item.confirmedSelectionVersion === confirmation.version || (item.edited && item.confirmedSelectionVersion === null)),
    )
    const parameters = draft?.parameters ?? confirmation?.parameters
    const installed = this.#unit.readSurgeryCatalogProceduresAndMaterials(context).materials
    const incomplete: string[] = []
    const incompatible: string[] = []
    if (!parameters) incomplete.push('尚无医生确认的测量与治疗计划')
    for (const kind of ['lesion-length', 'proximal-reference-diameter', 'distal-reference-diameter'] as const) {
      const measurement = parameters?.measurements.find(item => item.kind === kind)
      if (measurement === undefined || measurement.value === null) {
        incomplete.push(`缺少测量：${kind}`)
        continue
      }
      if (measurement.unit === null) incomplete.push(`测量单位未知：${kind}`)
      else if (measurement.unit !== 'mm') incompatible.push(`测量单位不匹配合成协议：${kind}`)
      const expectedObject = kind === 'lesion-length' ? 'lesion' : 'reference-lumen'
      if (measurement.object === 'unknown') incomplete.push(`测量对象未知：${kind}`)
      else if (measurement.object !== expectedObject) incompatible.push(`测量对象不能替代合成协议要求：${kind}`)
      if (kind === 'lesion-length' && measurement.site !== parameters!.targetSite) {
        incompatible.push('病变测量部位与靶部位矛盾')
      }
      if (!measurement.source.synthetic) {
        incompatible.push('本依据包仅核验合成病例测量，不提供真实临床适用证明')
      }
      if (kind === 'lesion-length' ? measurement.value < 5 || measurement.value > 16 : measurement.value !== 3) {
        incompatible.push(`测量不在已核验仿真范围：${kind}`)
      }
    }
    if (parameters?.requestId !== undefined) {
      const boundRequest = this.#unit.surgeryRepo.findRequest(context, admissionId, parameters.requestId)
      const adHocStatus = boundRequest?.ad_hoc_pci_json
        ? inpatientAdHocPciConversionSchema.parse(JSON.parse(boundRequest.ad_hoc_pci_json)).status
        : undefined
      if (boundRequest?.status === 'cancelled' || adHocStatus === 'cancelled') {
        incompatible.push('关联手术计划已取消，需重新确认治疗方向')
      }
    }

    const {
      evidence: pciSelectionEvidence,
      alternatives: pciSelectionAlternatives,
      equivalentGroups: pciEquivalentGroups,
      evidencePackage: pciSelectionEvidencePackage,
    } = this.#unit.external.pciSelectionEvidence

    const definitions = [...pciSelectionEvidence, ...pciSelectionAlternatives]
    const combinationAvailable = pciSelectionEvidence.every((definition) => {
      const group = pciEquivalentGroups.find(item => item.members.some(member => member.materialId === definition.materialId))
      const members = group?.members ?? [{ materialId: definition.materialId, version: definition.materialVersion }]
      return members.some(member =>
        installed.some(item => item.id === member.materialId && item.version === member.version && 'chargeDefinition' in item),
      )
    })
    const pool = definitions.map((definition) => {
      const found = installed.find(item => item.id === definition.materialId && item.version === definition.materialVersion)
      const item = found !== undefined && 'chargeDefinition' in found ? found : null
      const quantity = parameters?.plannedQuantities.find(plan => plan.category === definition.category)?.quantity ?? null
      const missing = [...incomplete]
      const notApplicable = [...incompatible]
      if (item === null) missing.push('本院尚未安装此版本的可收费耗材')
      if (!combinationAvailable) missing.push('合成兼容组合存在未安装或版本不匹配的器械')
      if (quantity === null) missing.push('缺少医生独立确认的预计数量及依据')
      else if (quantity !== 1) notApplicable.push('预计数量不在已核验的单病变各一件仿真范围')
      const group = pciEquivalentGroups.find(candidate => candidate.members.some(member => member.materialId === definition.materialId))
      const approved = confirmation?.parameters.approvedMaterialIds ?? []
      if (!draft && !approved.includes(definition.materialId) && !group?.members.some(member => approved.includes(member.materialId))) {
        missing.push('医生尚未认可此具体候选')
      }
      if (item?.chargeDefinition.priceFen === 0) missing.push('缺少有效正数院内收费价')
      const amount = item === null || quantity === null || item.chargeDefinition.priceFen === 0
        ? null
        : item.chargeDefinition.priceFen * quantity
      if (amount !== null && !Number.isSafeInteger(amount)) missing.push('预计收费超出安全整数范围')
      return {
        ...definition,
        item,
        equivalenceGroupId: group?.id ?? null,
        measurementCompatible: incompatible.length === 0,
        eligibility: item === null ? 'unavailable' : notApplicable.length > 0 ? 'inapplicable' : missing.length > 0 ? 'incomplete' : 'valid',
        missing: [...missing, ...notApplicable],
        expectedQuantity: quantity,
        expectedAmountFen: amount !== null && Number.isSafeInteger(amount) ? amount : null,
      }
    })
    const candidates = pciSelectionEvidence.map((definition) => {
      const group = pciEquivalentGroups.find(candidate => candidate.members.some(member => member.materialId === definition.materialId))
      const chosen = group?.members.find(member => parameters?.approvedMaterialIds.includes(member.materialId))?.materialId ?? definition.materialId
      return pool.find(candidate => candidate.materialId === chosen)!
    })
    const alternatives = pool.filter(candidate => !candidates.some(selected => selected.materialId === candidate.materialId))
    return inpatientPciSelectionSchema.parse({
      admissionId,
      confirmation,
      history,
      evidencePackage: pciSelectionEvidencePackage,
      candidates,
      alternatives,
      drafts,
    })
  }

  drafts(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Array<z.infer<typeof inpatientPciSelectionDraftSchema>> {
    return this.#unit.surgeryRepo
      .listPciSelectionDraftJsons(context, admissionId)
      .map(json => inpatientPciSelectionDraftSchema.parse(JSON.parse(json)))
  }

  prepareDraft(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
    requestId: string,
  ): void {
    const request = this.#unit.surgeryRepo.findRequest(context, admissionId, requestId)
    if (!request) return
    let procedure: { coding: { code: string; display: string } }
    if (['requested', 'ready'].includes(request.status)) {
      procedure = z.object({ coding: z.object({ code: z.string(), display: z.string() }) }).parse(
        JSON.parse(request.planned_procedure_json),
      )
    } else if (request.status === 'standby-pci' && request.ad_hoc_pci_json !== null) {
      const adHoc = inpatientAdHocPciConversionSchema.parse(JSON.parse(request.ad_hoc_pci_json))
      if (adHoc.status !== 'converted') return
      procedure = adHoc.procedure
    } else {
      return
    }
    if (!pciSelectionProcedureCodes.includes(procedure.coding.code)) return
    const confirmed = this.#unit.surgeryRepo.hasPciSelectionForRequest(context, admissionId, requestId)
    if (confirmed || this.drafts(context, admissionId).some(draft => draft.requestId === requestId)) return
    const report = this.#unit.diagnostics
      .readInpatientAngiographyReports(context, admissionId)
      .find(item => (item.status === 'final' || item.status === 'partial') && (item.targetSite !== null || item.measurements.length > 0))
    if (!report) return
    const draft = inpatientPciSelectionDraftSchema.parse({
      requestId,
      version: 1,
      reportId: report.id,
      reportVersion: report.version,
      edited: false,
      confirmedSelectionVersion: null,
      parameters: {
        requestId,
        treatmentPlan: procedure.coding.display,
        targetSite: report.targetSite,
        measurements: report.measurements,
        approvedMaterialIds: [],
        plannedQuantities: this.#unit.external.pciSelectionEvidence.evidence.map(item => ({
          category: item.category,
          quantity: 1,
          basis: pciPlanQuantityBasis(item.category, report, 1, item.evidence),
        })),
      },
    })
    this.#unit.surgeryRepo.insertPciSelectionDraft(context, admissionId, requestId, JSON.stringify(draft))
  }

  preparePending(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string): void {
    const requests = this.#unit.surgeryRepo.listRequests(context, admissionId)
    for (const request of requests) {
      this.prepareDraft(context, admissionId, request.request_id)
    }
  }

  save(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPciSelectionSaveInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.pci-selection.save',
      expectedVersions: {},
      dataSchema: inpatientPciSelectionSchema,
      authorize: () => {
        this.#unit.assertRole(context, ['inpatient-doctor'])
        this.#unit.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      this.#unit.assertAdmitted(context, input.admissionId)
      const draft = this.drafts(context, input.admissionId).find(item => item.requestId === input.requestId)
      const request = this.#unit.surgeryRepo.findRequest(context, input.admissionId, input.requestId)
      const adHocStatus = request?.ad_hoc_pci_json
        ? inpatientAdHocPciConversionSchema.parse(JSON.parse(request.ad_hoc_pci_json)).status
        : undefined
      const isAdHocActive = request?.status === 'standby-pci' && adHocStatus === 'converted'
      const activeStage = isAdHocActive ? 'ad-hoc-pci' : 'primary'
      const inProgress = this.#unit.surgeryRepo.listExecutions(context, input.admissionId, 'in-progress')
      if (
        !draft
        || draft.version !== input.expectedDraftVersion
        || !request
        || (!['requested', 'ready'].includes(request.status) && !isAdHocActive)
        || (input.parameters.requestId !== undefined && input.parameters.requestId !== input.requestId)
        || inProgress.some(item => item.request_id === input.requestId && item.execution_stage === activeStage)
      ) {
        throw new InpatientError('INPATIENT_PCI_SELECTION_CONFLICT', '选型草稿或关联计划已变化，请刷新后核对')
      }
      const parameters = { ...input.parameters, requestId: input.requestId }
      this.#unit.surgeryRepo.updatePciSelectionDraft(
        context,
        input.requestId,
        JSON.stringify({
          ...draft,
          version: draft.version + 1,
          edited: true,
          confirmedSelectionVersion: null,
          parameters: {
            ...parameters,
            measurements: this.#measurementSources(
              context,
              input.admissionId,
              parameters,
              { reference: `InpatientPciSelectionDraft/${input.requestId}`, version: String(draft.version + 1) },
            ),
          },
        }),
      )
      return {
        data: this.read(context, input.admissionId, input.requestId),
        effects: [{
          kind: 'updated' as const,
          reference: `InpatientPciSelectionDraft/${input.requestId}`,
          versionId: String(draft.version + 1),
        }],
      }
    })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPciSelectionConfirmInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.pci-selection.confirm',
      expectedVersions: {},
      dataSchema: inpatientPciSelectionSchema,
      authorize: () => {
        this.#unit.assertRole(context, ['inpatient-doctor'])
        this.#unit.admissionBinding(context, input.admissionId)
      },
    }, () => {
      const admission = this.#unit.assertAdmitted(context, input.admissionId)
      const effects: CommandEffect[] = []
      const confirmation = this.#confirmInTransaction(context, input, effects)
      const quality = this.#unit.cds.enforceClinicalQuality(context, {
        check: this.#unit.cds.evaluateInpatientPciPlanQuality(context, {
          admissionId: admission.id,
          requestId: input.parameters.requestId,
          reportReferences: confirmation.parameters.measurements.map(item => item.source.reference),
        }),
        operation: 'inpatient.pci-selection.confirm',
        override: input.clinicalOverride,
        patientId: admission.patientId,
        subjectReference: `Encounter/${admission.id}`,
      })
      effects.push(...quality.effects)
      const draft = this.drafts(context, input.admissionId).find(item => item.requestId === input.parameters.requestId)
      if (draft) {
        this.#unit.surgeryRepo.updatePciSelectionDraft(
          context,
          draft.requestId,
          JSON.stringify({
            ...draft,
            version: draft.version + 1,
            edited: true,
            parameters: confirmation.parameters,
            confirmedSelectionVersion: confirmation.version,
          }),
        )
        effects.push({
          kind: 'updated',
          reference: `InpatientPciSelectionDraft/${draft.requestId}`,
          versionId: String(draft.version + 1),
        })
      }
      return {
        data: this.read(context, input.admissionId),
        effects,
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  confirmDraftInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    materialIds: string[],
    effects: CommandEffect[],
  ): z.infer<typeof inpatientPciSelectionConfirmationSchema> | null {
    const selected = this.read(context, admissionId, requestId)
    const draft = selected.drafts?.find(item =>
      item.requestId === requestId
      && (selected.confirmation === null
        || item.confirmedSelectionVersion === selected.confirmation.version
        || (item.edited && item.confirmedSelectionVersion === null)),
    )
    if (selected.confirmation === null || draft?.confirmedSelectionVersion === null) {
      const admission = this.#unit.admissionBinding(context, admissionId)
      this.#unit.cds.enforceClinicalQuality(context, {
        check: this.#unit.cds.evaluateInpatientPciPlanQuality(context, {
          admissionId,
          requestId,
          reportReferences: draft?.parameters.measurements.map(item => item.source.reference),
        }),
        operation: 'inpatient.pci-selection.confirm',
        override: undefined,
        patientId: admission.patientId,
        subjectReference: `Encounter/${admissionId}`,
      })
    }
    if (!draft) {
      const confirmed = selected.confirmation
      if (
        !confirmed
        || (confirmed.parameters.approvedMaterialIds.length === materialIds.length
          && materialIds.every(id => confirmed.parameters.approvedMaterialIds.includes(id)))
      ) {
        return confirmed
      }
      const current = this.read(context, admissionId).history[0]
      return this.#confirmInTransaction(
        context,
        inpatientPciSelectionConfirmInputSchema.parse({
          admissionId,
          expectedVersion: current?.version ?? 0,
          parameters: { ...confirmed.parameters, approvedMaterialIds: materialIds },
        }),
        effects,
      )
    }
    const current = this.read(context, admissionId).history[0]
    const confirmation = this.#confirmInTransaction(
      context,
      inpatientPciSelectionConfirmInputSchema.parse({
        admissionId,
        expectedVersion: current?.version ?? 0,
        parameters: { ...draft.parameters, approvedMaterialIds: materialIds },
      }),
      effects,
    )
    this.#unit.surgeryRepo.updatePciSelectionDraft(
      context,
      requestId,
      JSON.stringify({ ...draft, confirmedSelectionVersion: confirmation.version }),
    )
    return confirmation
  }

  #confirmInTransaction(
    context: ActorContext,
    input: z.infer<typeof inpatientPciSelectionConfirmInputSchema>,
    effects: CommandEffect[],
  ): z.infer<typeof inpatientPciSelectionConfirmationSchema> {
    this.#unit.assertNotArchived(context, input.admissionId)
    this.#unit.assertAdmitted(context, input.admissionId)
    const current = this.read(context, input.admissionId).history[0] ?? null
    if ((current?.version ?? 0) !== input.expectedVersion) {
      throw new InpatientError('INPATIENT_PCI_SELECTION_CONFLICT', '选型参数版本已变化，请刷新后重新确认')
    }
    if (input.parameters.requestId !== undefined) {
      const bound = this.#unit.surgeryRepo.findRequest(context, input.admissionId, input.parameters.requestId)
      const validPrimary = bound !== undefined
        && ['requested', 'ready'].includes(bound.status)
        && pciSelectionProcedureCodes.includes(
          z.object({ coding: z.object({ code: z.string() }) }).parse(JSON.parse(bound.planned_procedure_json)).coding.code,
        )
      const validAdHoc = bound !== undefined
        && bound.status === 'standby-pci'
        && bound.ad_hoc_pci_json !== null
        && (() => {
          const adHoc = inpatientAdHocPciConversionSchema.parse(JSON.parse(bound.ad_hoc_pci_json))
          return adHoc.status === 'converted' && pciSelectionProcedureCodes.includes(adHoc.procedure.coding.code)
        })()
      if (!validPrimary && !validAdHoc) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '关联手术须为本次住院有效 PCI 计划')
      }
    }
    const id = current?.id ?? uuidv7()
    const version = input.expectedVersion + 1
    const confirmation = inpatientPciSelectionConfirmationSchema.parse({
      id,
      version,
      parameters: {
        ...input.parameters,
        measurements: this.#measurementSources(
          context,
          input.admissionId,
          input.parameters,
          { reference: `InpatientPciSelection/${id}`, version: String(version) },
        ),
      },
      confirmedBy: context.actorId,
      practitionerRoleId: context.practitionerRoleId,
      confirmedAt: this.#unit.virtualTime(context),
    })
    this.#unit.surgeryRepo.insertPciSelection(context, {
      admissionId: input.admissionId,
      selectionId: confirmation.id,
      version: confirmation.version,
      confirmationJson: JSON.stringify(confirmation),
    })
    effects.push({
      kind: current === null ? 'created' : 'updated',
      reference: `InpatientPciSelection/${confirmation.id}`,
      versionId: String(confirmation.version),
    })
    return confirmation
  }

  #measurementSources(
    context: ActorContext,
    admissionId: string,
    parameters: Pick<InpatientPciSelectionParameters, 'requestId' | 'measurements'>,
    manual: { reference: string; version: string },
  ) {
    const binding = this.drafts(context, admissionId).find(item => item.requestId === parameters.requestId)
    const reports = this.#unit.diagnostics
      .readInpatientAngiographyReports(context, admissionId)
      .filter(report => ['final', 'partial'].includes(report.status))
    return parameters.measurements.map((measurement) => {
      const report = binding
        ? reports.find(item => item.id === binding.reportId && item.version === binding.reportVersion)
        : reports.find(item => `DiagnosticReport/${item.id}` === measurement.source.reference)
      if (!binding && !measurement.source.reference.startsWith('DiagnosticReport/')) return measurement
      const original = report?.measurements.find(item => item.kind === measurement.kind)
      if (
        original
        && (['object', 'site', 'value', 'unit', 'method'] as const).every(field => measurement[field] === original[field])
      ) {
        return original
      }
      return {
        ...measurement,
        source: {
          ...manual,
          synthetic: report?.synthetic ?? measurement.source.synthetic,
          note: `医生人工修订；${report ? `原报告 DiagnosticReport/${report.id} v${report.version}` : '原报告来源无法核对'}`,
        },
      }
    })
  }
}
