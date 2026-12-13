import { z } from 'zod'
import { packBindingPlanSnapshotSchema } from '@clinmesh/contracts/patient-pack-binding'
import type { ClinMeshDatabase, ModuleDefinition } from '../../../kernel/index.ts'
import { LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT, PACK_BINDING_PLAN_IMPACT_PORT } from '../../clinical-evidence/ports.ts'
import type { AccessJudgmentPort } from '../../identity/ports.ts'

export function registerPlanInventory(context: Parameters<ModuleDefinition['register']>[0], database: ClinMeshDatabase, access: AccessJudgmentPort) {
  const db = database.driver
  context.ports.register(LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT, {
    resolveSubject(scope, kind, id) {
      const query = kind === 'care-plan'
        ? 'SELECT patient_id AS patientId FROM care_plan WHERE workspace_id=? AND epoch=? AND plan_id=?'
        : 'SELECT patient_id AS patientId FROM diagnostic_closure WHERE workspace_id=? AND epoch=? AND closure_id=?'
      return z.object({ patientId: z.string() }).optional().parse(db.prepare(query).get(scope.workspaceId, scope.epoch, id))
    },
  }, { providerModuleId: 'longitudinal-care' })
  if (context.ports.tryResolve(PACK_BINDING_PLAN_IMPACT_PORT)) return
  context.ports.register(PACK_BINDING_PLAN_IMPACT_PORT, {
    listCompletePlans(scope, query) {
      const rows = db.prepare(`SELECT plan_id AS planId,cast(current_version AS TEXT) AS version,pack_version AS packVersion,
        status,organization_id AS organizationId FROM care_plan WHERE workspace_id=? AND epoch=? AND patient_id=? AND pack_id=? ORDER BY plan_id`)
        .all(scope.workspaceId, scope.epoch, query.patientId, query.packId)
      const plans = z.array(packBindingPlanSnapshotSchema.omit({ responsibility: true }).extend({ organizationId: z.string() }))
        .parse(rows).map(({ organizationId, ...plan }) => ({ ...plan, responsibility: { subjectKind: 'care-plan' as const, subjectId: plan.planId, organizationId } }))
      return { status: 'complete', plans }
    },
    assertPlanWrite(actor, plan) {
      const subject = context.ports.resolve(LONGITUDINAL_EVIDENCE_SUBJECT_RESOLVER_PORT).resolveSubject(actor, 'care-plan', plan.planId)
      if (!subject) throw new Error('未知计划')
      access.assertSubjectWrite(actor, { ...subject, subjectKind: 'care-plan', subjectId: plan.planId })
    },
  }, { providerModuleId: 'longitudinal-care' })
}
