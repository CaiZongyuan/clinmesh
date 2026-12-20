import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import {
  MODEL_CODES,
  parseManifestJson,
  parseModelYaml,
  serializeModelYaml,
  type OntologySuite,
} from '../src/schema.ts'
import type {
  ActionFixturesDocument,
  ClinMeshBindings,
} from '../src/bindings.ts'
import {
  loadClinMeshOntologyPackage,
  validateClinMeshOntology,
} from '../src/node.ts'
import { validateClinMeshOntology as validateClinMeshOntologyPure } from '../src/validator.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const OUTPATIENT_DIR = resolve(REPO_ROOT, 'docs', 'ontology', 'outpatient')

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe('ClinMesh ontology validation', () => {
  it('外院资料按补件关系关联原件，责任医生可列出、逐项核验和忽略归档', () => {
    const { suite, bindings } = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const document = suite.M1?.aggregates.find(item => item.id === 'AGG-EXTERNAL-DOCUMENT')
    expect(document?.attributes).toContainEqual(expect.objectContaining({ name: 'supplements', targetAggregate: document?.id }))
    expect(bindings?.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ ontologyId: 'BEH-QRY-EXTERNAL-DOCUMENTS', operationId: 'evidence.document.list' }),
      expect.objectContaining({ ontologyId: 'BEH-REVIEW-EXTERNAL-DOCUMENT', operationId: 'evidence.document.review' }),
      expect.objectContaining({ ontologyId: 'BEH-ARCHIVE-EXTERNAL-DOCUMENT', operationId: 'evidence.document.archive' }),
    ]))
  })

  it('validates the outpatient vertical slice with 0 hard errors across all 11 models', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    expect(loaded.parseErrors).toHaveLength(0)
    expect(loaded.bindingParseErrors).toHaveLength(0)
    expect(loaded.manifest.projectId).toBe('clinmesh-outpatient')

    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings: loaded.bindings,
      actionFixtures: loaded.actionFixtures,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
      parseErrors: loaded.parseErrors,
      bindingParseErrors: loaded.bindingParseErrors,
    })

    const hardErrors = report.diagnostics.filter((d) => d.tier === 'ERROR')
    expect(hardErrors).toEqual([])
    expect(report.valid).toBe(true)
    expect(report.errorCount).toBe(0)
    expect(report.presentModels).toHaveLength(MODEL_CODES.length)
    expect(report.missingModels).toEqual([])
    expect(report.summary).toMatchObject({
      aggregates: 19, boundObjects: 19, behaviors: 53, boundOperations: 49, actors: 10,
      roles: 10, permissions: 27, queryReports: 14, screens: 7,
    })
    expect(report.summary.aggregates).toBeGreaterThanOrEqual(13)
    expect(report.summary.boundOperations).toBeGreaterThanOrEqual(20)
    expect(report.summary.fixtures).toBeGreaterThanOrEqual(6)
  })

  it('rejects manifest paths that escape relative boundaries', () => {
    expect(() =>
      parseManifestJson(
        JSON.stringify({
          version: '1.0',
          projectId: 'bad',
          domain: 'bad',
          models: { M1: '../secret.yaml' },
        }),
      ),
    ).toThrow(/relative path/i)
  })

  it('rejects duplicate IDs within a model and globally across models', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const suite = cloneJson<OntologySuite>(loaded.suite)
    const firstAgg = suite.M1?.aggregates[0]
    const firstRule = suite.M3?.rules[0]
    expect(firstAgg).toBeDefined()
    expect(firstRule).toBeDefined()
    if (!firstAgg || !firstRule || !suite.M1) return

    // Intra-model duplicate
    suite.M1.aggregates.push({ ...cloneJson(firstAgg), name: 'DuplicatePatient', alias: '重复患者' })
    // Cross-model global duplicate
    firstRule.id = firstAgg.id

    const report = validateClinMeshOntology({ suite })
    expect(report.valid).toBe(false)
    expect(report.diagnostics.some((d) => d.code === 'M1_DUPLICATE_ID')).toBe(true)
    expect(report.diagnostics.some((d) => d.code === 'GLOBAL_DUPLICATE_ID')).toBe(true)
  })

  it('rejects dangling cross-model references (M2->M1, M3->M1, M4->ME, M6->M5)', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const suite = cloneJson<OntologySuite>(loaded.suite)
    if (suite.M2?.behaviors[0]) suite.M2.behaviors[0].ownerEntity = 'AGG-NON-EXISTENT'
    if (suite.M3?.rules[0]) suite.M3.rules[0].referencedObjects.push('AGG-UNKNOWN')
    if (suite.M4?.event_scenarios[0]) suite.M4.event_scenarios[0].triggerEventRef = 'EVT-UNKNOWN'
    if (suite.M6?.flows[0]) suite.M6.flows[0].roleRefs.push('ROLE-UNKNOWN')

    const report = validateClinMeshOntology({ suite })
    expect(report.valid).toBe(false)
    expect(report.diagnostics.some((d) => d.code === 'M2_DANGLING_OWNER_ENTITY')).toBe(true)
    expect(report.diagnostics.some((d) => d.code === 'M3_DANGLING_OBJECT_REF')).toBe(true)
    expect(report.diagnostics.some((d) => d.code === 'M4_DANGLING_TRIGGER_EVENT')).toBe(true)
    expect(report.diagnostics.some((d) => d.code === 'M6_DANGLING_FLOW_ROLE')).toBe(true)
  })

  it('rejects implemented operation bindings whose operationId is not in hisOperationCatalog', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const bindings = cloneJson<ClinMeshBindings>(loaded.bindings!)
    if (bindings.operations[0]) {
      bindings.operations[0].operationId = 'outpatient.fake.nonexistent.op'
    }

    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })

    expect(report.valid).toBe(false)
    expect(report.diagnostics.some((d) => d.code === 'BINDING_UNKNOWN_OPERATION_ID')).toBe(true)
  })

  it('rejects sourceRefs and testRefs pointing to missing repository files', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const bindings = cloneJson<ClinMeshBindings>(loaded.bindings!)
    if (bindings.objects[0]?.sourceRefs[0]) {
      bindings.objects[0].sourceRefs[0].path = 'apps/server/src/application/does-not-exist.ts'
    }

    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })

    expect(report.valid).toBe(false)
    expect(report.diagnostics.some((d) => d.code === 'BINDING_MISSING_SOURCE_FILE')).toBe(true)
  })

  it('supports platform-agnostic fileExists injection in core validateClinMeshOntology without node:fs', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const bindings = cloneJson<ClinMeshBindings>(loaded.bindings!)
    const targetPath = 'apps/server/src/application/virtual-missing-file.ts'
    if (bindings.objects[0]?.sourceRefs[0]) {
      bindings.objects[0].sourceRefs[0].path = targetPath
    }

    const missingReport = validateClinMeshOntologyPure({
      suite: loaded.suite,
      bindings,
      operationCatalog: hisOperationCatalog,
      fileExists: (relPath) => relPath !== targetPath,
    })
    expect(missingReport.valid).toBe(false)
    expect(
      missingReport.diagnostics.some(
        (d) => d.code === 'BINDING_MISSING_SOURCE_FILE' && d.path === targetPath,
      ),
    ).toBe(true)

    const presentReport = validateClinMeshOntologyPure({
      suite: loaded.suite,
      bindings,
      operationCatalog: hisOperationCatalog,
      fileExists: () => true,
    })
    expect(
      presentReport.diagnostics.some((d) => d.code === 'BINDING_MISSING_SOURCE_FILE'),
    ).toBe(false)
  })

  it('rejects public bindings or fixtures leaking internal paths or Case Truth keys', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const bindings = cloneJson<ClinMeshBindings>(loaded.bindings!)
    const fixtures = cloneJson<ActionFixturesDocument>(loaded.actionFixtures!)

    if (bindings.objects[0]) {
      bindings.objects[0].docRef.path = 'docs/memory/memory.md'
    }
    if (fixtures.fixtures[0]) {
      fixtures.fixtures[0].expectedOutcome.sampleResponse = {
        ...fixtures.fixtures[0].expectedOutcome.sampleResponse,
        caseTruth: { secretDiagnosis: 'I21.9' },
      }
    }

    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings,
      actionFixtures: fixtures,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })

    expect(report.valid).toBe(false)
    const leakErrors = report.diagnostics.filter((d) => d.code === 'PUBLIC_VISIBILITY_PRIVACY_LEAK')
    expect(leakErrors.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects ActionFixture payloads that violate real hisOperationCatalog Zod schemas', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const fixtures = cloneJson<ActionFixturesDocument>(loaded.actionFixtures!)

    const regSuccess = fixtures.fixtures.find((f) => f.id === 'FIX-REG-START-SUCCESS')
    expect(regSuccess).toBeDefined()
    if (!regSuccess) return

    // Break visitDate format and inject unknown key rejected by strict Zod schema
    regSuccess.request.input = {
      ...regSuccess.request.input,
      visitDate: 'not-a-date',
      extraUnexpectedField: true,
    }

    const report = validateClinMeshOntology({
      suite: loaded.suite,
      bindings: loaded.bindings,
      actionFixtures: fixtures,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })

    expect(report.valid).toBe(false)
    expect(report.diagnostics.some((d) => d.code === 'FIXTURE_INVALID_OPERATION_INPUT')).toBe(true)
  })

  it('emits non-blocking stage warnings for missing optional models or planned bindings', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    const partialSuite = cloneJson<OntologySuite>(loaded.suite)
    delete partialSuite.MI
    const bindings = cloneJson<ClinMeshBindings>(loaded.bindings!)
    if (bindings.objects[0]) bindings.objects[0].status = 'planned'

    const report = validateClinMeshOntology({
      suite: partialSuite,
      bindings,
      operationCatalog: hisOperationCatalog,
      repoRoot: REPO_ROOT,
    })

    expect(report.valid).toBe(true)
    expect(report.missingModels).toContain('MI')
    expect(report.diagnostics.some((d) => d.tier === 'STAGE_WARNING' && d.code === 'STAGE_MODEL_MISSING')).toBe(true)
    expect(report.diagnostics.some((d) => d.tier === 'STAGE_WARNING' && d.code === 'BINDING_NOT_IMPLEMENTED')).toBe(true)
  })

  it('preserves lossless parse -> serializeModelYaml -> parse round-trip across all 11 ontology models', () => {
    const loaded = loadClinMeshOntologyPackage(OUTPATIENT_DIR)
    for (const code of MODEL_CODES) {
      const model = loaded.suite[code]
      expect(model).toBeDefined()
      if (model === undefined) continue
      const yamlText = serializeModelYaml(code, model)
      const reparsed = parseModelYaml(code, yamlText)
      expect(reparsed).toEqual(model)
    }
  })
})
