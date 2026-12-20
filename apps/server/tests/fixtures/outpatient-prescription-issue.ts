import { doctorCaseDetailSchema, prescriptionDraftItemSchema, prescriptionDraftResponseSchema } from '@clinmesh/contracts/his'
import { z } from 'zod'
import type { createClinMeshRuntime } from '../../src/runtime.ts'
import { commandHeaders } from './outpatient-workflow-http-helpers.ts'

type Runtime = Pick<Awaited<ReturnType<typeof createClinMeshRuntime>>, 'app'>
const requestSchema = z.object({
  expectedVersions: z.record(z.string(), z.string()),
  input: z.object({ expectedDraftVersion: z.number().optional(), selections: z.array(z.record(z.string(), z.unknown())) }),
})

export async function issuePrescriptionUsingDraft(runtime: Runtime, caseId: string, init: RequestInit) {
  const request = requestSchema.parse(JSON.parse(String(init.body)))
  const cookie = new Headers(init.headers).get('cookie') ?? ''
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie } })).json())
  const path = `/api/his/v1/encounters/${detail.encounter.id}/prescription`
  const items = request.input.selections.map(item => prescriptionDraftItemSchema.omit({ referenceProduct: true }).strip().parse(item))
  const saved = await runtime.app.request(`${path}/draft`, {
    method: 'PUT', headers: commandHeaders(cookie), body: JSON.stringify({
      expectedVersions: request.expectedVersions,
      input: { expectedDraftVersion: request.input.expectedDraftVersion ?? detail.medicationConclusion?.draftVersion ?? 0, items },
    }),
  })
  if (saved.status !== 200) return saved
  const draft = prescriptionDraftResponseSchema.parse(await saved.json()).data
  return runtime.app.request(`${path}/actions/issue`, {
    method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions: request.expectedVersions, input: { expectedDraftVersion: draft.draftVersion } }),
  })
}
