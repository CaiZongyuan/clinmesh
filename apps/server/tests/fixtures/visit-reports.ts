import { expect } from 'vitest'
import { previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { sameVisitReportViewResponseSchema } from '@clinmesh/contracts/his'
import type { createClinMeshRuntime } from '../../src/runtime.ts'
import { mutation } from './imaging-scenario.ts'

type Runtime = Pick<Awaited<ReturnType<typeof createClinMeshRuntime>>, 'app'>
type Report = { diagnosticReportId: string; diagnosticReportVersion: string }

function write(doctor: string, body: object, origin = 'http://localhost') {
  const options = mutation(doctor, body)
  options.headers.origin = origin
  return options
}

export function viewReport(runtime: Runtime, doctor: string, encounterId: string, report: Report, origin?: string) {
  return runtime.app.request(`/api/his/v1/encounters/${encounterId}/reports/actions/view`, write(doctor, {
    input: { reportId: report.diagnosticReportId, version: report.diagnosticReportVersion },
  }, origin))
}

export async function openReport(runtime: Runtime, doctor: string, encounterId: string, report: Report, origin?: string) {
  const response = await viewReport(runtime, doctor, encounterId, report, origin)
  expect(response.status, await response.clone().text()).toBe(200)
  const receipt = sameVisitReportViewResponseSchema.parse(await response.json())
  expect(receipt.data).toEqual({ reportId: report.diagnosticReportId, version: report.diagnosticReportVersion })
  expect(receipt.effects).toEqual([])
}

export async function resolveReportDraft(runtime: Runtime, doctor: string, subjectId: string, decision: 'discard' | 'sign', origin?: string) {
  const path = '/api/his/v1/clinical-changesets'
  const current = await runtime.app.request(`${path}?subjectKind=outpatient&subjectId=${subjectId}`, { headers: { cookie: doctor } })
  const changeset = readClinicalChangesetResponseSchema.parse(await current.json()).changeset!
  const note = changeset.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')!
  expect(note.reportSummary).toBeDefined()
  const command = (action: string, fields: object) => runtime.app.request(`${path}/actions/${action}`, write(doctor, {
    input: { subjectKind: 'outpatient', subjectId, expectedRev: changeset.rev, ...fields },
  }, origin))
  if (decision === 'discard') {
    const discarded = await command('edit', { edits: [{ action: 'discard-group', groupKind: note.groupKind, groupId: note.groupId }] })
    expect(discarded.status, await discarded.clone().text()).toBe(200)
    return
  }
  const selectedGroupIds = [note.groupId]
  const response = await command('preview-sign', { selectedGroupIds })
  expect(response.status, await response.clone().text()).toBe(200)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await response.json())
  expect(preview.reportReview?.reports.length).toBeGreaterThan(0)
  const result = await command('sign', { selectedGroupIds, previewDigest: preview.payloadDigest, confirmReportReview: true })
  expect(result.status, await result.clone().text()).toBe(200)
}
