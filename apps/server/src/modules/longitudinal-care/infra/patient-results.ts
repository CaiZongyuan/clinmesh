import { z } from 'zod'
import type { PatientResults } from '@clinmesh/contracts/patient-channel'
import type { ActorContext, FhirRepository } from '../../../kernel/index.ts'
import { canConfirmResult } from '../domain/release-history.ts'
import { isTerminalReport, type reportTracking } from './reports.ts'

const concept = z.object({
  text: z.string().optional(), coding: z.array(z.object({ display: z.string().optional() })).optional(),
}).transform(c => c.text || c.coding?.[0]?.display)
const request = z.object({ code: z.object({ concept: concept.optional() }).optional() })
const report = z.object({ code: concept.optional() })
const role = z.object({ practitioner: z.object({ reference: z.string().regex(/^Practitioner\/[^/]+$/) }) })
const practitioner = z.object({ name: z.array(z.object({ text: z.string().min(1) })).nonempty() })
type Tracking = ReturnType<typeof reportTracking>

export function patientResults(fhir: FhirRepository, actor: ActorContext, links: ReturnType<Tracking['links']>,
  releases: ReturnType<Tracking['releases']>): PatientResults {
  const title = (id: string) => request.parse(fhir.read(actor, 'ServiceRequest', id)).code?.concept || '检查项目'
  const pending = new Set(links.pendingRequestIds)
  const cancelled = new Set(links.cancelledRequestIds)
  const ids = new Set([...pending, ...cancelled, ...links.reports.flatMap(r => r.serviceRequestIds)])
  const progress: PatientResults['progress'] = [...ids].map(id => ({
    title: title(id), state: cancelled.has(id) ? 'cancelled' : pending.has(id) ? 'pending' : 'received',
  }))
  // A claimed orphan has no request. Track its latest revision without exposing report fields.
  const latest = new Map<string, typeof links.reports[number]>()
  for (const entry of links.reports) {
    if (entry.reportVersion > (latest.get(entry.reportId)?.reportVersion ?? 0)) latest.set(entry.reportId, entry)
  }
  for (const entry of latest.values()) {
    if (entry.serviceRequestIds.length) continue
    const withdrawn = ['entered-in-error', 'cancelled'].includes(entry.reportStatus)
    progress.push({ title: '检查报告', state: withdrawn ? 'cancelled' : isTerminalReport(entry) ? 'received' : 'pending' })
  }
  return {
    progress,
    releases: releases.map(item => {
      const { releaseId, reports, pendingRequestIds, explanation, nextStep, contact, signedBy } = item
      const ref = role.parse(fhir.read(actor, 'PractitionerRole', signedBy)).practitioner.reference
      const doctor = practitioner.parse(fhir.read(actor, 'Practitioner', ref.slice('Practitioner/'.length))).name[0]!.text
      return {
        releaseId, explanation, nextStep, doctor, confirmed: contact === 'patient-confirmed', canConfirm: canConfirmResult(item),
        pending: pendingRequestIds.map(title),
        reports: reports.map(({ reportId, reportVersion }) => {
          const link = links.reports.find(r => r.reportId === reportId && r.reportVersion === reportVersion)
          const name = link?.serviceRequestIds.map(title).join('、')
          return { reportId, reportVersion, title: name || report.parse(fhir.vread(actor, 'DiagnosticReport', reportId, String(reportVersion))).code || '检查报告' }
        }),
      }
    }),
  }
}
