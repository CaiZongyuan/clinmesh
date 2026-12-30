import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  excludedHisRoutes,
  listHisOperations,
} from '@clinmesh/contracts/his-operations'
import {
  CLINMESH_MODULE_CATALOG_BY_ID,
  isClinMeshModuleId,
  type ClinMeshModuleId,
  type ModuleWorld,
} from '../src/kernel/module-catalog.ts'

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`
}

type RouteOwner = 'kernel' | ClinMeshModuleId

interface RegisteredRouteEntry {
  readonly file: string
  readonly owner: RouteOwner
  readonly route: string
}

const KERNEL_WORLDS: readonly ModuleWorld[] = ['sandbox', 'live']

const EXPECTED_CLINICAL_EVIDENCE_OPERATIONS = [
  'admin.disease-packs.dev-reload',
  'admin.disease-packs.disable',
  'admin.disease-packs.enable',
  'admin.disease-packs.exam.run',
  'admin.disease-packs.install',
  'admin.disease-packs.trusted-publishers.list',
  'admin.disease-packs.versions.list',
  'catalog.concept-vocabulary.read',
  'catalog.disease-packs.list',
  'doctor.case.clinical-fact-ledger.read',
  'doctor.case.clinical-fact-verification.record',
  'doctor.case.disease-pack-knowledge.read',
  'doctor.case.disease-pack-task-facts.read',
  'doctor.case.disease-pack-task-readiness.read',
  'doctor.case.disease-pack-tools.authorize',
  'doctor.case.disease-packs.read',
  'doctor.case.disease-packs.toggle',
  'doctor.patient.disease-pack-binding.adopt',
  'doctor.patient.disease-pack-binding.confirm',
  'doctor.patient.disease-pack-binding.disable',
  'doctor.patient.disease-pack-binding.exit',
  'doctor.patient.disease-pack-binding.exit-impact.read',
  'doctor.patient.disease-pack-binding.read',
  'doctor.patient.disease-pack-binding.subject.read',
  'evidence.document.archive',
  'evidence.document.list',
  'evidence.document.review',
  'evidence.external-report.ingest',
  'evidence.external-report.list',
  'evidence.finding-link.list',
  'evidence.finding-link.record',
  'evidence.finding-link.revoke',
  'evidence.patient.clinical-fact-ledger.read',
  'evidence.patient.clinical-fact-verification.record',
  'identity-quarantine.confirm-merge',
  'identity-quarantine.list',
  'inpatient.clinical-fact-ledger.read',
  'inpatient.clinical-fact-verification.record',
  'inpatient.disease-pack-knowledge.read',
  'inpatient.disease-pack-task-facts.read',
  'inpatient.disease-pack-task-readiness.read',
  'inpatient.disease-pack-tools.authorize',
  'inpatient.disease-packs.read',
  'inpatient.disease-packs.toggle',
  'local-ingestion.batch.ingest',
] as const

const EXPECTED_CDS_PROMPT_OPERATIONS = [
  'doctor.case.clinical-prompts.dismiss',
  'doctor.case.clinical-prompts.read',
  'inpatient.clinical-prompts.dismiss',
  'inpatient.clinical-prompts.read',
] as const

const EXPECTED_SANDBOX_ONLY_OPERATIONS = [
  'admin.authored-case-pack.prepare',
  'admin.authored-case-pack.read',
  'admin.consultation-mode.set',
  'admin.disease-packs.dev-reload',
  'admin.inpatient-monitoring-demo.prepare',
  'admin.pci-case.prepare',
  'doctor.consultation.participate',
  'encounter.consultation.ask',
  'encounter.consultation.reply.retry',
  'registration.synthetic-case.list',
  'registration.synthetic-case.start',
  'registration.synthetic-case.start-inpatient',
] as const

function scanRegisteredRouteEntries(): RegisteredRouteEntry[] {
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
  const targets: Array<{ file: string; owner: RouteOwner; relPath: string }> = [
    {
      file: fileURLToPath(new URL('../src/app.ts', import.meta.url)),
      owner: 'kernel',
      relPath: 'app.ts',
    },
    ...globSync('modules/*/http/*.ts', { cwd: srcRoot }).map((rawRel) => {
      const relPath = rawRel.replaceAll('\\', '/')
      const match = /^modules\/([^/]+)\/http\//.exec(relPath)
      const moduleId = match?.[1]
      if (moduleId === undefined || !isClinMeshModuleId(moduleId)) {
        throw new Error(`Route file does not belong to a known ClinMesh module: ${relPath}`)
      }
      return {
        file: fileURLToPath(new URL(`../src/${relPath}`, import.meta.url)),
        owner: moduleId,
        relPath,
      }
    }),
  ]

  const entries: RegisteredRouteEntry[] = []
  for (const target of targets) {
    const source = readFileSync(target.file, 'utf8')
    for (const match of source.matchAll(/(?:app|router)\.(get|post|put|delete)\(\s*['"]([^'"]+)/g)) {
      entries.push({
        file: target.relPath,
        owner: target.owner,
        route: routeKey(match[1]!, match[2]!),
      })
    }
  }
  return entries
}

function registeredHisRoutes(): string[] {
  return scanRegisteredRouteEntries()
    .map(entry => entry.route)
    .filter(route => route.includes(' /api/his/v1/'))
    .toSorted()
}

describe('HIS operation route coverage', () => {
  it('classifies every registered HIS route as canonical or explicitly excluded', () => {
    const operations = listHisOperations().filter(operation => (
      operation.http.path.startsWith('/api/his/v1/')
    ))
    const canonicalRoutes = operations.map(operation => (
      routeKey(operation.http.method, operation.http.path)
    ))
    const excludedRoutes = excludedHisRoutes.map(route => routeKey(route.method, route.path))

    expect(operations).toHaveLength(359)
    expect(canonicalRoutes).toEqual(expect.arrayContaining([
      'GET /api/his/v1/inpatient/ward-monitoring',
      'GET /api/his/v1/inpatient/admissions/:admissionId/monitoring',
      'POST /api/his/v1/inpatient/admissions/:admissionId/monitoring/fluid-io',
      'POST /api/his/v1/inpatient/admissions/:admissionId/monitoring/glucose',
      'POST /api/his/v1/inpatient/admissions/:admissionId/monitoring/daily-care',
    ]))
    expect(operations.filter(operation => operation.ownerModule === 'pharmacy')).toHaveLength(27)
    expect(operations.filter(operation => operation.roles.includes('outpatient-doctor'))).toHaveLength(152)
    expect(operations.filter(operation => operation.skill === 'clinmesh-doctor')).toHaveLength(134)
    expect(operations.find(operation => operation.id === 'encounter.medication-conclusion.withdraw-none')).toMatchObject({
      ownerModule: 'pharmacy',
      skill: 'clinmesh-doctor',
      roles: ['outpatient-doctor'],
      mode: 'command',
      risk: 'high-risk-write',
      commandOperation: 'encounter.withdraw-no-medication',
      requirements: { expectedVersions: true, idempotency: 'required' },
      http: {
        method: 'POST',
        path: '/api/his/v1/encounters/:encounterId/medication-conclusion/actions/withdraw-no-medication',
      },
    })
    expect(canonicalRoutes).toEqual(expect.arrayContaining([
      'GET /api/his/v1/doctor/cases/:caseId/external-documents',
      'POST /api/his/v1/doctor/cases/:caseId/external-documents/archive',
      'POST /api/his/v1/doctor/cases/:caseId/external-documents/review',
      'POST /api/his/v1/admin/consultation-mode',
      'GET /api/his/v1/doctor/cases/:caseId/previsit',
      'GET /api/his/v1/workspace/events',
      'POST /api/his/v1/longitudinal/closures/:closureId/actions/review',
      'GET /api/his/v1/longitudinal/closures',
      'GET /api/his/v1/longitudinal/care-plans',
      'GET /api/his/v1/longitudinal/care-plans/:planId',
      'GET /api/his/v1/longitudinal/work-items',
      'GET /api/his/v1/longitudinal/work-items/:workItemId',
      'GET /api/his/v1/longitudinal/work-items/:workItemId/outreach-attempts',
      'POST /api/his/v1/longitudinal/work-items/:workItemId/claim',
      'POST /api/his/v1/longitudinal/work-items/:workItemId/record-contact',
      'POST /api/his/v1/longitudinal/work-items/:workItemId/escalate',
      'POST /api/his/v1/longitudinal/work-items/:workItemId/resolve',
      'POST /api/his/v1/longitudinal/closures/abnormal-followup',
      'POST /api/his/v1/longitudinal/closures/issue-external',
      'POST /api/his/v1/longitudinal/closures/return-visit',
      'POST /api/his/v1/longitudinal/closures/claim-orphan',
      'GET /api/his/v1/longitudinal/closures/:closureId',
      'POST /api/his/v1/admin/disease-packs/:packId/enable',
      'POST /api/his/v1/admin/disease-packs/:packId/disable',
      'POST /api/his/v1/prescriptions/:prescriptionId/actions/return',
      'POST /api/his/v1/inpatient/admissions/:admissionId/orders/return',
      'POST /api/his/v1/inpatient/admissions/:admissionId/executions/return',
      'POST /api/his/v1/admin/disease-packs/dev-reload',
      'POST /api/his/v1/admin/disease-packs/install',
      'GET /api/his/v1/admin/disease-packs/versions',
      'GET /api/his/v1/admin/disease-packs/trusted-publishers',
      'GET /api/his/v1/admin/duty-roster',
      'POST /api/his/v1/admin/duty-roster',
      'POST /api/his/v1/admin/duty-roster/:rosterEntryId/actions/revoke',
      'GET /api/his/v1/patients/:patientId/disease-pack-bindings',
      'GET /api/his/v1/patients/:patientId/disease-pack-bindings/:packId/exit-impact',
      'POST /api/his/v1/patients/:patientId/disease-pack-bindings/exit',
      'GET /api/his/v1/patients/:patientId/disease-pack-bindings/subjects/:subjectKind/:subjectId',
      'POST /api/his/v1/patients/:patientId/disease-pack-bindings/adopt',
      'POST /api/his/v1/patients/:patientId/disease-pack-bindings/confirm',
      'POST /api/his/v1/patients/:patientId/disease-pack-bindings/disable',
      'POST /api/his/v1/patients/:patientId/clinical-fact-verifications',
      'GET /api/his/v1/admin/model-usage/feature-quotas',
      'PUT /api/his/v1/admin/model-usage/feature-quotas/:feature',
      'POST /api/his/v1/agent-actions/proposals',
      'GET /api/his/v1/agent-actions/proposals',
      'POST /api/his/v1/agent-actions/proposals/actions/approve',
      'POST /api/his/v1/agent-actions/proposals/:proposalId/actions/reject',
      'GET /api/his/v1/admin/agent-write-approval',
      'PUT /api/his/v1/admin/agent-write-approval',
      'GET /api/his/v1/identity/staff-accounts',
      'POST /api/his/v1/identity/staff-accounts',
      'POST /api/his/v1/identity/patient-channel/entries',
      'GET /api/his/v1/care-team/assignments',
      'POST /api/his/v1/care-team/actions/transfer',
      'GET /api/his/v1/clinical-changesets',
      'GET /api/his/v1/clinical-changesets/my-items',
      'POST /api/his/v1/clinical-changesets/actions/propose',
      'POST /api/his/v1/clinical-changesets/actions/edit',
      'POST /api/his/v1/clinical-changesets/actions/adopt',
      'POST /api/his/v1/clinical-changesets/actions/dismiss',
      'POST /api/his/v1/clinical-changesets/actions/restore',
      'POST /api/his/v1/clinical-changesets/actions/preview-sign',
      'POST /api/his/v1/clinical-changesets/actions/sign',
      'POST /api/his/v1/clinical-changesets/actions/recover',
      'POST /api/his/v1/clinical-changesets/directives/actions/acknowledge',
      'POST /api/his/v1/outpatient/cases/actions/direct-intake',
      'POST /api/his/v1/evidence/external-reports/ingest',
      'GET /api/his/v1/evidence/external-reports',
      'GET /api/his/v1/patients/:patientId/clinical-fact-ledger',
      'GET /api/his/v1/patients/:patientId/finding-links',
      'POST /api/his/v1/patients/:patientId/finding-links',
      'POST /api/his/v1/patients/:patientId/finding-links/:linkId/revoke',
      'GET /api/his/v1/workspace/clock',
      'GET /api/his/v1/admin/deployment-policy',
      'PUT /api/his/v1/admin/deployment-policy',
      'GET /api/his/v1/inbound/sources',
      'GET /api/his/v1/inbound/dead-letters',
      'POST /api/his/v1/inbound/sources/actions/backfill',
      'POST /api/his/v1/inbound/dead-letters/:deadLetterId/actions/retry',
      'POST /api/his/v1/inbound/dead-letters/:deadLetterId/actions/discard',
      'GET /api/his/v1/admin/integration-assessment',
      'POST /api/his/v1/admin/integration-assessment/proposals',
      'POST /api/his/v1/admin/integration-assessment/probe',
      'POST /api/his/v1/admin/integration-assessment/actions/confirm',
      'GET /api/his/v1/reference-data/releases',
      'GET /api/his/v1/reference-data/offline-inventories',
      'GET /api/his/v1/catalogs/concept-mappings',
      'POST /api/his/v1/catalogs/concept-mappings/proposals',
      'POST /api/his/v1/catalogs/concept-mappings/actions/approve',
      'POST /api/his/v1/catalogs/concept-mappings/actions/reject',
      'POST /api/his/v1/catalogs/concept-mappings/actions/deprecate',
      'POST /api/his/v1/local-ingestion/batches',
      'GET /api/his/v1/doctor/cases/:caseId/clinical-prompts',
      'POST /api/his/v1/doctor/cases/:caseId/clinical-prompts/:cardId/dismiss',
      'GET /api/his/v1/inpatient/admissions/:admissionId/clinical-prompts',
      'POST /api/his/v1/inpatient/admissions/:admissionId/clinical-prompts/:cardId/dismiss',
      'GET /api/his/v1/outpatient/cases/:caseId/bedside-questionnaire',
      'PUT /api/his/v1/outpatient/cases/:caseId/bedside-questionnaire',
      'GET /api/his/v1/inpatient/admissions/:admissionId/bedside-questionnaire',
      'PUT /api/his/v1/inpatient/admissions/:admissionId/bedside-questionnaire',
      'GET /api/his/v1/identity-quarantine',
      'POST /api/his/v1/identity-quarantine/:candidateId/confirm-merge',
      'GET /api/his/v1/catalogs/concept-vocabulary',
      'GET /api/his/v1/catalogs/disease-packs',
      'GET /api/his/v1/outpatient/cases/:caseId/disease-packs',
      'POST /api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/toggle',
      'GET /api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/readiness',
      'GET /api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tasks/:taskId/facts',
      'POST /api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/tools/authorize',
      'GET /api/his/v1/outpatient/cases/:caseId/disease-packs/:packId/knowledge',
      'GET /api/his/v1/inpatient/admissions/:admissionId/disease-packs',
      'POST /api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/toggle',
      'GET /api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/readiness',
      'GET /api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tasks/:taskId/facts',
      'POST /api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/tools/authorize',
      'GET /api/his/v1/inpatient/admissions/:admissionId/disease-packs/:packId/knowledge',
      'GET /api/his/v1/encounters/:encounterId/clinical-quality',
      'GET /api/his/v1/inpatient/admissions/:admissionId/clinical-quality',
      'GET /api/his/v1/inpatient/admissions/:admissionId/angiography-reports',
      'POST /api/his/v1/payments/actions/preview-multi-charge',
      'GET /api/his/v1/catalogs/order-set-templates',
      'GET /api/his/v1/doctor/cases/:caseId/order-set-drafts',
      'GET /api/his/v1/inpatient/admissions/:admissionId/order-set-drafts',
      'GET /api/his/v1/inpatient/catalog-search',
      'POST /api/his/v1/payments/:previewId/actions/confirm-multi-charge',
      'POST /api/his/v1/payments/:paymentId/actions/recover-multi-charge',
      'POST /api/his/v1/refunds/actions/preview-allocation',
      'GET /api/his/v1/doctor/cases/:caseId/history',
      'GET /api/his/v1/doctor/cases/:caseId/history/detail',
      'GET /api/his/v1/doctor/cases/:caseId/examination-services',
      'POST /api/his/v1/examination-requests/:requestId/reports/:diagnosticReportId/actions/correct',
      'GET /api/his/v1/inpatient/pci-data',
      'POST /api/his/v1/inpatient/pci-data/prepare',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/record-medication',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/preview-completion',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/supplement-material',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/convert-to-pci',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/finalize-standby',
      'POST /api/his/v1/inpatient/admissions/:admissionId/pci-selection/save',
      'GET /api/his/v1/inpatient/admissions/:admissionId/guideline-topics',
    ]))
    expect(excludedHisRoutes).toHaveLength(30)
    expect(excludedRoutes).toEqual(expect.arrayContaining([
      'POST /api/his/v1/workspace/errors',
      'GET /api/his/v1/operations',
      'GET /api/his/v1/previsit/monitor/sessions',
      'GET /api/his/v1/previsit/monitor/sessions/:sessionId',
      'GET /api/his/v1/previsit/monitor/sessions/:sessionId/context',
      'GET /api/his/v1/previsit/service-models',
      'PUT /api/his/v1/previsit/service-models',
      'POST /api/his/v1/previsit/service-models',
      'POST /api/his/v1/launch/context-exchange',
      'POST /api/his/v1/encounters/:encounterId/reports/actions/view',
      'GET /api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason',
      'GET /api/his/v1/doctor/cases/:caseId/guideline-sources/:sourceId/pdf',
      'POST /api/his/v1/offline/knowledge-claims/draft-pipeline',
      'POST /api/his/v1/offline/guidelines/diff-report',
      'POST /api/his/v1/offline/guidelines/adjudicate-conflict',
      'POST /api/his/v1/offline/concept-mappings/impact-report',
      'POST /api/his/v1/offline/guidelines/search',
      'POST /api/his/v1/evaluation/agent-output-score',
    ]))
    expect(new Set(operations.map(operation => operation.id)).size).toBe(operations.length)
    expect(new Set(operations.map(operation => operation.cliPath.join(' '))).size).toBe(operations.length)
    expect(new Set(canonicalRoutes).size).toBe(operations.length)
    expect(operations
      .filter(operation => operation.http.method !== 'GET' && operation.http.encodeBody === undefined)
      .map(operation => operation.id)).toEqual([])
    expect(excludedHisRoutes.every(route => route.reason.length > 0)).toBe(true)
    expect([...canonicalRoutes, ...excludedRoutes].toSorted()).toEqual(registeredHisRoutes())
  })

  it('verifies worlds consistency across all catalog operations (including /fhir/R5/* and /api/sim/v1/*) against owning module worlds with zero transitional exceptions', () => {
    const allOperations = listHisOperations()
    const entriesByRoute = new Map<string, RegisteredRouteEntry[]>()
    const allRegisteredRoutes = scanRegisteredRouteEntries()
    for (const entry of allRegisteredRoutes) {
      const existing = entriesByRoute.get(entry.route) ?? []
      existing.push(entry)
      entriesByRoute.set(entry.route, existing)
    }

    // Local ingestion & reference-data moved out of /api/sim/v1 into /api/his/v1/*.
    expect(
      allRegisteredRoutes.filter(entry => entry.route.includes('/api/sim/v1/local-ingestion')),
    ).toEqual([])
    expect(
      allRegisteredRoutes.filter(entry => entry.route.includes('/api/sim/v1/reference-data')),
    ).toEqual([])

    // Covers /api/his/v1/*, /fhir/R5/*, and /api/sim/v1/* without prefix filtering
    expect(allOperations.some(op => op.http.path.startsWith('/fhir/R5/'))).toBe(true)
    expect(allOperations.some(op => op.http.path.startsWith('/api/sim/v1/'))).toBe(true)

    const actualSandboxOnly = allOperations
      .filter(op => op.worlds.length === 1 && op.worlds[0] === 'sandbox')
      .map(op => op.id)
      .toSorted()
    expect(actualSandboxOnly).toEqual([...EXPECTED_SANDBOX_ONLY_OPERATIONS].toSorted())

    const exceedingOperations: Array<{
      file: string
      id: string
      moduleWorlds: readonly ModuleWorld[]
      operationWorlds: readonly ModuleWorld[]
      owner: RouteOwner
    }> = []

    const ownerByOperationId = new Map<string, RouteOwner>()
    for (const operation of allOperations) {
      const key = routeKey(operation.http.method, operation.http.path)
      const matched = entriesByRoute.get(key)
      expect(matched, `No registered route found for catalog operation ${operation.id} (${key})`).toBeDefined()
      expect(matched, `Duplicate route registrations for ${operation.id} (${key})`).toHaveLength(1)

      const { file, owner } = matched![0]!
      ownerByOperationId.set(operation.id, owner)
      expect(
        operation.ownerModule,
        `Catalog operation ${operation.id} (${key}) ownerModule mismatch with route file ${file}`,
      ).toBe(owner)
      const moduleWorlds = owner === 'kernel'
        ? KERNEL_WORLDS
        : CLINMESH_MODULE_CATALOG_BY_ID[owner].worlds
      const exceedsModuleWorlds = operation.worlds.some(world => !moduleWorlds.includes(world))
      if (exceedsModuleWorlds) {
        exceedingOperations.push({
          file,
          id: operation.id,
          moduleWorlds,
          operationWorlds: operation.worlds,
          owner,
        })
      }
    }

    // All 26 W0 transition exceptions are cleared: every catalog operation's worlds is a subset of its owning module's worlds.
    expect(exceedingOperations).toEqual([])

    expect([...ownerByOperationId.entries()]
      .filter(([, owner]) => owner === 'clinical-evidence')
      .map(([id]) => id)
      .toSorted()).toEqual(EXPECTED_CLINICAL_EVIDENCE_OPERATIONS)
    for (const id of EXPECTED_CLINICAL_EVIDENCE_OPERATIONS) {
      expect(ownerByOperationId.get(id), id).toBe('clinical-evidence')
    }
    for (const id of EXPECTED_CDS_PROMPT_OPERATIONS) {
      expect(ownerByOperationId.get(id), id).toBe('cds')
    }
  })
})
