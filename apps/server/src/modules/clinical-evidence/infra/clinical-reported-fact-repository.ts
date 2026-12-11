import { z } from 'zod'
import { clinicalReportedFactSchema, type ClinicalReportedFact, type ClinicalReportedFactInput } from '@clinmesh/contracts/clinical-reported-fact'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'

const rowSchema = z.object({
  reported_fact_id: z.string(), patient_id: z.string(), subject_kind: z.string(), subject_id: z.string(),
  source_system_id: z.string(), category: z.string(), item_code: z.string(), item_system: z.string(), item_display: z.string(),
  presence: z.string(), value_json: z.string(), institution_scope: z.string(), source_reference: z.string(),
  source_version: z.string(), source_item_key: z.string(), supersedes_reported_fact_id: z.string().nullable(),
  effective_at: z.string(), registered_by_actor_id: z.string(), registered_at: z.string(),
}).strict()

export function parseClinicalReportedFactRow(input: unknown): ClinicalReportedFact {
  const row = rowSchema.parse(input)
  return clinicalReportedFactSchema.parse({
    reportedFactId: row.reported_fact_id, patientId: row.patient_id, subjectKind: row.subject_kind,
    subjectId: row.subject_id, sourceSystemId: row.source_system_id, category: row.category,
    itemCode: { code: row.item_code, system: row.item_system, display: row.item_display },
    presence: row.presence, value: JSON.parse(row.value_json) as unknown, institutionScope: row.institution_scope,
    sourceReference: row.source_reference, sourceVersion: row.source_version, sourceItemKey: row.source_item_key,
    supersedesReportedFactId: row.supersedes_reported_fact_id, effectiveAt: row.effective_at,
    registeredByActorId: row.registered_by_actor_id, registeredAt: row.registered_at,
  })
}

type Scope = Pick<RepositoryContext, 'workspaceId' | 'epoch'>

export class ClinicalReportedFactRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  list(scope: Scope, patientId: string): ClinicalReportedFact[] {
    return this.#read(scope, 'patient_id = ?', [patientId])
  }

  findBySource(scope: Scope, source: Pick<ClinicalReportedFactInput, 'sourceSystemId' | 'sourceReference' | 'sourceVersion' | 'sourceItemKey'>): ClinicalReportedFact | undefined {
    return this.#read(scope, 'source_system_id = ? AND source_reference = ? AND source_version = ? AND source_item_key = ?',
      [source.sourceSystemId, source.sourceReference, source.sourceVersion, source.sourceItemKey])[0]
  }

  findById(scope: Scope, factId: string): ClinicalReportedFact | undefined {
    return this.#read(scope, 'reported_fact_id = ?', [factId])[0]
  }

  hasSuccessor(scope: Scope, factId: string): boolean {
    return this.#read(scope, 'supersedes_reported_fact_id = ?', [factId]).length > 0
  }

  #read(scope: Scope, predicate: string, parameters: readonly string[]): ClinicalReportedFact[] {
    const rows = this.database.driver.prepare(`
      SELECT reported_fact_id, patient_id, subject_kind, subject_id, source_system_id, category,
        item_code, item_system, item_display, presence, value_json, institution_scope,
        source_reference, source_version, source_item_key, supersedes_reported_fact_id,
        effective_at, registered_by_actor_id, registered_at
      FROM clinical_reported_fact WHERE workspace_id = ? AND epoch = ? AND ${predicate}
      ORDER BY registered_at, reported_fact_id
    `).all(scope.workspaceId, scope.epoch, ...parameters)
    return rows.map(parseClinicalReportedFactRow)
  }

  insert(scope: Scope, fact: ClinicalReportedFact): void {
    this.database.driver.prepare(`
      INSERT INTO clinical_reported_fact (
        workspace_id, epoch, reported_fact_id, patient_id, subject_kind, subject_id, source_system_id,
        category, item_code, item_system, item_display, presence, value_json, institution_scope,
        source_reference, source_version, source_item_key, supersedes_reported_fact_id,
        effective_at, registered_by_actor_id, registered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(scope.workspaceId, scope.epoch, fact.reportedFactId, fact.patientId, fact.subjectKind, fact.subjectId,
      fact.sourceSystemId, fact.category, fact.itemCode.code, fact.itemCode.system, fact.itemCode.display,
      fact.presence, JSON.stringify(fact.value), fact.institutionScope, fact.sourceReference,
      fact.sourceVersion, fact.sourceItemKey, fact.supersedesReportedFactId, fact.effectiveAt,
      fact.registeredByActorId, fact.registeredAt)
  }
}
