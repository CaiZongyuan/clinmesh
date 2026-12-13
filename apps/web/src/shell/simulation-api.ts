import {
  commandResponseSchema,
  scenarioCommandResponseSchema,
  scenarioStateSchema,
  type ScenarioState,
} from '@clinmesh/contracts/his'
import {
  administratorImagingAssetSchema,
  administratorImagingPreparationSchema,
  imagingCoverageSchema,
  imagingPreparationBatchSchema,
} from '@clinmesh/contracts/imaging'
import {
  administratorPathologyAssetSchema,
  administratorPathologyPreparationSchema,
  pathologyCoverageSchema,
  pathologyPreparationBatchSchema,
} from '@clinmesh/contracts/pathology'
import {
  administratorCaseTruthSchema,
  patientPersonaRevisionListSchema,
  patientPersonaRevisionSchema,
  startSyntheticCaseResultSchema,
  syntheticPatientProfileDetailSchema,
  syntheticSourceHistoryGroupListSchema,
  syntheticSourceResourceDetailSchema,
  syntheticCaseInstanceSchema,
  syntheticPatientProfileListSchema,
  type SyntheticPatientIdentity,
} from '@clinmesh/contracts/scenario'
import { apiGet, apiGetBinary, apiMutation } from './api-transport.ts'

export function getCurrentScenario(signal?: AbortSignal): Promise<ScenarioState> {
  return apiGet('/api/sim/v1/scenario-runs/current', scenarioStateSchema, signal)
}

export function resetScenario(scenarioRunId: string, idempotencyKey: string, clearPatientLibrary = false) {
  return apiMutation(
    `/api/sim/v1/scenario-runs/${encodeURIComponent(scenarioRunId)}/actions/reset`,
    scenarioCommandResponseSchema,
    { clearPatientLibrary },
    { idempotencyKey },
  )
}

export function getSyntheticPatientProfiles(signal?: AbortSignal, page = 1, search?: string) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (search !== undefined && search !== '') parameters.set('search', search)
  return apiGet(
    `/api/sim/v1/synthetic-patients?${parameters.toString()}`,
    syntheticPatientProfileListSchema,
    signal,
  )
}

export function getSyntheticPatientProfile(profileId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/synthetic-patients/${encodeURIComponent(profileId)}`,
    syntheticPatientProfileDetailSchema,
    signal,
  )
}

export function getAdministratorCaseTruth(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/truth`,
    administratorCaseTruthSchema,
    signal,
  )
}

export function getAdministratorImagingPreparation(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/imaging-preparation`,
    administratorImagingPreparationSchema,
    signal,
  )
}

export function getImagingCoverage(signal?: AbortSignal) {
  return apiGet('/api/sim/v1/admin/imaging-coverage', imagingCoverageSchema, signal)
}

export function getAdministratorImagingAsset(assetId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/imaging-assets/${encodeURIComponent(assetId)}`,
    administratorImagingAssetSchema,
    signal,
  )
}

/** `blockPath` 是相对检查的像素块路径，由阅片器按序列 `kind` 生成，例如 `series/0/frames/3/blocks/0`。 */
export function getAdministratorImagingAssetBlock(assetId: string, blockPath: string, signal?: AbortSignal) {
  return apiGetBinary(`/api/sim/v1/admin/imaging-assets/${encodeURIComponent(assetId)}/${blockPath}`, signal)
}

export function getAdministratorPathologyPreparation(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/synthetic-cases/${encodeURIComponent(caseId)}/pathology-preparation`,
    administratorPathologyPreparationSchema,
    signal,
  )
}

export function getPathologyCoverage(signal?: AbortSignal) {
  return apiGet('/api/sim/v1/admin/pathology-coverage', pathologyCoverageSchema, signal)
}

export function getAdministratorPathologyAsset(assetId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/admin/pathology-assets/${encodeURIComponent(assetId)}`,
    administratorPathologyAssetSchema,
    signal,
  )
}

/** `tilePath` 是相对切片素材的瓦片路径，由阅片器生成，例如 `series/0/levels/2/tiles/3/1`。 */
export function getAdministratorPathologyAssetTile(assetId: string, tilePath: string, signal?: AbortSignal) {
  return apiGetBinary(`/api/sim/v1/admin/pathology-assets/${encodeURIComponent(assetId)}/${tilePath}`, signal)
}

/** 不指定病例时准备下一批尚未按当前清单准备过的病例。 */
export function prepareImagingCases(caseIds: string[] | undefined, idempotencyKey: string) {
  return apiMutation(
    '/api/sim/v1/admin/imaging-preparations',
    commandResponseSchema(imagingPreparationBatchSchema),
    { input: caseIds === undefined ? {} : { caseIds } },
    { idempotencyKey },
  )
}

/** 不指定病例时准备下一批尚未按当前病理清单准备过的病例。 */
export function preparePathologyCases(caseIds: string[] | undefined, idempotencyKey: string) {
  return apiMutation(
    '/api/sim/v1/admin/pathology-preparations',
    commandResponseSchema(pathologyPreparationBatchSchema),
    { input: caseIds === undefined ? {} : { caseIds } },
    { idempotencyKey },
  )
}

export function getSyntheticCaseHistory(caseId: string, signal?: AbortSignal, page = 1) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/history?${parameters.toString()}`,
    syntheticSourceHistoryGroupListSchema,
    signal,
  )
}

export function getSyntheticCaseHistoryDetail(
  caseId: string,
  sourceReference: string,
  signal?: AbortSignal,
) {
  const parameters = new URLSearchParams({ sourceReference })
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/history/detail?${parameters.toString()}`,
    syntheticSourceResourceDetailSchema,
    signal,
  )
}

export function getPatientPersonaRevisions(caseId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(caseId)}/patient-persona-revisions`,
    patientPersonaRevisionListSchema,
    signal,
  )
}

export function selectPatientPersonaRevision(input: {
  briefRevision: number
  caseId: string
  expectedCaseRevision: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/patient-persona-revisions/active`,
    commandResponseSchema(syntheticCaseInstanceSchema),
    {
      personaRevision: input.briefRevision,
      expectedCaseRevision: input.expectedCaseRevision,
    },
    { idempotencyKey, method: 'PUT' },
  )
}


export function createPatientPersonaRevision(input: {
  caseId: string
  content: unknown
  forceDiagnosisLeakOverride?: boolean
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/patient-persona-revisions`,
    commandResponseSchema(patientPersonaRevisionSchema),
    {
      input: {
        content: input.content,
        ...(input.forceDiagnosisLeakOverride === undefined
          ? {}
          : { forceDiagnosisLeakOverride: input.forceDiagnosisLeakOverride }),
      },
    },
    { idempotencyKey },
  )
}

export function startSyntheticCaseVisit(input: {
  activeBriefRevision: number
  caseId: string
  departmentId: string
  expectedCaseRevision: number
  locationId: string
  visitDate: string
  visitTypeId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/synthetic-cases/${encodeURIComponent(input.caseId)}/actions/start-outpatient-visit`,
    commandResponseSchema(startSyntheticCaseResultSchema),
    {
      activeBriefRevision: input.activeBriefRevision,
      departmentId: input.departmentId,
      expectedCaseRevision: input.expectedCaseRevision,
      locationId: input.locationId,
      visitDate: input.visitDate,
      visitTypeId: input.visitTypeId,
    },
    { idempotencyKey },
  )
}

export function updateSyntheticPatientProfile(input: {
  expectedRevision: number
  identity: SyntheticPatientIdentity
  profileId: string
}, idempotencyKey: string) {
  return apiMutation(
    `/api/sim/v1/synthetic-patients/${encodeURIComponent(input.profileId)}`,
    commandResponseSchema(syntheticPatientProfileDetailSchema),
    { expectedRevision: input.expectedRevision, input: input.identity },
    { idempotencyKey, method: 'PUT' },
  )
}
