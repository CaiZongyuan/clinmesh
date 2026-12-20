import { clinicalFactLedgerSchema, type ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import type { QueryClient } from '@tanstack/react-query'
import { apiGet, newIdempotencyKey, verifyClinicalFact, type DiseasePackTarget } from '../../shell/api-client.ts'
import { invalidateDiseasePackQueries } from './disease-pack-queries.ts'

export function clinicalFactLedgerQueryOptions(scope: unknown, target: DiseasePackTarget) {
  const id = target.kind === 'outpatient' ? target.caseId : target.admissionId
  return {
    queryKey: target.kind === 'inpatient' && Array.isArray(scope)
      ? [...scope, id, 'clinical-fact-ledger']
      : ['clinical-fact-ledger', scope, target.kind, id],
    queryFn: ({ signal }: { signal: AbortSignal }) => apiGet(target.kind === 'outpatient'
      ? `/api/his/v1/outpatient/cases/${encodeURIComponent(id)}/clinical-fact-ledger`
      : `/api/his/v1/inpatient/admissions/${encodeURIComponent(id)}/clinical-fact-ledger`, clinicalFactLedgerSchema, signal),
  }
}

export function verifyLedgerFact(fact: ClinicalFact, patientId: string, target: DiseasePackTarget) {
  const subject = fact.provenance.reportedFact
  const body = { factId: fact.factId, expectedSourceVersion: fact.provenance.recordVersion }
  const key = newIdempotencyKey()
  if (subject === undefined) return verifyClinicalFact(target, body, key)
  if (subject.subjectKind === 'outpatient') return verifyClinicalFact({ kind: 'outpatient', caseId: subject.subjectId }, body, key)
  if (subject.subjectKind === 'inpatient') return verifyClinicalFact({ kind: 'inpatient', admissionId: subject.subjectId }, body, key)
  return verifyClinicalFact({ kind: subject.subjectKind, subjectId: subject.subjectId, patientId }, body, key)
}

export function invalidateReportedFactQueries(client: QueryClient, scope: unknown, target: DiseasePackTarget) {
  return Promise.all([
    client.invalidateQueries({ queryKey: clinicalFactLedgerQueryOptions(scope, target).queryKey }),
    invalidateDiseasePackQueries(client, scope, target),
  ])
}
