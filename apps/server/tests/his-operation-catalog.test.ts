import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  excludedHisRoutes,
  listHisOperations,
} from '@clinmesh/contracts/his-operations'

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`
}

function registeredHisRoutes(): string[] {
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
  const files = [
    fileURLToPath(new URL('../src/app.ts', import.meta.url)),
    ...globSync('modules/*/http/*.ts', { cwd: srcRoot }).map(rel => (
      fileURLToPath(new URL(`../src/${rel.replaceAll('\\', '/')}`, import.meta.url))
    )),
  ]
  const routes: string[] = []
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:app|router)\.(get|post|put|delete)\(\s*['"]([^'"]+)/g)) {
      const route = routeKey(match[1]!, match[2]!)
      if (route.includes(' /api/his/v1/')) {
        routes.push(route)
      }
    }
  }
  return routes.toSorted()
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

    expect(operations).toHaveLength(253)
    expect(canonicalRoutes).toEqual(expect.arrayContaining([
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
      'POST /api/his/v1/doctor/cases/:caseId/consultation-clues',
      'POST /api/his/v1/doctor/cases/:caseId/disease-packs/:packId/preload-dismiss',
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
      'POST /api/his/v1/examination-requests/:requestId/reports/:diagnosticReportId/actions/acknowledge',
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
    expect(excludedHisRoutes).toHaveLength(24)
    expect(excludedRoutes).toEqual(expect.arrayContaining([
      'POST /api/his/v1/identity/patient-channel/entries',
      'GET /api/his/v1/doctor/cases/:caseId/previsit',
      'GET /api/his/v1/doctor/cases/:caseId/previsit/attachments/:attachmentId',
      'GET /api/his/v1/doctor/cases/:caseId/recommendations/:kind/confirmations/:idempotencyKey',
      'POST /api/his/v1/doctor/cases/:caseId/recommendations/:kind/actions/confirm',
      'GET /api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason',
      'POST /api/his/v1/inpatient/admissions/:admissionId/surgeries/request-reason',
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
})
