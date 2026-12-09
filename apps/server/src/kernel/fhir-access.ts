import type { CareTeamSubjectKind } from '@clinmesh/contracts/care-team'
import type { ActorContext } from './command-executor.ts'
import { createPortToken, type RepositoryContext } from './unit-of-work.ts'

export interface SqlPredicate {
  readonly sql: string
  readonly params: readonly (string | number)[]
}

export const SQL_TRUE: SqlPredicate = Object.freeze({
  sql: '1 = 1',
  params: Object.freeze([]),
})

export const SQL_FALSE: SqlPredicate = Object.freeze({
  sql: '1 = 0',
  params: Object.freeze([]),
})

export function combineSqlPredicatesOr(predicates: readonly SqlPredicate[]): SqlPredicate {
  const effective: SqlPredicate[] = []
  for (const predicate of predicates) {
    const trimmed = predicate.sql.trim()
    if (trimmed === '1 = 1') return SQL_TRUE
    if (trimmed === '1 = 0' || trimmed.length === 0) continue
    effective.push(predicate)
  }
  if (effective.length === 0) return SQL_FALSE
  if (effective.length === 1) return effective[0]!
  return {
    sql: `(${effective.map(item => `(${item.sql})`).join(' OR ')})`,
    params: effective.flatMap(item => item.params),
  }
}

export function combineSqlPredicatesAnd(predicates: readonly SqlPredicate[]): SqlPredicate {
  const effective: SqlPredicate[] = []
  for (const predicate of predicates) {
    const trimmed = predicate.sql.trim()
    if (trimmed === '1 = 0') return SQL_FALSE
    if (trimmed === '1 = 1' || trimmed.length === 0) continue
    effective.push(predicate)
  }
  if (effective.length === 0) return SQL_TRUE
  if (effective.length === 1) return effective[0]!
  return {
    sql: `(${effective.map(item => `(${item.sql})`).join(' AND ')})`,
    params: effective.flatMap(item => item.params),
  }
}

/**
 * FHIR 读接口非患者资源封闭白名单：仅清单内 6 类资源不受患者／就诊访问范围约束。
 */
export const FHIR_NON_PATIENT_ALLOWLIST: ReadonlySet<string> = new Set([
  'Organization',
  'Location',
  'Practitioner',
  'PractitionerRole',
  'Medication',
  'InventoryItem',
])

export function isFhirNonPatientResourceType(resourceType: string): boolean {
  return FHIR_NON_PATIENT_ALLOWLIST.has(resourceType)
}

export function isActorContext(context: RepositoryContext): context is ActorContext {
  return (
    'actorId' in context
    && typeof (context as { actorId?: unknown }).actorId === 'string'
    && 'roleCode' in context
    && typeof (context as { roleCode?: unknown }).roleCode === 'string'
  )
}

export interface SubjectSqlColumnRefs {
  readonly workspaceIdExpr: string
  readonly epochExpr: string
  readonly subjectKindExpr?: string | undefined
  readonly subjectIdExpr: string
  readonly patientIdExpr?: string | undefined
}

export interface PatientSqlColumnRefs {
  readonly workspaceIdExpr: string
  readonly epochExpr: string
  readonly patientIdExpr: string
}

export type SubjectTaskContextBridge = (
  subjectKind: 'outpatient' | 'inpatient',
  buildSubjectPredicate: (refs: SubjectSqlColumnRefs) => SqlPredicate,
) => SqlPredicate

export interface FhirAccessPredicatePort {
  buildSubjectAccessPredicate(
    actor: ActorContext,
    refs: SubjectSqlColumnRefs,
    options?: {
      readonly subjectKind?: CareTeamSubjectKind | undefined
      readonly mode?: 'read' | 'write' | undefined
    },
  ): SqlPredicate

  buildPatientAccessPredicate(
    actor: ActorContext,
    refs: PatientSqlColumnRefs,
    options?: {
      readonly includeRegistrarHospitalWide?: boolean | undefined
      readonly subjectTaskContextBridge?: SubjectTaskContextBridge | undefined
    },
  ): SqlPredicate

  cursorScopeKey(actor: ActorContext): string
}

export const FHIR_ACCESS_PREDICATE_PORT = createPortToken<FhirAccessPredicatePort>(
  'kernel.fhir-access-predicate',
  {
    owner: 'kernel',
    description: 'Kernel-defined FHIR SQL access predicate port populated by identity during link() for fhir-interop and patient search pushdown',
  },
)
