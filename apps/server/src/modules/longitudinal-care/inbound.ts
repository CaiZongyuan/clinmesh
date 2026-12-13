import { createHash } from 'node:crypto'
import { z } from 'zod'
import { patientEncounterFeedPayloadSchema, serviceRequestFeedPayloadSchema, staffIdentityQueryResultSchema, type StaffIdentityPort } from '@clinmesh/contracts/narrow-ports'
import { InboundMessageProcessingError, type ActorContext, type FhirRepository, type InboundReliabilityPort } from '../../kernel/index.ts'
import type { ClinicalEvidencePort, PackSelectionPort } from '../clinical-evidence/ports.ts'
import type { IdentityPort } from '../identity/ports.ts'

type Open = (actor: ActorContext, patientId: string, encounterId: null, organizationId: string,
  owner: string, completedAt: string, ids: string[]) => { kind: 'created'; reference: string; versionId: string }[]

export function registerPatientFeed(inbound: InboundReliabilityPort, evidence: ClinicalEvidencePort, selection?: PackSelectionPort) {
  // 每个端口只保留一个处理器，医院入组消息须先由选包服务校验。
  const matchPatient: import('../../kernel/index.ts').InboundMessageHandler = ctx => {
    const { sourceSystem, externalPatientId, patientIdentifierSystem } = patientEncounterFeedPayloadSchema.parse(ctx.payload)
    if (sourceSystem !== ctx.sourceSystem) throw new InboundMessageProcessingError('handler-error', '患者就诊来源不符')
    const token = patientIdentifierSystem ? patientIdentifierSystem + '|' + externalPatientId : externalPatientId
    if (!evidence.matchFeedPatient(ctx.systemActor, sourceSystem, token)) {
      throw new InboundMessageProcessingError('patient-unmatched', '患者就诊未匹配到唯一患者')
    }
    return { outcome: 'accepted' }
  }
  return selection?.registerOrdinaryPatientFeed(matchPatient)
    ?? inbound.registerMessageHandler('patient-encounter-feed', matchPatient)
}

export function registerOrders(inbound: InboundReliabilityPort, evidence: ClinicalEvidencePort, identity: IdentityPort,
  staff: StaffIdentityPort, fhir: FhirRepository, open: Open, cancel: (actor: ActorContext, request: string) => void) {
  return inbound.registerMessageHandler('service-request-feed', async ctx => {
    const payload = serviceRequestFeedPayloadSchema.parse(ctx.payload)
    const { workspaceId, epoch, sourceSystem, systemActor: actor } = ctx
    const { responsibleStaffId, placerOrderNo, externalPatientId } = payload
    if (payload.sourceSystem !== sourceSystem) throw new InboundMessageProcessingError('handler-error', '申请来源不符')
    if (!responsibleStaffId) throw new InboundMessageProcessingError('handler-error', '申请缺少责任职工')
    const result = staffIdentityQueryResultSchema.parse(await staff.resolveStaffIdentity({
      workspaceId, epoch, sourceSystem, externalStaffId: responsibleStaffId,
    }))
    const person = result.status === 'ready' ? result.data.staff : null
    const roles = person?.roles.filter(r => r.active)
    if (!person?.active || roles?.length !== 1 || person.externalStaffId !== responsibleStaffId) {
      throw new InboundMessageProcessingError('handler-error', '申请责任职工或有效岗位缺失或不唯一')
    }
    const role = roles[0]!
    const response = ctx.executeAsSystem({ dataSchema: z.string() }, () => {
      const patient = evidence.matchFeedPatient(actor, sourceSystem, externalPatientId)
      if (!patient) throw new InboundMessageProcessingError('patient-unmatched', '医院申请未匹配到唯一患者')
      const owner = identity.activeStaffRoles(workspaceId, person.actorId).find(r =>
        r.practitionerId === person.practitionerId && r.practitionerRoleId === role.practitionerRoleId
        && r.roleCode === role.roleCode && (!role.departmentId || role.departmentId === r.organizationId))
      if (!owner) throw new InboundMessageProcessingError('handler-error', '责任岗位与本院授权不匹配')
      if (owner.roleCode !== 'outpatient-doctor') {
        throw new InboundMessageProcessingError('handler-error', '责任岗位不能担任检查结果闭环主诊')
      }
      const id = createHash('sha256').update(JSON.stringify([workspaceId, epoch, patient, sourceSystem, placerOrderNo])).digest('hex')
      const cancelled = payload.status === 'revoked' || payload.status === 'entered-in-error'
      if (fhir.exists(actor, 'ServiceRequest', id)) {
        const current = fhir.read(actor, 'ServiceRequest', id)
        if (current.status === payload.status || current.status === 'revoked' || current.status === 'entered-in-error'
          || (current.status === 'completed' && !cancelled)) return { data: id, effects: [] }
        const updated = fhir.update(actor, { ...current, status: payload.status }, current.meta!.versionId!)
        if (cancelled) cancel(actor, id)
        return { data: id, effects: [{ kind: 'updated', reference: 'ServiceRequest/' + id, versionId: updated.meta!.versionId! }] }
      }
      const request = fhir.create(actor, {
        resourceType: 'ServiceRequest', id, intent: 'order', status: payload.status, authoredOn: payload.authoredOn,
        identifier: [{ system: 'urn:clinmesh:placer-order', value: placerOrderNo }],
        subject: { reference: 'Patient/' + patient },
        code: { concept: { coding: [{ code: payload.serviceCode, display: payload.serviceDisplay }] } },
      })
      const created = open(actor, patient, null, owner.organizationId, owner.practitionerRoleId, payload.authoredOn, [id])
      evidence.reconcileOrder(actor, patient, placerOrderNo)
      if (cancelled) cancel(actor, id)
      return { data: id, effects: [
        { kind: 'created', reference: 'ServiceRequest/' + id, versionId: request.meta!.versionId! },
        ...created,
      ] }
    })
    return { outcome: 'accepted', effects: response.effects }
  })
}
