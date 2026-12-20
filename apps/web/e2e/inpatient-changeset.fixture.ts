import { sessionContextSchema } from '@clinmesh/contracts/his'
import type { startBrowserServer } from '../../server/tests/browser-server.ts'
import { randomUUID } from 'node:crypto'
import type { APIResponse, Page } from '@playwright/test'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema, type EditGroupInput } from '@clinmesh/contracts/clinical-proposal'
import { expect } from './fixtures.ts'

export async function issueClinicalAssistGrant(
  server: Awaited<ReturnType<typeof startBrowserServer>>,
  account: 'doctor' | 'inpatient-doctor' = 'doctor',
): Promise<string> {
  const adminSignIn = await server.runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server.origin },
    body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: server.password }),
  })
  expect(adminSignIn.status).toBe(200)
  const adminCookie = adminSignIn.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(adminCookie).not.toBe('')

  const doctorSignIn = await server.runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server.origin },
    body: JSON.stringify({ email: `${account}@demo.clinmesh.local`, password: server.password }),
  })
  expect(doctorSignIn.status).toBe(200)
  const doctorCookie = doctorSignIn.headers.get('set-cookie')?.split(';')[0] ?? ''
  const doctorContextRes = await server.runtime.app.request('/api/auth/context', {
    headers: { cookie: doctorCookie },
  })
  expect(doctorContextRes.status).toBe(200)
  const { practitionerRoleId } = sessionContextSchema.parse(await doctorContextRes.json()).actor
  expect(practitionerRoleId).toBeTruthy()
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: server.origin,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await server.runtime.identity.createAgentClient(
    adminHeaders,
    { name: `e2e-clinical-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await server.runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: ['clinical-changeset.propose', 'clinical-changeset.read'],
      practitionerRoleId: practitionerRoleId!,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return grant.token
}

export async function reviewInpatientChangeset(page: Page, expectedGroups?: number) {
  const bar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(bar).toBeVisible()
  const sign = bar.getByRole('button', { name: expectedGroups === undefined ? /^签批 \(\d+\)$/ : `签批 (${expectedGroups})`, exact: expectedGroups !== undefined })
  await sign.click()
  const summary = page.getByRole('alertdialog', { name: /^签批确认（/ })
  const inline = bar.getByRole('button', { name: '确认签批', exact: true })
  await expect(inline.or(summary)).toBeVisible()
  const confirm = (await summary.isVisible() ? summary : bar).getByRole('button', { name: '确认签批', exact: true })
  return { bar, summary, confirm }
}

export async function signInpatientChangeset(page: Page, expectedGroups?: number) {
  const { bar, summary, confirm } = await reviewInpatientChangeset(page, expectedGroups)
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(summary).toHaveCount(0)
  await expect(bar.getByRole('button', { name: '签批中…', exact: true })).toHaveCount(0)
  await expect(bar.getByRole('button', { name: '确认签批', exact: true })).toHaveCount(0)
  await expect(bar.getByRole('alert')).toHaveCount(0)
  await expect(bar.getByRole('button', { name: /^签批 \(\d+\)$/ })).toHaveCount(0)
}

export async function finishInpatientDraftSelection(page: Page, expectedGroups?: number) {
  const composer = page.getByRole('dialog', { name: /^(开立医嘱|开立住院检查)$/ })
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect(composer).toHaveCount(0)
  await signInpatientChangeset(page, expectedGroups)
}

export async function signInpatientFixtureDraft(api: { get(path: string): Promise<APIResponse>; post(path: string, input: unknown): Promise<APIResponse> }, admissionId: string, edit: EditGroupInput) {
  const read = await api.get(`/api/his/v1/clinical-changesets?${new URLSearchParams({ subjectKind: 'inpatient', subjectId: admissionId })}`)
  expect(read.status(), await read.text()).toBe(200)
  const before = readClinicalChangesetResponseSchema.parse(await read.json()).changeset
  const edited = await api.post('/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'inpatient', subjectId: admissionId, expectedRev: before?.rev ?? 0, edits: [{ ...edit, groupId: edit.groupId ?? randomUUID() }] })
  expect(edited.status(), await edited.text()).toBe(200)
  const changeset = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const groupId = changeset.groups.find(group => group.status === 'draft' && group.groupKind === edit.groupKind && !before?.groups.some(prior => prior.groupId === group.groupId))?.groupId
  expect(groupId).toBeDefined()
  const previewed = await api.post('/api/his/v1/clinical-changesets/actions/preview-sign', { subjectKind: 'inpatient', subjectId: admissionId, expectedRev: changeset.rev, selectedGroupIds: [groupId!] })
  expect(previewed.status(), await previewed.text()).toBe(200)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewed.json())
  expect(preview.canSign).toBe(true)
  const signed = await api.post('/api/his/v1/clinical-changesets/actions/sign', { subjectKind: 'inpatient', subjectId: admissionId, expectedRev: preview.rev, selectedGroupIds: preview.selectedGroupIds, previewDigest: preview.payloadDigest, expectedVersions: preview.expectedVersions })
  expect(signed.status(), await signed.text()).toBe(200)
  const result = signClinicalChangesetResponseSchema.parse(await signed.json()).data
  expect(result.outcome).toBe('committed')
  expect(result.groups).toHaveLength(1)
  return result
}
