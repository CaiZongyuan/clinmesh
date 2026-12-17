import { originalMaterialSchema } from '@clinmesh/contracts/external-documents'
import { matchesOriginal } from '../application/doctor-documents.ts'
import type { PatientDocumentStore } from '../infra/patient-document-store.ts'
import { Hono } from 'hono'
import { z } from 'zod'
import { visitFactWriteSchema } from '@clinmesh/contracts/visit-facts'
import { apiErrorBody, requestIdempotencyKey } from '../../../http/http-helpers.ts'
import { CommandConflictError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import { InvalidVisitFactSource } from '../infra/visit-facts.ts'
import type { OutpatientSubjectResolverPort, VisitFactsPort } from '../ports.ts'

const readQuery = z.strictObject({
  version: z.string().refine(value => String(Number(value)) === value)
    .transform(Number).pipe(z.int().nonnegative()).optional(),
})

export function visitFactRoutes(unit: UnitOfWork, identity: IdentityPort, port: VisitFactsPort, store: PatientDocumentStore,
  resolve: (actor: ActorContext, caseId: string) => OutpatientSubjectResolverPort | undefined) {
  const router = new Hono()
  router.onError((error, context) => {
    if (error instanceof IdentityError) return context.json(apiErrorBody(context, error.code, error.message), error.status)
    if (error instanceof InvalidVisitFactSource) return context.json(apiErrorBody(context, 'INVALID_SOURCE', '就诊事实出处不符'), 400)
    if (error instanceof CommandConflictError) return context.json(apiErrorBody(context, 'CONFLICT', '请刷新就诊事实'), 409)
    if (error instanceof SyntaxError || error instanceof z.ZodError) return context.json(apiErrorBody(context, 'INVALID_INPUT', '就诊事实参数无效'), 400)
    throw error
  })
  function binding(actor: ActorContext, caseId: string) {
    const resolver = actor.roleCode === 'outpatient-doctor' && resolve(actor, caseId)
    const visit = resolver && resolver.resolveOutpatientSubject(actor, caseId)
    if (!resolver || !visit || !visit.writable || !visit.registrationId) throw new IdentityError('ROLE_NOT_ALLOWED', '无当前接诊责任')
    return { scope: { patientId: visit.patientId, visitId: visit.registrationId }, resolver, visit }
  }
  const path = '/api/clinical-evidence/cases/:caseId/visit-facts'
  router.get(path, async context => {
    context.header('Cache-Control', 'no-store')
    const { actor } = await identity.resolveSessionContext(context.req.raw.headers)
    const caseId = context.req.param('caseId')
    const { scope } = binding(actor, caseId)
    const { version } = readQuery.parse(context.req.query())
    const facts = port.read(actor, scope, version)
    unit.commands.auditRead(actor, 'evidence.visit-facts.read', { caseId, version }, facts ? 'success' : 'failed')
    if (!facts) return context.json(apiErrorBody(context, 'VERSION_NOT_FOUND', '就诊事实版本不存在'), 404)
    return context.json(facts)
  })
  router.post(path, async context => {
    identity.assertTrustedMutation(context.req.raw.headers)
    const { actor } = await identity.resolveSessionContext(context.req.raw.headers, { requirePractitionerRoleHeader: true })
    const caseId = context.req.param('caseId')
    const { input } = z.strictObject({ input: visitFactWriteSchema }).parse(await context.req.json())
    return context.json(unit.commands.execute({
      context: actor, operation: 'evidence.visit-facts.write', input: { caseId, ...input },
      idempotencyKey: requestIdempotencyKey(context), expectedVersions: {},
      dataSchema: z.strictObject({ version: z.int().positive() }),
    }, () => {
      const { scope, resolver, visit } = binding(actor, caseId)
      const { version } = port.writeInCurrentTransaction(actor, scope, input, source => {
        if (source.kind === 'patient') return resolver.readPatientTurn?.(actor, visit, source.sessionId, source.turn)
        if (source.kind === 'hospital') {
          if (source.recordType !== 'triage' || source.recordId !== visit.encounterId || visit.triage?.version !== source.version) return
          return visit.triage.chiefComplaint
        }
        const row = store.list({ ...actor, patientId: scope.patientId }, scope.visitId)
          .find(item => item.document_id === source.documentId && item.media_type === 'application/json')
        if (!row) return
        const resource = unit.fhir.forModule('clinical-evidence').tryRead(actor, 'DocumentReference', source.documentId)
        if (!matchesOriginal(row, resource, scope.patientId, source.version)) return
        const bytes = store.original(row)
        if (!bytes) return
        const original = originalMaterialSchema.parse(JSON.parse(bytes.toString('utf8')))
        return original.patientId === scope.patientId ? original.finding ?? undefined : undefined
      })
      return { data: { version }, effects: [] }
    }))
  })
  return router
}
