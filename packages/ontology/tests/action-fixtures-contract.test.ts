import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getHisOperation, hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { projectClinMeshOntology } from '../src/index.ts'
import {
  loadClinMeshOntologyPackage,
  validateClinMeshOntology,
} from '../src/node.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const OUTPATIENT_DIR = resolve(REPO_ROOT, 'docs', 'ontology', 'outpatient')

describe('ActionPlayground synthetic fixtures contract regression', () => {
  it('validates every fixture input against real hisOperationCatalog Zod schemas and covers the 4 core scenarios', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    expect(loaded.actionFixtures).toBeDefined()
    const fixtures = loaded.actionFixtures?.fixtures ?? []

    // 1. Every fixture must pass real hisOperationCatalog input schema validation
    for (const fixture of fixtures) {
      const op = getHisOperation(fixture.operationId)
      const result = op.input.safeParse(fixture.request.input)
      expect(result.success, `Fixture ${fixture.id} failed input schema for ${op.id}`).toBe(true)
    }

    // 2. Scenario coverage assertions:
    // ① registration.synthetic-case.start happy-path + concurrency conflict
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'registration.synthetic-case.start' && f.scenarioKind === 'happy-path',
      ),
    ).toBe(true)
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'registration.synthetic-case.start' &&
          f.scenarioKind === 'concurrency-conflict' &&
          f.expectedOutcome.errorCode === 'WORKFLOW_CONFLICT',
      ),
    ).toBe(true)

    // ② prescription / lab issue blocked by CLINICAL_DOCUMENT_UNSIGNED
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'encounter.prescription.issue' &&
          f.scenarioKind === 'gate-rejection' &&
          f.expectedOutcome.errorCode === 'CLINICAL_DOCUMENT_UNSIGNED',
      ),
    ).toBe(true)
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'encounter.laboratory-request.issue' &&
          f.scenarioKind === 'gate-rejection' &&
          f.expectedOutcome.errorCode === 'CLINICAL_DOCUMENT_UNSIGNED',
      ),
    ).toBe(true)

    // ③ unauthorized role & non-responsible doctor rejection
    expect(
      fixtures.some(
        (f) =>
          f.scenarioKind === 'authorization-rejection' &&
          f.expectedOutcome.httpStatus === 403 &&
          f.actorContext.roleCode === 'triage-nurse',
      ),
    ).toBe(true)
    expect(
      fixtures.some(
        (f) =>
          f.scenarioKind === 'authorization-rejection' &&
          f.expectedOutcome.httpStatus === 403 &&
          f.expectedOutcome.errorCode === 'ROLE_NOT_ALLOWED' &&
          f.actorContext.responsibilityMatch === false,
      ),
    ).toBe(true)
    expect(
      fixtures.some(
        (f) =>
          f.id === 'FIX-CASE-DETAIL-AWAITING-DOCTOR-READ' &&
          f.operationId === 'doctor.case.get' &&
          f.scenarioKind === 'happy-path' &&
          f.expectedOutcome.httpStatus === 200 &&
          f.actorContext.roleCode === 'outpatient-doctor' &&
          f.relatedRuleIds.includes('RULE-DOCTOR-RESPONSIBILITY-BINDING'),
      ),
    ).toBe(true)

    // ④ payment.confirm ambiguous outcome + payment.recover receipt recovery without re-collecting
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'payment.confirm' &&
          f.scenarioKind === 'ambiguous-recovery' &&
          f.expectedOutcome.outcome === 'ambiguous',
      ),
    ).toBe(true)
    expect(
      fixtures.some(
        (f) =>
          f.operationId === 'payment.recover' &&
          f.scenarioKind === 'ambiguous-recovery' &&
          f.expectedOutcome.outcome === 'recovered_from_receipt',
      ),
    ).toBe(true)

    // 3. Projection enriches every fixture with real operation metadata
    const projection = projectClinMeshOntology(
      loaded.suite,
      loaded.bindings,
      hisOperationCatalog,
      loaded.actionFixtures,
    )
    expect(projection.actionPlayground.fixtures).toHaveLength(fixtures.length)
    for (const projected of projection.actionPlayground.fixtures) {
      expect(projected.operation).toBeDefined()
      expect(projected.operation?.id).toBe(projected.operationId)
      expect(projected.operation?.cliPath.length).toBeGreaterThan(0)
    }

    // 4. Full ontology + fixture validation reports 0 hard errors
    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings: loaded.bindings,
      actionFixtures: loaded.actionFixtures,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })
    expect(report.valid).toBe(true)
    expect(report.errorCount).toBe(0)
  })
})
