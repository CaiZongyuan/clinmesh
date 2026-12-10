import { confirmDoctorPreparationRequestSchema } from '@clinmesh/contracts/doctor-recommendations'
import { imagingRequestDraftResponseSchema, laboratoryRequestDraftResponseSchema, pathologyRequestDraftResponseSchema } from '@clinmesh/contracts/his'
import type { createClinMeshRuntime } from '../../src/runtime.ts'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { commandHeaders } from './outpatient-workflow-http-helpers.ts'

type Runtime = Pick<Awaited<ReturnType<typeof createClinMeshRuntime>>, 'app'>

export async function issueInvestigationUsingDraft(runtime: Runtime, caseId: string, cookie: string, body: unknown) {
  const command = confirmDoctorPreparationRequestSchema.parse(body)
  const selection = command.input.selections[0]!
  if (command.input.selections.length !== 1 || selection.kind === 'diagnosis' || selection.kind === 'prescription') throw new Error('The fixture issues one investigation')
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie } })).json())
  const input = selection.kind === 'laboratory' ? { catalogItemId: selection.catalogItemId, indicationCode: selection.indicationCode }
    : selection.kind === 'imaging' ? { serviceId: selection.serviceId, indication: selection.indication }
    : { serviceId: selection.serviceId, purpose: selection.purpose, sourceProcedureReference: selection.sourceProcedureReference }
  const path = `/api/his/v1/encounters/${detail.encounter.id}/${selection.kind}-request`
  const saved = await runtime.app.request(`${path}/draft`, { method: 'PUT', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions: command.expectedVersions, input: { ...input, expectedDraftVersion: command.input.expectedDraftVersion } }) })
  if (saved.status !== 200) return saved
  const schema = selection.kind === 'laboratory' ? laboratoryRequestDraftResponseSchema : selection.kind === 'imaging' ? imagingRequestDraftResponseSchema : pathologyRequestDraftResponseSchema
  const draft = schema.parse(await saved.json()).data
  return runtime.app.request(`${path}/actions/issue`, { method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions: command.expectedVersions, input: { expectedDraftVersion: draft.draftVersion, ...(command.input.clinicalOverride === undefined ? {} : { clinicalOverride: command.input.clinicalOverride }) } }) })
}
