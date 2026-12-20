import { type Context, Hono } from 'hono'
import { z } from 'zod'
import {
  apiErrorBody,
  deploymentPolicyErrorResponse,
  invalidInputResponse,
} from '../../../http/http-helpers.ts'
import {
  DeploymentPolicyError,
  resolveActorKind,
  type BusinessClock,
  type CommandExecutor,
  type DeploymentPolicyGuard,
  type FhirRepository,
} from '../../../kernel/index.ts'
import { IdentityError, type AccessJudgmentPort, type IdentityPort } from '../../identity/ports.ts'
import {
  LakehouseModuleError,
  formatResearchCohortCsv,
  lakehouseFhirToGoldenCaseRequestSchema,
  lakehouseQueryBodySchema,
  lakehouseQueryParamsSchema,
  lakehouseResearchCsvExportRequestSchema,
  lakehouseTableNameParamSchema,
  type LakehouseResearchCohortRow,
} from '../domain/schemas.ts'
import type { LakehousePort } from '../ports.ts'

const RESEARCH_COHORT_EXPORT_ROLES = new Set([
  'administrator',
  'registrar',
  'triage-nurse',
  'outpatient-doctor',
  'cashier',
  'pharmacist',
])

function calculateCohortAge(birthDate: string | undefined, referenceIso: string): number | null {
  if (birthDate === undefined || birthDate.length === 0) return null
  const birthMs = Date.parse(birthDate)
  const refMs = Date.parse(referenceIso)
  if (!Number.isFinite(birthMs) || !Number.isFinite(refMs)) return null
  const years = Math.floor((refMs - birthMs) / (365.25 * 24 * 60 * 60 * 1000))
  return years >= 0 && years < 130 ? years : null
}

function extractFhirPatientDisplayName(resource: Record<string, unknown>): string {
  if (!Array.isArray(resource.name)) return ''
  const first = resource.name[0] as { text?: unknown; family?: unknown; given?: unknown } | undefined
  if (typeof first?.text === 'string' && first.text.trim().length > 0) {
    return first.text.trim().replace(/^合成/, '').replace(/^Synthetic\s+/i, '')
  }
  const family = typeof first?.family === 'string' ? first.family.trim() : ''
  const given = Array.isArray(first?.given)
    ? first.given.filter((part): part is string => typeof part === 'string').join('')
    : ''
  return `${family}${given}`.replace(/^合成/, '').replace(/^Synthetic\s+/i, '')
}

function extractFhirPatientIdentifier(resource: Record<string, unknown>, fallbackId: string): string {
  if (!Array.isArray(resource.identifier)) return fallbackId
  for (const item of resource.identifier) {
    if (typeof item === 'object' && item !== null && 'value' in item && typeof item.value === 'string' && item.value.trim().length > 0) {
      return item.value.trim()
    }
  }
  return fallbackId
}

async function requireAdministrator(identity: IdentityPort, context: Context) {
  const actor = await identity.resolveRequestActor(
    context.req.raw.headers,
    context.req.raw.method,
    context.req.path,
  )
  if (actor.roleCode !== 'administrator') {
    throw new LakehouseModuleError(
      'ROLE_NOT_ALLOWED',
      'Only an administrator can access analytical lakehouse endpoints',
      403,
    )
  }
  return actor
}

function lakehouseErrorResponse(
  context: Context,
  error: unknown,
  invalidInputMessage?: string,
) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof DeploymentPolicyError) {
    return deploymentPolicyErrorResponse(context, error)
  }
  if (error instanceof LakehouseModuleError) {
    const base = apiErrorBody(context, error.code, error.message)
    return context.json(
      error.details === undefined
        ? base
        : {
            ...base,
            error: {
              ...base.error,
              details: error.details,
            },
          },
      error.status,
    )
  }
  throw error
}

export interface LakehouseRouterDeps {
  readonly identity: IdentityPort
  readonly lakehouse: LakehousePort
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly commands?: CommandExecutor | undefined
  readonly fhir?: FhirRepository | undefined
  readonly businessClock?: BusinessClock | undefined
  readonly getAccessJudgment?: (() => AccessJudgmentPort | undefined) | undefined
}

export function createLakehouseRouter(deps: LakehouseRouterDeps): Hono {
  const router = new Hono()
  const { identity, lakehouse, deploymentPolicy, commands, fhir, businessClock, getAccessJudgment } = deps

  router.get('/api/data/v1/lakehouse/status', async (context) => {
    try {
      await requireAdministrator(identity, context)
      return context.json(await lakehouse.getStatus())
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const items = lakehouse.listTables()
      return context.json({ items, total: items.length })
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables/:tableName/snapshots', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const items = lakehouse.listSnapshots(tableName)
      return context.json({ tableName, items, total: items.length })
    } catch (error) {
      return lakehouseErrorResponse(context, error)
    }
  })

  router.get('/api/data/v1/lakehouse/tables/:tableName/query', async (context) => {
    try {
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const params = lakehouseQueryParamsSchema.parse(context.req.query())
      return context.json(await lakehouse.queryTable(tableName, params))
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The lakehouse table query parameters are invalid')
    }
  })

  router.post('/api/data/v1/lakehouse/tables/:tableName/query', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const tableName = lakehouseTableNameParamSchema.parse(context.req.param('tableName'))
      const body = lakehouseQueryBodySchema.parse(await context.req.json())
      return context.json(await lakehouse.queryTable(tableName, body))
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The lakehouse table query payload is invalid')
    }
  })

  router.post('/api/data/v1/lakehouse/pipelines/fhir-to-golden-case', async (context) => {
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      await requireAdministrator(identity, context)
      const body = lakehouseFhirToGoldenCaseRequestSchema.parse(await context.req.json())
      return context.json(await lakehouse.runFhirToGoldenCasePipeline(body), 201)
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The FHIR-to-Golden-Case pipeline payload is invalid')
    }
  })

  router.post('/api/data/v1/lakehouse/research/export.csv', async (context) => {
    context.header('Cache-Control', 'no-store')
    try {
      identity.assertTrustedMutation(context.req.raw.headers)
      const actor = await identity.resolveRequestActor(
        context.req.raw.headers,
        context.req.raw.method,
        context.req.path,
      )
      if (resolveActorKind(actor) !== 'human') {
        throw new LakehouseModuleError(
          'OPERATION_IDENTITY_NOT_ALLOWED',
          'Clinical research CSV export is restricted to human staff sessions',
          403,
        )
      }
      if (!RESEARCH_COHORT_EXPORT_ROLES.has(actor.roleCode)) {
        throw new LakehouseModuleError(
          'ROLE_NOT_ALLOWED',
          'Current role is not permitted to export clinical research cohorts',
          403,
        )
      }

      const body = lakehouseResearchCsvExportRequestSchema.parse(await context.req.json())

      // 每次导出均按当前服务端实时部署策略执行 local-file-export 鉴权，防止已打开页签沿用被撤销的缓存能力。
      try {
        if (deploymentPolicy === undefined) {
          throw new DeploymentPolicyError({
            policyKey: 'local-file-export',
            worldMode: 'live',
            message: '导出到本机文件已被部署策略关闭（临床科研 CSV 导出）。',
          })
        }
        deploymentPolicy.assertAllowed('local-file-export', {
          roleCode: actor.roleCode,
          detail: 'lakehouse:clinical-research-csv-export',
        })
      } catch (error) {
        if (error instanceof DeploymentPolicyError) {
          commands?.recordAuditEvent(
            actor,
            'lakehouse.research.export.csv',
            {
              outcome: 'blocked-by-policy',
              policyKey: error.policyKey,
              roleCode: actor.roleCode,
            },
            'failed',
            {
              action: 'R',
              entityReference: `Workspace/${actor.workspaceId}`,
              entityRole: 'clinical-research-csv-export',
              details: [
                { type: 'policyKey', value: error.policyKey },
                { type: 'roleCode', value: actor.roleCode },
              ],
            },
          )
        }
        throw error
      }

      let exportRows: LakehouseResearchCohortRow[]
      if (body.rows !== undefined) {
        exportRows = [...body.rows]
      } else if (fhir !== undefined) {
        const accessJudgment = getAccessJudgment?.()
        if (accessJudgment === undefined) {
          throw new IdentityError('ROLE_NOT_ALLOWED', '访问裁决未就绪，拒绝导出患者科研队列')
        }
        const scope = { workspaceId: actor.workspaceId, epoch: actor.epoch }
        const referenceNowIso = businessClock?.now(scope) ?? new Date().toISOString()
        const selectedIdSet = body.selectedIds === undefined ? undefined : new Set(body.selectedIds)
        const normalizedQuery = body.query?.trim().toLowerCase()
        const patients = fhir
          .searchAll(scope, 'Patient', new URLSearchParams())
          .filter(patient => accessJudgment.evaluatePatientAccess(actor, patient.id).canRead)
        exportRows = patients
          .map((patient): LakehouseResearchCohortRow => {
            const raw = patient as Record<string, unknown>
            const birthDate = typeof raw.birthDate === 'string' ? raw.birthDate : ''
            const gender = typeof raw.gender === 'string' && raw.gender.length > 0 ? raw.gender : 'unknown'
            return {
              id: patient.id,
              identifier: extractFhirPatientIdentifier(raw, patient.id),
              name: extractFhirPatientDisplayName(raw),
              gender,
              birthDate,
              age: calculateCohortAge(birthDate || undefined, referenceNowIso),
            }
          })
          .filter(row => selectedIdSet === undefined || selectedIdSet.has(row.id))
          .filter(row => body.gender === undefined || body.gender === 'all' || row.gender === body.gender)
          .filter(row => (
            normalizedQuery === undefined
            || normalizedQuery.length === 0
            || row.name.toLowerCase().includes(normalizedQuery)
            || row.identifier.toLowerCase().includes(normalizedQuery)
            || row.id.toLowerCase().includes(normalizedQuery)
          ))
      } else {
        exportRows = []
      }

      const csvText = formatResearchCohortCsv(exportRows)
      commands?.recordAuditEvent(
        actor,
        'lakehouse.research.export.csv',
        {
          outcome: 'exported',
          rowCount: exportRows.length,
          roleCode: actor.roleCode,
        },
        'success',
        {
          action: 'R',
          entityReference: `Workspace/${actor.workspaceId}`,
          entityRole: 'clinical-research-csv-export',
          details: [
            { type: 'rowCount', value: String(exportRows.length) },
            { type: 'roleCode', value: actor.roleCode },
          ],
        },
      )

      return new Response(csvText, {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'content-disposition': `attachment; filename="clinmesh-synthetic-cohort-${exportRows.length}.csv"`,
          'content-type': 'text/csv; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch (error) {
      return lakehouseErrorResponse(context, error, 'The clinical research CSV export payload is invalid')
    }
  })

  return router
}
