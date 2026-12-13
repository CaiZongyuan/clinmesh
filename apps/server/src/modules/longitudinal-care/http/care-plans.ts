import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { carePlanSchema, planListInput, planListOutput, planReadInput, planReadOutput } from '@clinmesh/contracts/care-plan'
import type { ModuleRegistrationContext } from '../../../kernel/index.ts'
import { apiErrorBody, invalidInputResponse } from '../../../http/http-helpers.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT, IdentityError } from '../../identity/ports.ts'
import { PLAN_ACTION_PORT } from '../ports.ts'

export function mountPlanQueries(context: ModuleRegistrationContext) {
  const { database, workspaces, commands } = context.unitOfWork!
  const identity = context.ports.resolve(IDENTITY_PORT)
  const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
  const router = new Hono()
  async function read(request: Context, detail: boolean) {
    request.header('Cache-Control', 'no-store')
    try {
      const actor = await identity.resolveRequestActor(request.req.raw.headers, request.req.raw.method, request.req.path)
      const input = detail ? planReadInput.parse(request.req.param()) : planListInput.parse(request.req.query())
      const operation = detail ? 'longitudinal.care-plan.read' : 'longitudinal.care-plan.list'
      try {
        workspaces.assertCurrent(actor, actor.scenarioRunId)
        if (!['outpatient-doctor', 'followup-nurse'].includes(actor.roleCode)) throw new IdentityError('ROLE_NOT_ALLOWED', '无计划访问权限')
        const rows = database.driver.prepare(`SELECT p.plan_id,p.patient_id,r.snapshot_json FROM care_plan p JOIN care_plan_revision r
          ON p.workspace_id=r.workspace_id AND p.epoch=r.epoch AND p.plan_id=r.plan_id AND p.current_version=r.version
          WHERE p.workspace_id=? AND p.epoch=? AND ${detail ? 'p.plan_id' : 'p.patient_id'}=? ORDER BY p.plan_id`)
          .all(actor.workspaceId, actor.epoch, 'planId' in input ? input.planId : input.patientId)
        const plans = z.array(z.object({ plan_id: z.string(), patient_id: z.string(), snapshot_json: z.string() })).parse(rows)
          .filter(row => access.evaluateSubjectAccess(actor, { subjectKind: 'care-plan', subjectId: row.plan_id, patientId: row.patient_id }).canRead)
          .map(row => {
            const plan = carePlanSchema.parse(JSON.parse(row.snapshot_json))
            if (plan.patientId !== row.patient_id || plan.planId !== row.plan_id) throw new IdentityError('ROLE_NOT_ALLOWED', '计划主体不匹配')
            return plan
          })
        if (detail && !plans.length) throw new IdentityError('ROLE_NOT_ALLOWED', '无计划访问权限')
        const candidates = 'patientId' in input && input.subjectKind && input.subjectId
          ? context.ports.resolve(PLAN_ACTION_PORT).candidates(actor, { subjectKind: input.subjectKind, subjectId: input.subjectId }, input.patientId)
          : undefined
        const output = detail ? planReadOutput.parse({ plan: plans[0] }) : planListOutput.parse({ plans, candidates })
        commands.auditRead(actor, operation, input, 'success')
        return request.json(output)
      } catch (error) {
        commands.auditRead(actor, operation, input, 'failed')
        throw error
      }
    } catch (error) {
      if (error instanceof IdentityError) return request.json(apiErrorBody(request, error.code, error.message), error.status)
      if (error instanceof z.ZodError) return invalidInputResponse(request, '照护计划查询参数无效')
      throw error
    }
  }
  router.get('/api/his/v1/longitudinal/care-plans', request => read(request, false))
  router.get('/api/his/v1/longitudinal/care-plans/:planId', request => read(request, true))
  context.mountRoutes('/', router)
}
