import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { pciSelectionProcedureCodes, inpatientPciSelectionSchema, inpatientPciSelectionConfirmationSchema, inpatientPciSelectionConfirmInputSchema, inpatientPciSelectionDraftSchema, inpatientPciSelectionSaveInputSchema, type InpatientPciSelectionParameters } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientAdHocPciConversionSchema } from '@clinmesh/contracts/inpatient-surgery'
import type { ActorContext, CommandEffect } from './command-executor.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'
import { pciSelectionEvidence, pciSelectionEvidencePackage, pciSelectionAlternatives, pciEquivalentGroups } from './scenario-data/pci-selection-evidence.ts'
import { pciPlanQuantityBasis } from './inpatient-pci-plan-basis.ts'

export class InpatientPciSelection {
  constructor(readonly owner: InpatientService) {}

  read(context: ActorContext, admissionId: string, requestId?: string, source: 'current' | 'confirmation' = 'current') {
    this.owner.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.owner.readAdmissionBinding(context, admissionId)
    const rows = z.array(z.object({ confirmation_json: z.string() })).parse(this.owner.database.driver.prepare(
      'SELECT confirmation_json FROM inpatient_pci_selection WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY version DESC')
      .all(context.workspaceId, context.epoch, admissionId))
    const history = rows.map(row => inpatientPciSelectionConfirmationSchema.parse(JSON.parse(row.confirmation_json)))
    const confirmation = (requestId === undefined ? history[0] : history.find(item => item.parameters.requestId === requestId)) ?? null
    const selectionRequestId = requestId ?? confirmation?.parameters.requestId
    const drafts = source === 'confirmation' ? [] : this.drafts(context, admissionId).filter(item => requestId === undefined || item.requestId === requestId)
    const draft = drafts.find(item => (selectionRequestId === undefined ? confirmation === null : item.requestId === selectionRequestId)
      && (confirmation === null || item.confirmedSelectionVersion === confirmation.version || item.edited && item.confirmedSelectionVersion === null))
    const parameters = draft?.parameters ?? confirmation?.parameters
    const installed = this.owner.surgery.catalog(context).materials
    const incomplete: string[] = [], incompatible: string[] = []
    if (!parameters) incomplete.push('尚无医生确认的测量与治疗计划')
    for (const kind of ['lesion-length', 'proximal-reference-diameter', 'distal-reference-diameter'] as const) {
      const measurement = parameters?.measurements.find(item => item.kind === kind)
      if (measurement === undefined || measurement.value === null) { incomplete.push(`缺少测量：${kind}`); continue }
      if (measurement.unit === null) incomplete.push(`测量单位未知：${kind}`)
      else if (measurement.unit !== 'mm') incompatible.push(`测量单位不匹配合成协议：${kind}`)
      const expectedObject = kind === 'lesion-length' ? 'lesion' : 'reference-lumen'
      if (measurement.object === 'unknown') incomplete.push(`测量对象未知：${kind}`)
      else if (measurement.object !== expectedObject) incompatible.push(`测量对象不能替代合成协议要求：${kind}`)
      if (kind === 'lesion-length' && measurement.site !== parameters!.targetSite) incompatible.push('病变测量部位与靶部位矛盾')
      if (!measurement.source.synthetic) incompatible.push('本依据包仅核验合成病例测量，不提供真实临床适用证明')
      if (kind === 'lesion-length' ? measurement.value < 5 || measurement.value > 16 : measurement.value !== 3)
        incompatible.push(`测量不在已核验仿真范围：${kind}`)
    }
    if (parameters?.requestId !== undefined) {
      const boundRequest = this.owner.surgery.read(context, admissionId).requests.find(request => request.id === parameters.requestId)
      if (boundRequest?.status === 'cancelled' || boundRequest?.adHocPci?.status === 'cancelled') {
        incompatible.push('关联手术计划已取消，需重新确认治疗方向')
      }
    }
    const definitions = [...pciSelectionEvidence, ...pciSelectionAlternatives]
    const combinationAvailable = pciSelectionEvidence.every(definition => {
      const group = pciEquivalentGroups.find(group => group.members.some(member => member.materialId === definition.materialId))
      const members = group?.members ?? [{ materialId: definition.materialId, version: definition.materialVersion }]
      return members.some(member => installed.some(item => item.id === member.materialId && item.version === member.version && 'chargeDefinition' in item))
    })
    const pool = definitions.map(definition => {
      const found = installed.find(item => item.id === definition.materialId && item.version === definition.materialVersion)
      const item = found !== undefined && 'chargeDefinition' in found ? found : null
      const quantity = parameters?.plannedQuantities.find(plan => plan.category === definition.category)?.quantity ?? null
      const missing = [...incomplete], notApplicable = [...incompatible]
      if (item === null) missing.push('本院尚未安装此版本的可收费耗材')
      if (!combinationAvailable) missing.push('合成兼容组合存在未安装或版本不匹配的器械')
      if (quantity === null) missing.push('缺少医生独立确认的预计数量及依据')
      else if (quantity !== 1) notApplicable.push('预计数量不在已核验的单病变各一件仿真范围')
      const group = pciEquivalentGroups.find(group => group.members.some(member => member.materialId === definition.materialId))
      const approved = confirmation?.parameters.approvedMaterialIds ?? []
      if (!draft && !approved.includes(definition.materialId) && !group?.members.some(member => approved.includes(member.materialId))) missing.push('医生尚未认可此具体候选')
      if (item?.chargeDefinition.priceFen === 0) missing.push('缺少有效正数院内收费价')
      const amount = item === null || quantity === null || item.chargeDefinition.priceFen === 0 ? null : item.chargeDefinition.priceFen * quantity
      if (amount !== null && !Number.isSafeInteger(amount)) missing.push('预计收费超出安全整数范围')
      return { ...definition, item, equivalenceGroupId: group?.id ?? null, measurementCompatible: incompatible.length === 0, eligibility: item === null ? 'unavailable' : notApplicable.length > 0 ? 'inapplicable' : missing.length > 0 ? 'incomplete' : 'valid',
        missing: [...missing, ...notApplicable],
        expectedQuantity: quantity, expectedAmountFen: amount !== null && Number.isSafeInteger(amount) ? amount : null }
    })
    const candidates = pciSelectionEvidence.map(definition => {
      const group = pciEquivalentGroups.find(group => group.members.some(member => member.materialId === definition.materialId))
      const chosen = group?.members.find(member => parameters?.approvedMaterialIds.includes(member.materialId))?.materialId ?? definition.materialId
      return pool.find(candidate => candidate.materialId === chosen)!
    })
    const alternatives = pool.filter(candidate => !candidates.some(selected => selected.materialId === candidate.materialId))
    return inpatientPciSelectionSchema.parse({ admissionId, confirmation, history, evidencePackage: pciSelectionEvidencePackage, candidates, alternatives, drafts })
  }

  drafts(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    return z.array(z.object({ draft_json: z.string() })).parse(this.owner.database.driver.prepare(`SELECT draft_json FROM inpatient_pci_selection_draft
      WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY rowid DESC`).all(context.workspaceId, context.epoch, admissionId))
      .map(row => inpatientPciSelectionDraftSchema.parse(JSON.parse(row.draft_json)))
  }

  prepareDraft(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string, requestId: string) {
    const request = z.object({ planned_procedure_json: z.string(), status: z.string(), ad_hoc_pci_json: z.string().nullable().default(null) }).optional().parse(this.owner.database.driver.prepare(
      'SELECT planned_procedure_json,status,ad_hoc_pci_json FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND admission_id=? AND request_id=?')
      .get(context.workspaceId, context.epoch, admissionId, requestId))
    if (!request) return
    let procedure: { coding: { code: string; display: string } }
    if (['requested', 'ready'].includes(request.status)) {
      procedure = z.object({ coding: z.object({ code: z.string(), display: z.string() }) }).parse(JSON.parse(request.planned_procedure_json))
    } else if (request.status === 'standby-pci' && request.ad_hoc_pci_json !== null) {
      const adHoc = inpatientAdHocPciConversionSchema.parse(JSON.parse(request.ad_hoc_pci_json))
      if (adHoc.status !== 'converted') return
      procedure = adHoc.procedure
    } else {
      return
    }
    if (!pciSelectionProcedureCodes.includes(procedure.coding.code)) return
    const confirmed = this.owner.database.driver.prepare(`SELECT 1 FROM inpatient_pci_selection WHERE workspace_id=? AND epoch=? AND admission_id=?
      AND json_extract(confirmation_json,'$.parameters.requestId')=? LIMIT 1`).get(context.workspaceId, context.epoch, admissionId, requestId)
    if (confirmed || this.drafts(context, admissionId).some(draft => draft.requestId === requestId)) return
    const report = this.owner.angiography.reports(context, admissionId).find(item => (item.status === 'final' || item.status === 'partial')
      && (item.targetSite !== null || item.measurements.length > 0))
    if (!report) return
    const draft = inpatientPciSelectionDraftSchema.parse({ requestId, version: 1, reportId: report.id, reportVersion: report.version,
      edited: false, confirmedSelectionVersion: null, parameters: { requestId, treatmentPlan: procedure.coding.display,
        targetSite: report.targetSite, measurements: report.measurements, approvedMaterialIds: [],
        plannedQuantities: pciSelectionEvidence.map(item => ({ category: item.category, quantity: 1,
          basis: pciPlanQuantityBasis(item.category, report, 1, item.evidence) })) } })
    this.owner.database.driver.prepare('INSERT INTO inpatient_pci_selection_draft VALUES(?,?,?,?,?)')
      .run(context.workspaceId, context.epoch, admissionId, requestId, JSON.stringify(draft))
  }

  preparePending(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, admissionId: string) {
    const requests = z.array(z.object({ request_id: z.string() })).parse(this.owner.database.driver.prepare(
      'SELECT request_id FROM inpatient_surgery_request WHERE workspace_id=? AND epoch=? AND admission_id=?')
      .all(context.workspaceId, context.epoch, admissionId))
    for (const request of requests) this.prepareDraft(context, admissionId, request.request_id)
  }

  save(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPciSelectionSaveInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.pci-selection.save', expectedVersions: {}, dataSchema: inpatientPciSelectionSchema,
      authorize: () => { this.owner.assertRole(context, ['inpatient-doctor']); this.owner.admissionBinding(context, input.admissionId) } }, () => {
      this.owner.assertNotArchived(context, input.admissionId)
      this.owner.orders.assertAdmitted(context, input.admissionId)
      const draft = this.drafts(context, input.admissionId).find(item => item.requestId === input.requestId)
      const surgery = this.owner.surgery.read(context, input.admissionId)
      const request = surgery.requests.find(item => item.id === input.requestId)
      const isAdHocActive = request?.status === 'standby-pci' && request.adHocPci?.status === 'converted'
      const activeStage = isAdHocActive ? 'ad-hoc-pci' : 'primary'
      if (!draft || draft.version !== input.expectedDraftVersion || !request || (!['requested', 'ready'].includes(request.status) && !isAdHocActive)
        || input.parameters.requestId !== undefined && input.parameters.requestId !== input.requestId
        || surgery.inProgress.some(item => item.requestId === input.requestId && (item.executionStage ?? 'primary') === activeStage))
        throw new InpatientError('INPATIENT_PCI_SELECTION_CONFLICT', '选型草稿或关联计划已变化，请刷新后核对')
      const parameters = { ...input.parameters, requestId: input.requestId }
      this.owner.database.driver.prepare('UPDATE inpatient_pci_selection_draft SET draft_json=? WHERE workspace_id=? AND epoch=? AND request_id=?')
        .run(JSON.stringify({ ...draft, version: draft.version + 1, edited: true, confirmedSelectionVersion: null,
          parameters: { ...parameters, measurements: this.measurementSources(context, input.admissionId, parameters,
            { reference: `InpatientPciSelectionDraft/${input.requestId}`, version: String(draft.version + 1) }) } }), context.workspaceId, context.epoch, input.requestId)
      return { data: this.read(context, input.admissionId, input.requestId), effects: [{ kind: 'updated' as const,
        reference: `InpatientPciSelectionDraft/${input.requestId}`, versionId: String(draft.version + 1) }] }
    })
  }

  confirm(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientPciSelectionConfirmInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.pci-selection.confirm',
      expectedVersions: {}, dataSchema: inpatientPciSelectionSchema,
      authorize: () => { this.owner.assertRole(context, ['inpatient-doctor']); this.owner.admissionBinding(context, input.admissionId) },
    }, () => {
      const admission = this.owner.orders.assertAdmitted(context, input.admissionId)
      const effects: CommandEffect[] = []
      const confirmation = this.confirmInTransaction(context, input, effects)
      const quality = this.owner.workflow.clinicalQuality.enforce(context, {
        check: this.owner.workflow.clinicalQuality.inpatientPciPlan(this.owner.cdsInpatientPort, context, admission.id, {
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
        this.owner.database.driver.prepare('UPDATE inpatient_pci_selection_draft SET draft_json=? WHERE workspace_id=? AND epoch=? AND request_id=?')
          .run(JSON.stringify({ ...draft, version: draft.version + 1, edited: true, parameters: confirmation.parameters,
            confirmedSelectionVersion: confirmation.version }), context.workspaceId, context.epoch, draft.requestId)
        effects.push({ kind: 'updated', reference: `InpatientPciSelectionDraft/${draft.requestId}`, versionId: String(draft.version + 1) })
      }
      return {
        data: this.read(context, input.admissionId),
        effects,
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  confirmDraftInTransaction(context: ActorContext, admissionId: string, requestId: string, materialIds: string[], effects: CommandEffect[]) {
    const selected = this.read(context, admissionId, requestId)
    const draft = selected.drafts?.find(item => item.requestId === requestId
      && (selected.confirmation === null || item.confirmedSelectionVersion === selected.confirmation.version || item.edited && item.confirmedSelectionVersion === null))
    if (selected.confirmation === null || draft?.confirmedSelectionVersion === null) {
      const admission = this.owner.admissionBinding(context, admissionId)
      this.owner.workflow.clinicalQuality.enforce(context, {
        check: this.owner.workflow.clinicalQuality.inpatientPciPlan(this.owner.cdsInpatientPort, context, admissionId, {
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
      if (!confirmed || confirmed.parameters.approvedMaterialIds.length === materialIds.length && materialIds.every(id => confirmed.parameters.approvedMaterialIds.includes(id))) return confirmed
      const current = this.read(context, admissionId).history[0]
      return this.confirmInTransaction(context, inpatientPciSelectionConfirmInputSchema.parse({ admissionId,
        expectedVersion: current?.version ?? 0, parameters: { ...confirmed.parameters, approvedMaterialIds: materialIds } }), effects)
    }
    const current = this.read(context, admissionId).history[0]
    const confirmation = this.confirmInTransaction(context, inpatientPciSelectionConfirmInputSchema.parse({ admissionId,
      expectedVersion: current?.version ?? 0, parameters: { ...draft.parameters, approvedMaterialIds: materialIds } }), effects)
    this.owner.database.driver.prepare('UPDATE inpatient_pci_selection_draft SET draft_json=? WHERE workspace_id=? AND epoch=? AND request_id=?')
      .run(JSON.stringify({ ...draft, confirmedSelectionVersion: confirmation.version }), context.workspaceId, context.epoch, requestId)
    return confirmation
  }

  private confirmInTransaction(context: ActorContext, input: z.infer<typeof inpatientPciSelectionConfirmInputSchema>, effects: CommandEffect[]) {
    this.owner.assertNotArchived(context, input.admissionId)
    this.owner.orders.assertAdmitted(context, input.admissionId)
    const current = this.read(context, input.admissionId).history[0] ?? null
    if ((current?.version ?? 0) !== input.expectedVersion) throw new InpatientError('INPATIENT_PCI_SELECTION_CONFLICT', '选型参数版本已变化，请刷新后重新确认')
    if (input.parameters.requestId !== undefined && !this.owner.surgery.read(context, input.admissionId).requests.some(request =>
      request.id === input.parameters.requestId && (
        (['requested', 'ready'].includes(request.status) && pciSelectionProcedureCodes.includes(request.plannedProcedure.coding.code))
        || (request.status === 'standby-pci' && request.adHocPci?.status === 'converted' && pciSelectionProcedureCodes.includes(request.adHocPci.procedure.coding.code))
      )))
      throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '关联手术须为本次住院有效 PCI 计划')
    const id = current?.id ?? uuidv7(), version = input.expectedVersion + 1
    const confirmation = inpatientPciSelectionConfirmationSchema.parse({ id, version,
      parameters: { ...input.parameters, measurements: this.measurementSources(context, input.admissionId, input.parameters,
        { reference: `InpatientPciSelection/${id}`, version: String(version) }) }, confirmedBy: context.actorId, practitionerRoleId: context.practitionerRoleId,
      confirmedAt: this.owner.virtualTime(context) })
    this.owner.database.driver.prepare('INSERT INTO inpatient_pci_selection VALUES(?,?,?,?,?,?)')
      .run(context.workspaceId, context.epoch, input.admissionId, confirmation.id, confirmation.version, JSON.stringify(confirmation))
    effects.push({ kind: current === null ? 'created' : 'updated', reference: `InpatientPciSelection/${confirmation.id}`, versionId: String(confirmation.version) })
    return confirmation
  }

  private measurementSources(context: ActorContext, admissionId: string,
    parameters: Pick<InpatientPciSelectionParameters, 'requestId' | 'measurements'>, manual: { reference: string; version: string }) {
    const binding = this.drafts(context, admissionId).find(item => item.requestId === parameters.requestId)
    const reports = this.owner.angiography.reports(context, admissionId).filter(report => ['final', 'partial'].includes(report.status))
    return parameters.measurements.map(measurement => {
      const report = binding ? reports.find(item => item.id === binding.reportId && item.version === binding.reportVersion)
        : reports.find(item => `DiagnosticReport/${item.id}` === measurement.source.reference)
      if (!binding && !measurement.source.reference.startsWith('DiagnosticReport/')) return measurement
      const original = report?.measurements.find(item => item.kind === measurement.kind)
      if (original && (['object', 'site', 'value', 'unit', 'method'] as const).every(field => measurement[field] === original[field])) return original
      return { ...measurement, source: { ...manual, synthetic: report?.synthetic ?? measurement.source.synthetic,
        note: `医生人工修订；${report ? `原报告 DiagnosticReport/${report.id} v${report.version}` : '原报告来源无法核对'}` } }
    })
  }
}
