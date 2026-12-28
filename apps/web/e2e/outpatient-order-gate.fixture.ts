import { randomUUID } from 'node:crypto'
import { expect, type Page, type Response as PlaywrightResponse } from '@playwright/test'
import { z } from 'zod'
import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import {
  clinicalCatalogSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  type ClinicalDocumentContent,
  type DoctorCaseDetail,
} from '@clinmesh/contracts/his'
import { closeQueue, openQueue } from './queue-overlay.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

export const defaultE2eOutpatientGateDocument: ClinicalDocumentContent = {
  allergyHistory: '否认已知药物过敏。',
  assessment: '初步临床评估已完成，拟进一步完善检查及诊疗方案。',
  auxiliaryExamination: '暂无本院辅助检查结果。',
  chiefComplaint: '合成门诊主诉不适。',
  disposition: '门诊完善相关检查并对症处理。',
  familyHistory: '否认特殊家族遗传病史。',
  followUp: '检查回报或症状变化及时复诊。',
  historyOfPresentIllness: '患者自述近期出现上述不适，生命体征平稳。',
  menstrualHistory: '患者自述既往月经规律或已绝经。',
  obstetricHistory: '患者自述既往婚育史无特殊。',
  physicalExamination: '神志清楚，查体合作，心肺腹未见明显急性体征。',
  priorMedicalHistory: '既往病史如病例记录所示。',
}

export function stubOutpatientQualityChatPayload(input: {
  schemaName: string
  userPayload: unknown
}): unknown | undefined {
  if (
    input.schemaName !== 'clinical_document_quality'
    && input.schemaName !== 'clinical_document_quality_verification'
  ) {
    return undefined
  }
  const payload = z.object({
    agentFacts: z.array(z.object({ id: z.string() })),
    issues: z.array(z.unknown()).optional(),
  }).parse(input.userPayload)
  return {
    agentFactChecks: payload.agentFacts.map(fact => ({ id: fact.id, supported: true })),
    issues: input.schemaName === 'clinical_document_quality_verification'
      ? (payload.issues ?? []).map((_, index) => ({ index, supported: true }))
      : [],
  }
}

async function readDoctorCase(page: Page, origin: string, caseId: string): Promise<DoctorCaseDetail> {
  const response = await page.request.get(`${origin}/api/his/v1/doctor/cases/${caseId}`)
  expect(response.status(), await response.text()).toBe(200)
  return doctorCaseDetailSchema.parse(await response.json())
}

export async function signInitialOutpatientRecordByApi(
  page: Page,
  origin: string,
  caseId: string,
  overrides: Partial<ClinicalDocumentContent> = {},
): Promise<DoctorCaseDetail> {
  const detail = await readDoctorCase(page, origin, caseId)
  if ((detail.clinicalDocument?.signed.length ?? 0) > 0) {
    return detail
  }
  const encounterId = detail.encounter.id
  const expectedVersions = { [`Encounter/${encounterId}`]: detail.encounter.versionId }
  const existingDraft = detail.clinicalDocument?.draft
  const pickField = (field: keyof ClinicalDocumentContent): string => {
    const override = overrides[field]
    if (override !== undefined) return override
    const existing = existingDraft?.[field]
    if (existing !== undefined && existing.trim().length >= 2) return existing
    return defaultE2eOutpatientGateDocument[field] ?? ''
  }
  const document: ClinicalDocumentContent = {
    allergyHistory: pickField('allergyHistory'),
    assessment: pickField('assessment'),
    auxiliaryExamination: pickField('auxiliaryExamination'),
    chiefComplaint: pickField('chiefComplaint'),
    disposition: pickField('disposition'),
    familyHistory: pickField('familyHistory'),
    followUp: pickField('followUp'),
    historyOfPresentIllness: pickField('historyOfPresentIllness'),
    menstrualHistory: pickField('menstrualHistory'),
    obstetricHistory: pickField('obstetricHistory'),
    physicalExamination: pickField('physicalExamination'),
    priorMedicalHistory: pickField('priorMedicalHistory'),
  }
  const roleHeader = await currentRoleHeader(page, origin)
  const draftResponse = await page.request.fetch(
    `${origin}/api/his/v1/encounters/${encounterId}/clinical-document/draft`,
    {
      data: {
        expectedVersions,
        input: {
          document,
          expectedDraftVersion: existingDraft?.version ?? 0,
        },
      },
      headers: { 'idempotency-key': randomUUID(), origin, ...roleHeader },
      method: 'PUT',
    },
  )
  expect(draftResponse.status(), await draftResponse.text()).toBe(200)
  const draft = clinicalDocumentDraftResponseSchema.parse(await draftResponse.json()).data

  const previewResponse = await page.request.fetch(
    `${origin}/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`,
    {
      data: {
        expectedVersions,
        input: { expectedDraftVersion: draft.draftVersion },
      },
      headers: { 'idempotency-key': randomUUID(), origin, ...roleHeader },
      method: 'POST',
    },
  )
  expect(previewResponse.status(), await previewResponse.text()).toBe(200)
  const preview = clinicalDocumentSignPreviewResponseSchema.parse(await previewResponse.json()).data

  const signResponse = await page.request.fetch(
    `${origin}/api/his/v1/encounters/${encounterId}/clinical-document/actions/sign`,
    {
      data: {
        expectedVersions,
        input: { commitToken: preview.commitToken, previewId: preview.previewId },
      },
      headers: { 'idempotency-key': randomUUID(), origin, ...roleHeader },
      method: 'POST',
    },
  )
  expect(signResponse.status(), await signResponse.text()).toBe(200)
  clinicalDocumentSignResponseSchema.parse(await signResponse.json())
  return readDoctorCase(page, origin, caseId)
}

export async function confirmPrimaryOutpatientDiagnosisByApi(
  page: Page,
  origin: string,
  caseId: string,
  diagnosisCatalogItemId?: string,
): Promise<DoctorCaseDetail> {
  const detail = await readDoctorCase(page, origin, caseId)
  if (detail.diagnosis?.confirmation?.entries.some(entry => entry.role === 'primary')) {
    return detail
  }
  let resolvedId = diagnosisCatalogItemId
  if (resolvedId === undefined) {
    const catalogResponse = await page.request.get(`${origin}/api/his/v1/catalogs/clinical`)
    expect(catalogResponse.status(), await catalogResponse.text()).toBe(200)
    const catalog = clinicalCatalogSchema.parse(await catalogResponse.json())
    resolvedId = catalog.diagnoses[0]?.id
  }
  if (resolvedId === undefined) {
    throw new Error('Expected at least one diagnosis item in the outpatient clinical catalog')
  }
  const encounterId = detail.encounter.id
  const expectedVersions = { [`Encounter/${encounterId}`]: detail.encounter.versionId }
  const roleHeader = await currentRoleHeader(page, origin)
  const draftResponse = await page.request.fetch(
    `${origin}/api/his/v1/encounters/${encounterId}/diagnosis/draft`,
    {
      data: {
        expectedVersions,
        input: {
          entries: [{ catalogItemId: resolvedId, role: 'primary' }],
          expectedDraftVersion: detail.diagnosis?.draftVersion ?? 0,
        },
      },
      headers: { 'idempotency-key': randomUUID(), origin, ...roleHeader },
      method: 'PUT',
    },
  )
  expect(draftResponse.status(), await draftResponse.text()).toBe(200)
  const draft = diagnosisDraftResponseSchema.parse(await draftResponse.json()).data

  const confirmResponse = await page.request.fetch(
    `${origin}/api/his/v1/encounters/${encounterId}/diagnosis/actions/confirm`,
    {
      data: {
        expectedVersions,
        input: { expectedDraftVersion: draft.draftVersion },
      },
      headers: { 'idempotency-key': randomUUID(), origin, ...roleHeader },
      method: 'POST',
    },
  )
  expect(confirmResponse.status(), await confirmResponse.text()).toBe(200)
  confirmDiagnosisResponseSchema.parse(await confirmResponse.json())
  return readDoctorCase(page, origin, caseId)
}

async function reloadAndSelectInProgressCase(
  page: Page,
  origin: string,
  caseId: string,
  patientName: string,
): Promise<void> {
  const queueResponse = await page.request.get(`${origin}/api/his/v1/doctor/queue`)
  expect(queueResponse.status(), await queueResponse.text()).toBe(200)
  const queue = doctorQueueSchema.parse(await queueResponse.json())
  const firstInProgress = queue.items.find(
    item => item.status === 'first-visit' || item.status === 'revisit-draft',
  )
  await page.reload()
  await expect(page.locator('[data-agent-section]').first()).toBeAttached()
  const currentPatient = page.getByRole('region', { name: '当前患者' })
  if (firstInProgress?.caseId === caseId) {
    await expect(currentPatient.getByRole('heading', { name: patientName, exact: true })).toBeVisible()
    return
  }
  await expect(currentPatient).toBeVisible()
  const expandOverlay = page.getByRole('button', { name: '展开队列', exact: true })
  const expandRail = page.getByRole('button', { name: /^候诊队列 ·/ })
  if (await expandOverlay.isVisible()) {
    await openQueue(page)
  } else if (await expandRail.isVisible()) {
    await expandRail.click()
  }
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: `选择病例 ${patientName}`, exact: true }).click()
  if (await expandOverlay.isVisible() && (await expandOverlay.getAttribute('aria-expanded')) === 'true') {
    await closeQueue(page)
  }
  await expect(currentPatient.getByRole('heading', { name: patientName, exact: true })).toBeVisible()
}

export async function signInitialOutpatientRecordAndRefresh(
  page: Page,
  origin: string,
  caseId: string,
  overrides: Partial<ClinicalDocumentContent> = {},
): Promise<DoctorCaseDetail> {
  const detail = await signInitialOutpatientRecordByApi(page, origin, caseId, overrides)
  await reloadAndSelectInProgressCase(page, origin, detail.caseId, detail.patient.name)
  return detail
}

export async function satisfyOutpatientOrderPrerequisitesAndRefresh(
  page: Page,
  origin: string,
  caseId: string,
  options: {
    diagnosisCatalogItemId?: string
    documentOverrides?: Partial<ClinicalDocumentContent>
  } = {},
): Promise<DoctorCaseDetail> {
  await signInitialOutpatientRecordByApi(page, origin, caseId, options.documentOverrides)
  const detail = await confirmPrimaryOutpatientDiagnosisByApi(page, origin, caseId, options.diagnosisCatalogItemId)
  await reloadAndSelectInProgressCase(page, origin, detail.caseId, detail.patient.name)
  return detail
}

export async function satisfyActiveInProgressOutpatientOrderPrerequisitesAndRefresh(
  page: Page,
  origin: string,
): Promise<DoctorCaseDetail> {
  const queueResponse = await page.request.get(`${origin}/api/his/v1/doctor/queue`)
  expect(queueResponse.status(), await queueResponse.text()).toBe(200)
  const queue = doctorQueueSchema.parse(await queueResponse.json())
  const active = queue.items.find(item => item.status === 'first-visit' || item.status === 'revisit-draft')
  if (active === undefined) {
    throw new Error('Expected an in-progress outpatient case in the doctor queue')
  }
  return satisfyOutpatientOrderPrerequisitesAndRefresh(page, origin, active.caseId)
}

export async function signChangesetInWorkspace(
  page: Page,
  options: {
    readonly expectedReviewCount?: number
    readonly expectedReportRevision?: number
    readonly expectedGroups?: number | undefined
    readonly onlyGroupLabels?: readonly string[] | undefined
    readonly expectedMedication?: string | RegExp
    readonly overrideReasonLabel?: string | undefined
    readonly overrideNote?: string | undefined
    readonly expectSuccess?: boolean | undefined
  } = {},
): Promise<PlaywrightResponse> {
  const bar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(bar).toBeVisible()

  if (options.onlyGroupLabels !== undefined && options.onlyGroupLabels.length > 0) {
    const selectToggle = bar.locator('[data-changeset-scope-trigger="true"]')
    if (await selectToggle.isVisible()) {
      await selectToggle.click()
      const selector = page.locator('[data-changeset-group-selector="true"]')
      await expect(selector).toBeVisible()
      const checkboxes = selector.getByRole('checkbox')
      const count = await checkboxes.count()
      for (let i = 0; i < count; i += 1) {
        const cb = checkboxes.nth(i)
        const label = await cb.getAttribute('aria-label')
        const shouldCheck = label !== null && options.onlyGroupLabels.includes(label)
        const checked = (await cb.getAttribute('aria-checked')) === 'true'
        if (checked !== shouldCheck) {
          await cb.click()
        }
      }
      await page.keyboard.press('Escape')
    }
  }

  const trigger = bar.getByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ )/ })
  const summaryDialog = page.getByRole('alertdialog', { name: '签署前核对' })
  const stalePreviewAlert = bar.getByRole('alert').filter({ hasText: '预演快照已变化' })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(trigger).toBeEnabled()
    const previewResponsePromise = page.waitForResponse(
      response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/preview-sign',
    )
    await trigger.click()
    await previewResponsePromise
    await expect(summaryDialog.or(stalePreviewAlert)).toBeVisible()
    if (await summaryDialog.isVisible()) break
  }
  await expect(summaryDialog).toBeVisible()
  if (options.expectedGroups !== undefined) {
    await expect(summaryDialog.locator('[data-preview-group-id]')).toHaveCount(options.expectedGroups)
  }
  if (options.expectedMedication) {
    await expect(summaryDialog.getByText(options.expectedMedication)).toBeVisible()
  }

  const signResponsePromise = page.waitForResponse(
    response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign',
  )
  if (options.overrideReasonLabel !== undefined) {
    await summaryDialog.getByRole('combobox', { name: '临床放行原因', exact: true }).click()
    await page.getByRole('option', { name: options.overrideReasonLabel, exact: true }).click()
  }
  if (options.overrideNote !== undefined) {
    await summaryDialog.getByLabel('临床放行说明', { exact: true }).fill(options.overrideNote)
  }
  if (options.expectedReviewCount) {
    await expect(summaryDialog.getByText(new RegExp(`第 ${options.expectedReportRevision ?? 1} 版$`))).toHaveCount(options.expectedReviewCount)
  }
  const confirmButton = summaryDialog.getByRole('button', { name: options.expectedReviewCount
    ? new RegExp(`^复核 ${options.expectedReviewCount} 份报告并签`) : /^签(?:发|署)/ })
  await expect(confirmButton).toBeEnabled()
  await confirmButton.click()
  const response = await signResponsePromise
  if (options.expectSuccess !== false) {
    expect(response.status(), await response.text()).toBe(200)
    await expect(summaryDialog).toHaveCount(0)
  }
  return response
}

export async function extractIssuedInvestigationRequestIds(
  signResponse: PlaywrightResponse,
  investigationKind: 'laboratory' | 'examination' | 'imaging' | 'pathology',
): Promise<string[]> {
  const parsed = signClinicalChangesetResponseSchema.parse(await signResponse.json())
  const ids: string[] = []
  for (const outcome of parsed.data.groups) {
    if (outcome.groupKind !== 'investigation-batch' || outcome.investigationKind !== investigationKind) continue
    const receiptData = outcome.receipt?.data
    const requests = receiptData !== null && typeof receiptData === 'object' && !Array.isArray(receiptData)
      ? (receiptData as Record<string, unknown>).requests
      : outcome.receipt?.requests
    if (!Array.isArray(requests)) continue
    for (const item of requests) {
      if (item !== null && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string') {
        ids.push((item as Record<string, unknown>).id as string)
      }
    }
  }
  return ids
}

export async function signInitialOutpatientRecordInWorkspace(
  page: Page,
  overrides: Partial<ClinicalDocumentContent> = {},
): Promise<void> {
  await openWorkspaceTab(page, '病历')
  const requiredFields: ReadonlyArray<readonly [string, keyof ClinicalDocumentContent]> = [
    ['主诉', 'chiefComplaint'],
    ['现病史', 'historyOfPresentIllness'],
    ['体格检查', 'physicalExamination'],
    ['评估', 'assessment'],
    ['处置', 'disposition'],
    ['随访', 'followUp'],
  ]
  for (const [label, field] of requiredFields) {
    const input = page.getByLabel(label, { exact: true })
    const override = overrides[field]
    if (override !== undefined) {
      await input.fill(override)
      continue
    }
    if ((await input.inputValue()).trim().length < 2) {
      await input.fill(defaultE2eOutpatientGateDocument[field] ?? '')
    }
  }
  await page.getByLabel('随访', { exact: true }).blur()
  await signChangesetInWorkspace(page, { onlyGroupLabels: ['门诊病历'] })
}
