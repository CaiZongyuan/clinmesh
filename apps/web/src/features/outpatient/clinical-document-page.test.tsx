// @vitest-environment jsdom
import { AdviceSlot } from '../../shell/advice-slot.tsx'
import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor, within } from '@testing-library/react'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactElement } from 'react'
import userEvent from '@testing-library/user-event'
import type { ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { checkClinicalDocumentQualityRequestSchema, clinicalDocumentQualityControlStateSchema, type ClinicalDocumentQualityControlState } from '@clinmesh/contracts/his'
import { afterEach, expect, it, vi } from 'vitest'
import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import { ClinicalDocumentPage, resolveVisibleClinicalNoteChiefComplaint, type ClinicalDocumentPageActions } from './clinical-document-page.tsx'
import { hasLeadingVitalsText, printPaperElement, resolvePaperPhysicalExamDisplay } from './clinical-document-paper.tsx'
import { useEncounterReviewStore } from './encounter-review-store.ts'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

const clients: QueryClient[] = []
function render(element: ReactElement, options?: { initialChangeset?: ClinicalChangesetView | null; recorder?: { current: OutpatientChangesetTestRecorder | null } }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={client}>
      <OutpatientTestChangesetProvider
        initialChangeset={options?.initialChangeset ?? null}
        recorder={options?.recorder}
        subjectId="synthetic-case"
      >
        {node}
      </OutpatientTestChangesetProvider>
    </QueryClientProvider>
  )
  const view = renderComponent(wrap(element))
  return { ...view, rerender: (next: ReactElement) => view.rerender(wrap(next)) }
}
afterEach(() => {
  cleanup()
  useEncounterReviewStore.getState().reset()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})
const content: ClinicalDocumentContent = {
  chiefComplaint: '头晕一周。', historyOfPresentIllness: '起立时明显。', priorMedicalHistory: '既往高血压。',
  familyHistory: '父亲患高血压。', allergyHistory: '无已知过敏。', physicalExamination: '查体正常。',
  menstrualHistory: '患者自述月经规律。', obstetricHistory: '患者自述从未妊娠。',
  auxiliaryExamination: '暂无检查。', assessment: '初步评估。', disposition: '门诊随访。', followUp: '加重及时就诊。',
}
const blankDocument: ClinicalDocumentContent = {
  chiefComplaint: '', historyOfPresentIllness: '', priorMedicalHistory: '', familyHistory: '',
  allergyHistory: '', menstrualHistory: '', obstetricHistory: '', physicalExamination: '',
  auxiliaryExamination: '', assessment: '', disposition: '', followUp: '',
}
const signed = (revisionNumber: number) => ({
  bundleId: `bundle-${revisionNumber}`, compositionId: `composition-${revisionNumber}`, compositionVersion: '1',
  content: { ...content, assessment: `第 ${revisionNumber} 版评估。` }, documentId: `document-${revisionNumber}`,
  provenanceId: `provenance-${revisionNumber}`, revisionNumber, signedAt: '2026-10-16T09:00:00+08:00',
  ...(revisionNumber > 1 ? { revisionReason: `第 ${revisionNumber} 次核对。` } : {}),
})
const detail: DoctorCaseDetail = {
  registrationNumber: null,
  allergies: [], caseId: 'synthetic-case', encounter: { id: 'encounter', status: 'completed', versionId: '1' },
  patient: { id: 'patient', identifier: 'SYNTHETIC', name: '合成患者', gender: 'female', birthDate: '1990-01-01', synthetic: true, versionId: '1' },
  presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1',
  clinicalDocument: { signed: [signed(2), signed(1), signed(3)] },
}
const inProgressDetail: DoctorCaseDetail = {
  ...detail,
  encounter: { id: 'encounter', status: 'in-progress', versionId: '1' },
}
function setup() {
  const actions: ClinicalDocumentPageActions = {
    prepareSign: { data: undefined, error: null, onReset: vi.fn(), onSubmit: vi.fn(), pending: false },
    revise: { error: null, onSubmit: vi.fn(), pending: false, success: false },
    sign: { error: null, onSubmit: vi.fn(), pending: false, success: false },
  }
  const props = { actions, allowRevision: true, detail, elementId: 'document', locale: 'zh-CN' as const,
    messages: getWorkspaceMessages('zh-CN'), onDocumentChange: vi.fn(), workingDocument: content }
  return { actions, props }
}

it('报告回传后提示对照勘误后的签署版本，复签后提示消失', () => {
  const { props } = setup()
  const before = { ...inProgressDetail, clinicalDocument: { signed: [signed(1), signed(2)], requiresReportUpdate: true } }
  const view = render(<ClinicalDocumentPage {...props} detail={before} workingDocument={signed(2).content} />)
  const missing = screen.getAllByRole('button', { name: /复签需更新/ })
  expect(missing).toHaveLength(3)
  missing[0]!.click()
  expect(document.activeElement).toBe(screen.getByLabelText('评估'))
  view.rerender(<ClinicalDocumentPage {...props} detail={before} />)
  expect(screen.getAllByRole('button', { name: /复签需更新/ })).toHaveLength(2)
  expect(screen.queryByRole('button', { name: '评估复签需更新' })).toBeNull()
  view.rerender(<ClinicalDocumentPage {...props} detail={inProgressDetail} />)
  expect(screen.queryAllByRole('button', { name: /复签需更新/ })).toHaveLength(0)
})

it('只有一个签署版本时不提供重复签署历史入口', () => {
  const { props } = setup()
  render(<ClinicalDocumentPage {...props} detail={{ ...detail, clinicalDocument: { signed: [signed(1)] } }} allowRevision={false} />)
  expect(screen.queryByRole('region', { name: '签署历史' })).toBeNull()
  expect(screen.getByText('第 1 版评估。')).toBeTruthy()
})

it('places revision first, sorts all signed versions newest first and keeps independent history review out of the form', async () => {
  const user = userEvent.setup()
  const { actions, props } = setup()
  render(<ClinicalDocumentPage {...props} />)
  const form = screen.getByRole('form', { name: '修订病历版本' })
  const history = screen.getByRole('region', { name: '签署历史' })
  expect(form.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  const entries = within(history).getAllByRole('listitem')
  expect(entries.map(entry => entry.querySelector('summary')?.textContent)).toEqual([
    expect.stringContaining('第 3 次签署'), expect.stringContaining('第 2 次签署'), expect.stringContaining('第 1 次签署'),
  ])
  expect(within(entries[0]!).getByText('当前生效')).toBeTruthy()
  expect(entries.every(entry => !entry.querySelector('details')!.open)).toBe(true)
  const assessment = within(form).getByLabelText<HTMLTextAreaElement>('评估')
  expect(assessment.value).toBe('第 3 版评估。')
  await user.clear(assessment)
  await user.type(assessment, '尚未提交的新评估。')
  await user.type(within(form).getByLabelText('修订原因'), '待核对原因。')
  await user.click(entries[2]!.querySelector('summary')!)
  await user.click(entries[0]!.querySelector('summary')!)
  expect(entries[2]!.querySelector('details')!.open).toBe(true)
  expect(entries[0]!.querySelector('details')!.open).toBe(true)
  expect(assessment.value).toBe('尚未提交的新评估。')
  expect(within(form).getByLabelText<HTMLTextAreaElement>('修订原因').value).toBe('待核对原因。')
  expect(actions.revise.onSubmit).not.toHaveBeenCalled()
  expect(actions.prepareSign.onSubmit).not.toHaveBeenCalled()
  await user.click(within(form).getByRole('button', { name: '提交病历修订' }))
  const dialog = screen.getByRole('alertdialog', { name: '确认提交病历修订' })
  await user.click(within(dialog).getByRole('button', { name: '确认提交修订' }))
  expect(actions.revise.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    compositionId: 'composition-3', document: expect.objectContaining({ assessment: '尚未提交的新评估。' }), reason: '待核对原因。',
  }))
})

it('preserves open history across data refreshes, collapses new versions and resets history when the case changes', async () => {
  const { props } = setup()
  const { rerender } = render(<ClinicalDocumentPage {...props} />)
  await userEvent.click(screen.getByText('第 1 次签署'))
  rerender(<ClinicalDocumentPage {...props} detail={{ ...detail, clinicalDocument: { signed: [signed(1), signed(2), signed(3), signed(4)] } }} />)
  const history = screen.getByRole('region', { name: '签署历史' })
  expect(history.querySelector('details')!.open).toBe(false)
  expect(screen.getByText('第 1 次签署').closest('details')!.open).toBe(true)
  expect(screen.getByRole('form', { name: '修订病历版本' }).querySelector('[name="assessment"]')).toHaveProperty('value', '第 4 版评估。')
  rerender(<ClinicalDocumentPage {...props} detail={{ ...detail, caseId: 'another-case' }} />)
  expect([...screen.getByRole('region', { name: '签署历史' }).querySelectorAll('details')].every(entry => !entry.open)).toBe(true)
})

function stubReadyQualityFetch() {
  let quality: ClinicalDocumentQualityControlState | undefined
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname
    if (path === '/api/his/v1/doctor/cases/synthetic-case/document-quality-control/actions/check') {
      const request = checkClinicalDocumentQualityRequestSchema.parse(JSON.parse(String(init?.body)))
      quality = clinicalDocumentQualityControlStateSchema.parse({ caseId: 'synthetic-case', encounterId: 'encounter',
        draftVersion: 0, clientId: request.input.clientId, clientRevision: request.input.clientRevision,
        documentFingerprint: 'a'.repeat(64), inputFingerprint: 'b'.repeat(64), generation: 1,
        stale: false, status: 'ready', issues: [], notices: [] })
      return Response.json({ data: quality, auditId: 'audit-quality', effects: [], requestId: 'request-quality', warnings: [] })
    }
    if (path === '/api/his/v1/doctor/cases/synthetic-case/document-quality-control' && quality !== undefined) return Response.json(quality)
    throw new Error(`Unexpected request: ${path}`)
  }))
}

it('allows read-only history review and keeps unsigned drafts free of empty history', async () => {
  stubReadyQualityFetch()
  const { props } = setup()
  const { rerender } = render(<ClinicalDocumentPage {...props} allowRevision={false} />)
  expect(screen.queryByRole('form')).toBeNull()
  await userEvent.click(screen.getByText('第 1 次签署'))
  expect(screen.getByText('第 1 次签署').closest('details')!.open).toBe(true)
  rerender(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} />)
  expect(screen.queryByRole('region', { name: '签署历史' })).toBeNull()
  expect(screen.getByRole('form', { name: '结构化病历' })).toBeTruthy()
})

it('病历按需独立展开家族史、月经史、孕产史，收起恢复焦点，修订仍保留成组展开', async () => {
  stubReadyQualityFetch()
  const user = userEvent.setup()
  const { actions, props } = setup()
  const blankReproductive: ClinicalDocumentContent = { ...content, familyHistory: '', menstrualHistory: '', obstetricHistory: '' }
  const maleDetail: DoctorCaseDetail = {
    ...inProgressDetail,
    patient: { ...detail.patient, gender: 'male' },
    clinicalHistory: {
      policyVersion: 'outpatient-history-v2',
      requiredFields: [],
      reason: 'non-female',
      showByDefault: false,
      visitKind: 'unknown',
      classificationEditable: false,
    },
    clinicalDocument: { signed: [] },
  }
  const { rerender } = render(<ClinicalDocumentPage {...props} detail={maleDetail} workingDocument={blankReproductive} />)
  const form = screen.getByRole('form', { name: '结构化病历' })
  expect(form.querySelectorAll('summary').length).toBe(0)
  for (const reason of ['non-female', 'under-ten'] as const) {
    rerender(<ClinicalDocumentPage {...props} detail={{ ...maleDetail, clinicalHistory: { ...maleDetail.clinicalHistory!, reason } }} workingDocument={blankReproductive} />)
    for (const label of ['月经史', '孕产史']) expect(within(form).queryByText(label)).toBeNull()
  }
  const applicable = { ...maleDetail, patient: { ...maleDetail.patient, gender: 'female' as const },
    clinicalHistory: { ...maleDetail.clinicalHistory!, reason: 'general-outpatient' as const } }
  rerender(<ClinicalDocumentPage {...props} detail={applicable} workingDocument={blankReproductive} />)
  expect(within(form).queryByText(/可留空|默认免填/)).toBeNull()
  expect(form.querySelector('[data-clinical-document-field="chiefComplaint"] [data-required-indicator]')?.textContent).toBe('*')
  expect(form.querySelector('[data-clinical-document-field="familyHistory"] [data-required-indicator]')).toBeNull()
  for (const field of ['disposition', 'followUp']) {
    expect(form.querySelector(`[data-clinical-document-field="${field}"] [data-required-indicator]`)).toBeNull()
  }
  expect(form.querySelector('[data-clinical-document-field="allergyHistory"] [data-required-indicator]')).toBeNull()
  for (const label of ['家族史', '月经史', '孕产史']) {
    const expand = within(form).getByRole('button', { name: label })
    expect(form.querySelector('[data-clinical-document-field="followUp"]')!.compareDocumentPosition(expand)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(within(form).queryByRole('textbox', { name: label })).toBeNull()
    await user.click(expand)
    const field = within(form).getByLabelText(label)
    expect(document.activeElement).toBe(field)
    expect(within(form).getAllByText(label)).toHaveLength(1)
    expect(field.closest('[data-clinical-document-field]')!.querySelectorAll('[data-required-indicator]')).toHaveLength(0)
    expect(field.closest('[hidden]')).toBeNull()
    if (label !== '家族史') expect(within(form).getByText(label).classList.contains('text-muted-foreground')).toBe(true)
    await user.click(within(form).getByRole('button', { name: '收起' + label }))
    expect(document.activeElement).toBe(within(form).getByRole('button', { name: label }))
  }
  expect(within(form).queryByText(/可留空|默认免填/)).toBeNull()
  rerender(<ClinicalDocumentPage {...props} detail={maleDetail} workingDocument={{ ...blankReproductive, menstrualHistory: '补充记录。' }} />)
  expect(screen.getByDisplayValue('补充记录。')).toBeTruthy()
  expect(within(form).queryByRole('button', { name: '收起月经史' })).toBeNull()

  const signedBlank = { ...signed(1), content: blankReproductive }
  rerender(<ClinicalDocumentPage {...props} detail={{ ...applicable, encounter: { ...detail.encounter, status: 'completed' }, clinicalDocument: { signed: [signedBlank] } }} workingDocument={blankReproductive} />)
  const revisionForm = screen.getByRole('form', { name: '修订病历版本' })
  expect(within(revisionForm).queryByText(/可留空|默认免填/)).toBeNull()
  expect(within(revisionForm).getByLabelText('修订原因').closest('[data-slot="field"]')!.querySelector('[data-required-indicator]')?.textContent).toBe('*')
  expect(within(revisionForm).getByLabelText('家族史').closest('[data-slot="field"]')!.querySelector('[data-required-indicator]')).toBeNull()
  const revisionDisclosure = revisionForm.querySelector('[data-reproductive-history-disclosure]')!
  expect(revisionDisclosure.getAttribute('data-reproductive-history-disclosure')).toBe('collapsed')
  expect(within(revisionForm).getByLabelText('过敏史').compareDocumentPosition(revisionDisclosure)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(revisionDisclosure.compareDocumentPosition(within(revisionForm).getByLabelText('体格检查'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  await user.type(within(revisionForm).getByLabelText('修订原因'), '折叠状态下核对。')
  await user.click(within(revisionForm).getByRole('button', { name: '提交病历修订' }))
  await user.click(within(screen.getByRole('alertdialog', { name: '确认提交病历修订' })).getByRole('button', { name: '确认提交修订' }))
  expect(actions.revise.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    document: expect.objectContaining({
      chiefComplaint: blankReproductive.chiefComplaint,
      menstrualHistory: '',
      obstetricHistory: '',
      followUp: blankReproductive.followUp,
    }),
    reason: '折叠状态下核对。',
  }))

  await user.click(within(revisionForm).getByRole('button', { name: /展开/ }))
  expect(within(revisionDisclosure as HTMLElement).getAllByText('月经史')).toHaveLength(1)
  await user.type(within(revisionForm).getByLabelText('孕产史'), '无特殊。')
  expect(within(revisionDisclosure as HTMLElement).queryByRole('button', { name: '收起' })).toBeNull()
  await user.clear(within(revisionForm).getByLabelText('修订原因'))
  await user.type(within(revisionForm).getByLabelText('修订原因'), '补充核对。')
  await user.click(within(revisionForm).getByRole('button', { name: '提交病历修订' }))
  const dialog = screen.getByRole('alertdialog', { name: '确认提交病历修订' })
  await user.click(within(dialog).getByRole('button', { name: '确认提交修订' }))
  expect(actions.revise.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
    document: expect.objectContaining({ menstrualHistory: '', obstetricHistory: '无特殊。' }),
    reason: '补充核对。',
  }))
})

function assistantNoteChangeset(): ClinicalChangesetView {
  return {
    changesetId: 'cs-synthetic-case',
    patientId: 'patient',
    subjectKind: 'outpatient',
    subjectId: 'synthetic-case',
    rev: 1,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-test',
    closedReason: null,
    createdAt: '2026-12-09T10:00:00+08:00',
    updatedAt: '2026-12-09T10:00:00+08:00',
    closedAt: null,
    groups: [{
      groupId: 'grp-note-1',
      groupKind: 'clinical-note',
      investigationKind: null,
      orderAction: null,
      stepNo: 1,
      createdSeq: 1,
      status: 'draft',
      payload: { chiefComplaint: '医生已写主诉。' },
      lockedFieldPaths: ['clinicalNote.chiefComplaint'],
      agentDrafts: [
        {
          draftId: 'd-fill-hpi',
          fieldPath: 'clinicalNote.presentIllness',
          kind: 'fill',
          value: '助手起草现病史。',
          turnId: 'turn-1',
          proposedByActorId: 'assistant-1',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-12-09T10:00:00+08:00',
          sourceReferences: [],
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
        },
        {
          draftId: 'd-suggest-cc',
          fieldPath: 'clinicalNote.chiefComplaint',
          kind: 'suggestion',
          value: '补充主诉建议：发热伴咳嗽 2 天。',
          turnId: 'turn-1',
          proposedByActorId: 'assistant-1',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-12-09T10:00:00+08:00',
          sourceReferences: [],
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
        },
        {
          draftId: 'd-blocked-pe',
          fieldPath: 'clinicalNote.physicalExamination',
          kind: 'fill',
          value: '未经允许的体格检查代填。',
          turnId: 'turn-1',
          proposedByActorId: 'assistant-1',
          proposedByPractitionerRoleId: null,
          proposedAt: '2026-12-09T10:00:00+08:00',
          sourceReferences: [],
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck: { status: 'passed', cdsEvaluated: false, checkedAt: '2026-08-24T09:00:00+08:00', issues: [] },
        },
      ],
      executionBinding: 'internal-command',
      executionIdempotencyKey: null,
      attemptActorId: null,
      attemptPractitionerRoleId: null,
      leaseVersion: 0,
      reconciliationState: null,
      supersededByGroupId: null,
      directiveReceipt: null,
      error: null,
      downstreamStatus: null,
      downstreamSource: null,
      downstreamReason: null,
      returnResolution: null,
      createdAt: '2026-12-09T10:00:00+08:00',
      updatedAt: '2026-12-09T10:00:00+08:00',
    }],
  }
}

it('切换病例后忽略前一病例迟到的过期拒绝', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const page = (caseId: string) => <ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, caseId, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />
  const { rerender } = render(page('synthetic-case'), { initialChangeset: assistantNoteChangeset(), recorder })
  let release!: (response: Response) => void
  recorder.current!.failNextEdit(new Promise(resolve => { release = resolve }))
  fireEvent.change(screen.getByLabelText('现病史'), { target: { value: '上个病例修改' } })
  await waitFor(() => expect(recorder.current!.edits).toHaveLength(1))
  rerender(page('another-case'))
  await act(async () => {
    release(Response.json({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对', details: { draftId: 'd-fill-hpi' },
    } }, { status: 409 }))
  })
  expect(screen.queryByRole('button', { name: '核对后重试保存' })).toBeNull()
  expect(screen.queryByDisplayValue('上个病例修改')).toBeNull()
})

it('病历核对后重试只确认被拒的现病史并保留在途修改', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset: assistantNoteChangeset(), recorder })
  let release!: (response: Response) => void
  recorder.current!.failNextEdit(new Promise(resolve => { release = resolve }))
  const input = screen.getByLabelText('现病史')
  fireEvent.change(input, { target: { value: '医生修改' } })
  await waitFor(() => expect(recorder.current!.edits).toHaveLength(1))
  fireEvent.change(input, { target: { value: '医生继续修改' } })
  release(Response.json({ error: {
    code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对', details: { draftId: 'd-fill-hpi' },
  } }, { status: 409 }))
  expect(await screen.findByText('原稿 · 助手起草现病史。')).toBeTruthy()
  await userEvent.click(await screen.findByRole('button', { name: '核对后重试保存' }))
  await waitFor(() => expect(recorder.current!.edits[1]?.[0]?.operations).toContainEqual({
    kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生继续修改', adoptedFromDraftId: 'd-fill-hpi', confirmStale: true,
  }))
  expect(input).toHaveProperty('value', '医生继续修改')
})

it('两项预填都过期时每次只确认提示中的单项', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const initial = assistantNoteChangeset(), group = initial.groups[0]!
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { recorder, initialChangeset: { ...initial, groups: [{ ...group, payload: {}, lockedFieldPaths: [],
      agentDrafts: group.agentDrafts.slice(0, 2).map(entry => ({ ...entry, kind: 'fill' })),
    }] } })
  const reject = (draftId: string) => recorder.current!.failNextEdit(Response.json({ error: {
    code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对', details: { draftId },
  } }, { status: 409 }))
  reject('d-fill-hpi')
  fireEvent.change(screen.getByLabelText('现病史'), { target: { value: '病史修改' } })
  await screen.findByText('现病史 · 病史修改')
  fireEvent.change(screen.getByLabelText('主诉'), { target: { value: '主诉修改' } })
  reject('d-suggest-cc')
  await userEvent.click(screen.getByRole('button', { name: '核对后重试保存' }))
  await screen.findByText('主诉 · 主诉修改')
  const history = { kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '病史修改', adoptedFromDraftId: 'd-fill-hpi', confirmStale: true }
  const complaint = { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '主诉修改', adoptedFromDraftId: 'd-suggest-cc' }
  expect(recorder.current!.edits[1]?.[0]?.operations).toEqual([history, complaint])
  await userEvent.click(screen.getByRole('button', { name: '核对后重试保存' }))
  await waitFor(() => expect(recorder.current!.edits[2]?.[0]?.operations).toEqual([history, { ...complaint, confirmStale: true }]))
})

it('病历预填修改过期被拒后可核对并追加', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const initialChangeset = assistantNoteChangeset()
  initialChangeset.groups[0]!.agentDrafts.find(entry => entry.draftId === 'd-fill-hpi')!.stale = true
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset, recorder })
  recorder.current!.failNextEdit(Response.json({ error: {
    code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对',
  } }, { status: 409 }))
  fireEvent.change(screen.getByLabelText('现病史'), { target: { value: '医生修改' } })
  await screen.findByRole('button', { name: '核对后重试保存' })
  expect(recorder.current!.edits[0]?.[0]?.operations).toEqual([{
    kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生修改', adoptedFromDraftId: 'd-fill-hpi',
  }])
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness').querySelector('ins')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '核对并追加' }))
  await waitFor(() => expect(recorder.current!.edits[1]?.[0]?.operations).toEqual([{
    kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '医生修改\n助手起草现病史。',
    adoptedFromDraftId: 'd-fill-hpi', confirmStale: true,
  }]))
})

function dictatedNoteSuggestion() {
  const initial = assistantNoteChangeset()
  const suggestion = initial.groups.find(item => item.groupKind === 'clinical-note')!.agentDrafts.find(item => item.draftId === 'd-suggest-cc')!
  suggestion.fieldPath = 'clinicalNote.physicalExamination'
  suggestion.value = '听诊未见异常。'
  initial.groups[0]!.payload.physicalExamination = '已查体。'
  suggestion.reportedFactReferences = [{ factId: 'fact-ambient-1', sourceReference: 'AmbientScribeSegment/amb-session-1:1', sourceVersion: 'amb-stream-1' }]
  suggestion.ambientSource = {
    sessionId: 'amb-session-1', streamId: 'amb-stream-1', seq: 1, text: String(suggestion.value),
    finalized: true, examLane: true, startMs: 100, endMs: 2200,
  }
  return initial
}

it('听写首次追加被拒后核对并追加仅拼接一次', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset: dictatedNoteSuggestion(), recorder })
  const trigger = () => screen.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination')
  expect(trigger().querySelector('ins')).toBeTruthy()
  recorder.current!.getChangeset()!.groups[0]!.agentDrafts.find(entry => entry.draftId === 'd-suggest-cc')!.stale = true
  recorder.current!.failNextEdit(Response.json({ error: {
    code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对',
  } }, { status: 409 }))
  await userEvent.click(screen.getByRole('button', { name: '追加' }))
  await screen.findByRole('button', { name: '核对后重试保存' })
  const operation = { kind: 'set', fieldPath: 'clinicalNote.physicalExamination', value: '已查体。\n听诊未见异常。', adoptedFromDraftId: 'd-suggest-cc' }
  expect(recorder.current!.edits[0]?.[0]?.operations).toEqual([operation])
  expect(trigger().querySelector('ins')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '核对并追加' }))
  expect(recorder.current!.edits[1]?.[0]?.operations).toEqual([{ ...operation, confirmStale: true }])
})

it('过期补充建议须本人核对并追加，写入单条确认', async () => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const initialChangeset = assistantNoteChangeset()
  initialChangeset.groups[0]!.agentDrafts.find(entry => entry.draftId === 'd-suggest-cc')!.stale = true
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset, recorder })
  const action = '核对并追加'
  expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: action, action: 'press' }] })).result.ok).toBe(false)
  expect(recorder.current!.edits).toEqual([])
  await userEvent.click(screen.getByRole('button', { name: action }))
  expect(recorder.current!.edits[0]?.[0]?.operations).toEqual([{
    kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: '医生已写主诉。\n补充主诉建议：发热伴咳嗽 2 天。',
    adoptedFromDraftId: 'd-suggest-cc', confirmStale: true,
  }])
})

it.each(['替换', '追加', '保留', '撤销本轮', '忽略', '采纳', '全部采纳'] as const)('真实病历草稿的%s由本人操作，助手不能写入或丢弃', async action => {
  const { props } = setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset: action === '追加' ? dictatedNoteSuggestion() : assistantNoteChangeset(), recorder })
  if (action === '追加') {
    expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination').textContent).toContain('听诊未见异常。')
    expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '听写', action: 'press' }] })).result.ok).toBe(true)
    expect(screen.getByRole('dialog').textContent).toContain('听诊未见异常。')
    await userEvent.keyboard('{Escape}')
  }
  if (action === '撤销本轮') await userEvent.click(screen.getByRole('button', { name: '病历更多操作' }))
  const button = screen.getByRole('button', { name: action === '全部采纳' ? '全部采纳 1' : action })
  const before = structuredClone(recorder.current!.getChangeset())
  const result = await clinmeshUiAgentBridge.act({ steps: [{ ref: action === '全部采纳' ? '全部采纳 1' : action, action: 'press' }] })
  expect(result.result.ok).toBe(false)
  expect(recorder.current!.edits).toEqual([])
  expect(recorder.current!.adoptions).toEqual([])
  expect(recorder.current!.dismissals).toEqual([])
  expect(recorder.current!.getChangeset()).toEqual(before)
  expect(button.getAttribute('data-agent-highlight')).toBe('true')
  await userEvent.click(button)
  if (action === '采纳' || action === '全部采纳') {
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups.find(group => group.groupKind === 'clinical-note')?.payload.presentIllness).toBe('助手起草现病史。'))
    expect(recorder.current!.dismissals).toEqual([])
  } else if (action === '替换' || action === '追加') {
    const expected = action === '追加' ? '已查体。\n听诊未见异常。' : '补充主诉建议：发热伴咳嗽 2 天。'
    await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload[action === '追加' ? 'physicalExamination' : 'chiefComplaint']).toBe(expected))
    expect(recorder.current!.edits).toHaveLength(1)
    expect(recorder.current!.edits[0]).toMatchObject([{ groupId: 'grp-note-1', operations: [{ adoptedFromDraftId: 'd-suggest-cc' }] }])
    expect(recorder.current!.dismissals).toEqual([])
  } else {
    await waitFor(() => expect(recorder.current!.dismissals).toEqual([action === '撤销本轮'
      ? { mode: 'turn', turnId: 'turn-1' }
      : { mode: 'entries', groupId: 'grp-note-1', draftIds: [action === '保留' ? 'd-suggest-cc' : 'd-fill-hpi'] }]))
    expect(recorder.current!.edits).toEqual([])
  }
})

it('editing one fill leaves the other unadopted and dismissing it restores blank text', async () => {
  const { props } = setup()
  const initial = assistantNoteChangeset()
  const group = initial.groups[0]!
  const user = userEvent.setup()
  function WorkingRecord() {
    const [document, setDocument] = useState(blankDocument)
    return <ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={document} onDocumentChange={setDocument} />
  }
  render(<WorkingRecord />, { initialChangeset: { ...initial, groups: [{ ...group, payload: {}, lockedFieldPaths: [],
    agentDrafts: group.agentDrafts.slice(0, 2).map(entry => ({ ...entry, kind: 'fill' })),
  }] } })
  const history = screen.getByLabelText('现病史') as HTMLTextAreaElement
  expect(history.value).toBe('助手起草现病史。')
  await user.type(screen.getByLabelText('主诉'), '医生补充')
  expect(history.closest('[data-changeset-field]')?.getAttribute('data-changeset-draft-mode')).toBe('fill')
  await user.click(within(history.closest<HTMLElement>('[data-changeset-field]')!).getByRole('button', { name: '忽略' }))
  await waitFor(() => expect(history.value).toBe(''))
})

it('修改预填保存失败后清空重写，重试只保存医生手写内容', async () => {
  const { props } = setup(), user = userEvent.setup(), recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />,
    { initialChangeset: assistantNoteChangeset(), recorder })
  recorder.current!.failNextEdit(Response.json({ error: { code: 'SAVE_FAILED', message: '保存失败' } }, { status: 503 }))
  const history = screen.getByLabelText('现病史')
  await user.type(history, '补')
  const retry = await screen.findByRole('button', { name: '重试保存' })
  expect(recorder.current!.edits[0]).toMatchObject([{ operations: [{ adoptedFromDraftId: 'd-fill-hpi' }] }])
  await user.clear(history)
  await user.type(history, '独立手写')
  await user.click(retry)
  await waitFor(() => expect(recorder.current!.getChangeset()?.groups[0]?.payload.presentIllness).toBe('独立手写'))
  expect(recorder.current!.edits.at(-1)?.[0]?.operations).toContainEqual({ kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: '独立手写' })
  expect(recorder.current!.getChangeset()?.groups[0]?.agentDrafts.map(draft => draft.draftId)).toContain('d-fill-hpi')
})

it('keeps a nonempty working field when a fill arrives and offers it for comparison', () => {

  const { props } = setup()
  render(<ClinicalDocumentPage {...props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={{ ...blankDocument, historyOfPresentIllness: '保留现病史' }} />,
  { initialChangeset: assistantNoteChangeset() })
  expect((screen.getByLabelText('现病史') as HTMLTextAreaElement).value).toBe('保留现病史')
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness').textContent).toContain('助手起草现病史。')
})

it('writes in-progress single-track edits to clinical-note changeset, handles assistant fills/suggestions and blocks non-allowed physicalExamination writes (B5)', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const initialChangeset = assistantNoteChangeset()
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={blankDocument}
    />,
    { initialChangeset, recorder },
  )

  // B5: 非允许来源（clinician-assistant）写入体格检查被前端合并层拦截
  expect((screen.getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')
  expect(screen.queryByText('未经允许的体格检查代填。')).toBeNull()

  // B1: 助手填空的现病史显示待确认草稿且不贴“助手建议”文字标签
  const hpiField = screen.getByLabelText('现病史') as HTMLTextAreaElement
  expect(hpiField.value).toBe('助手起草现病史。')
  expect(screen.queryByText(/助手建议/)).toBeNull()

  // B1: 医生锁定字段不被覆盖，原文下方直接对照冲突与替换
  expect((screen.getByLabelText('主诉') as HTMLTextAreaElement).value).toBe('医生已写主诉。')
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.chiefComplaint')).toBeTruthy()
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.chiefComplaint').querySelector('ins')?.textContent).toContain('补充主诉建议：发热伴咳嗽 2 天')
  await user.click(screen.getByRole('button', { name: '替换' }))
  expect((screen.getByLabelText('主诉') as HTMLTextAreaElement).value).toBe('补充主诉建议：发热伴咳嗽 2 天。')
  expect(recorder.current?.edits.at(-1)?.[0]).toMatchObject({
    groupKind: 'clinical-note',
    operations: [expect.objectContaining({
      fieldPath: 'clinicalNote.chiefComplaint',
      value: '补充主诉建议：发热伴咳嗽 2 天。',
      adoptedFromDraftId: 'd-suggest-cc',
    })],
  })

  // 医生直接编辑助手起草字段：视同采纳并携带 adoptedFromDraftId 写回待签批变更，待确认状态立即消失
  await user.type(hpiField, '医生复核补充。')
  await user.tab()
  expect(
    recorder.current?.edits.some(batch => batch.some(edit => (
      edit.groupKind === 'clinical-note'
      && edit.operations?.some(op => op.kind === 'set' && op.fieldPath === 'clinicalNote.presentIllness' && op.adoptedFromDraftId === 'd-fill-hpi')
    ))),
  ).toBe(true)
  expect(recorder.current?.getChangeset()?.groups[0]?.payload.presentIllness).toBe('助手起草现病史。医生复核补充。')
  expect(recorder.current?.getChangeset()?.groups[0]?.agentDrafts.some(d => d.draftId === 'd-fill-hpi')).toBe(false)
})

it('W3-27 手写、普通建议与听写/口述查体建议共存部分采纳后，卸载重挂恢复手写、已采纳与剩余草稿', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  const initialChangeset = assistantNoteChangeset()
  const noteGroup = initialChangeset.groups[0]!
  const templateDraft = noteGroup.agentDrafts[0]!
  noteGroup.payload = { chiefComplaint: '医生手写主诉：间断胸闷 3 天。' }
  noteGroup.lockedFieldPaths = ['clinicalNote.chiefComplaint']
  noteGroup.agentDrafts = [
    {
      ...templateDraft,
      draftId: 'd-normal-past',
      fieldPath: 'clinicalNote.pastHistory',
      kind: 'fill',
      value: '普通建议既往史：高血压病史 5 年。',
      proposedByActorId: 'actor-agent-normal',
      turnId: 'turn-normal-1',
      stale: false,
    },
    {
      ...templateDraft,
      draftId: 'd-normal-family-unadopted',
      fieldPath: 'clinicalNote.familyHistory',
      kind: 'fill',
      value: '普通建议家族史：父亲有高血压。',
      proposedByActorId: 'actor-agent-normal-2',
      turnId: 'turn-normal-2',
      stale: false,
    },
    {
      ...templateDraft,
      draftId: 'd-ambient-hpi',
      fieldPath: 'clinicalNote.presentIllness',
      kind: 'fill',
      value: '听写现病史：近三天活动后胸闷伴气短。',
      proposedByActorId: 'actor-clinician-assistant',
      turnId: 'turn-ambient-1',
      stale: false,
      ambientSource: {
        sessionId: 'amb-session-1',
        streamId: 'amb-stream-1',
        seq: 1,
        text: '听写现病史：近三天活动后胸闷伴气短。',
        finalized: true,
        examLane: false,
        startMs: 100,
        endMs: 2200,
      },
      reportedFactReferences: [{
        factId: 'fact-ambient-1',
        sourceReference: 'AmbientScribeSegment/amb-session-1:1',
        sourceVersion: 'amb-stream-1',
      }],
    },
    {
      ...templateDraft,
      draftId: 'd-ambient-exam-unadopted',
      fieldPath: 'clinicalNote.physicalExamination',
      kind: 'suggestion',
      value: '双肺呼吸音清，未闻及干湿性啰音。',
      proposedByActorId: 'actor-clinician-assistant',
      turnId: 'turn-ambient-2',
      stale: false,
      ambientSource: {
        sessionId: 'amb-session-1',
        streamId: 'amb-stream-1',
        seq: 2,
        text: '双肺呼吸音清，未闻及干湿性啰音。',
        finalized: true,
        examLane: true,
        startMs: 2500,
        endMs: 4200,
      },
      reportedFactReferences: [{
        factId: 'fact-ambient-2',
        sourceReference: 'AmbientScribeSegment/amb-session-1:2',
        sourceVersion: 'amb-stream-1',
      }],
    },
  ]

  const firstView = render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={blankDocument}
    />,
    { initialChangeset, recorder },
  )

  // 医生手写主诉保留；普通建议、普通听写与口述查体建议同时可见（口述查体为补充建议不自动填入文本框）
  expect((screen.getByLabelText('主诉') as HTMLTextAreaElement).value).toBe('医生手写主诉：间断胸闷 3 天。')
  expect((screen.getByLabelText('既往史') as HTMLTextAreaElement).value).toBe('普通建议既往史：高血压病史 5 年。')
  expect((screen.getByLabelText('家族史') as HTMLTextAreaElement).value).toBe('普通建议家族史：父亲有高血压。')
  expect((screen.getByLabelText('现病史') as HTMLTextAreaElement).value).toBe('听写现病史：近三天活动后胸闷伴气短。')
  expect((screen.getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination')).toBeTruthy()

  // 仅采纳普通听写现病史（逐条采纳），普通既往史/家族史与口述查体暂不采纳
  const hpiActions = screen.getByTestId('draft-field-actions-clinicalNote.presentIllness')
  await user.click(within(hpiActions).getByRole('button', { name: '采纳' }))

  await waitFor(() => {
    const cs = recorder.current!.getChangeset()!
    expect(cs.groups[0]!.payload.presentIllness).toBe('听写现病史：近三天活动后胸闷伴气短。')
    expect(cs.groups[0]!.lockedFieldPaths).toContain('clinicalNote.presentIllness')
    expect(cs.groups[0]!.agentDrafts.map(d => d.draftId).sort()).toEqual([
      'd-ambient-exam-unadopted',
      'd-normal-family-unadopted',
      'd-normal-past',
    ])
  })

  // 模拟页面刷新（卸载后用服务端最新 changeset 重挂）
  const persistedAfterPartialAdopt = structuredClone(recorder.current!.getChangeset()!)
  firstView.unmount()
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={blankDocument}
    />,
    { initialChangeset: persistedAfterPartialAdopt },
  )

  // 刷新后手写内容、已采纳的听写现病史、以及未采纳的普通建议与口述查体建议均完整恢复
  expect((screen.getByLabelText('主诉') as HTMLTextAreaElement).value).toBe('医生手写主诉：间断胸闷 3 天。')
  expect((screen.getByLabelText('现病史') as HTMLTextAreaElement).value).toBe('听写现病史：近三天活动后胸闷伴气短。')
  expect(screen.queryByTestId('draft-field-actions-clinicalNote.presentIllness')).toBeNull()
  expect((screen.getByLabelText('既往史') as HTMLTextAreaElement).value).toBe('普通建议既往史：高血压病史 5 年。')
  expect((screen.getByLabelText('家族史') as HTMLTextAreaElement).value).toBe('普通建议家族史：父亲有高血压。')
  expect((screen.getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')
  expect(screen.getByTestId('draft-suggestion-strip-clinicalNote.physicalExamination')).toBeTruthy()
})

it('医生明确追加问诊原话后保留手改内容和来源，不写入体格检查', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  // 问诊依据只在建议读取成功且没有建议版本时显示。
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (!url.pathname.endsWith('/clinical-prompts')) return new Response(null, { status: 404 })
    return Response.json({
      blockedAuditCount: 0, cards: [], evaluatedAt: '2026-10-20T09:00:00.000Z', historicalReplay: null,
      llmInvocationCount: 0, sideBySideGroups: [], subjectId: inProgressDetail.caseId, subjectKind: 'outpatient',
    })
  }))
  const outlet = document.createElement('section')
  document.body.append(outlet)
  const consultation = { turns: [{
    actorId: null, id: 'answer-1', kind: 'text' as const, messageText: '快走时胸闷。', personaRevision: 1, practitionerId: null,
    recordedAt: '2026-10-20T09:00:00.000Z', reportReference: null, sequence: 1,
    source: 'patient-agent' as const, speaker: 'patient' as const,
  }], version: 1 }
  try {
    render(<AdviceSlot.Provider value={outlet}>
      <ClinicalDocumentPage {...props} advice={{ scope: 'doctor', revision: '1' }}
        detail={{ ...inProgressDetail, consultation, clinicalDocument: { signed: [] } }} workingDocument={blankDocument} />
    </AdviceSlot.Provider>)
    const history = screen.getByLabelText('现病史') as HTMLTextAreaElement
    fireEvent.change(history, { target: { value: '原有记录。' } })
    await user.click(await within(outlet).findByRole('button', { name: /问诊原话/ }))
    await user.click(within(screen.getByRole('dialog', { name: '问诊原话' })).getByRole('button', { name: '追加到现病史' }))
    expect(history.value).toBe('原有记录。\n患者自述（问诊第 1 条）“快走时胸闷。”')
    expect((screen.getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')
  } finally {
    outlet.remove()
  }
})

it('#1013 删除前端正则投影后，问诊原话不经前端直接写入病历，保留字段依据与暂停/恢复并移除重复「病历变化」按钮', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  let paused = false
  const pauseCalls: boolean[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/his/v1/doctor/cases/synthetic-case/encounter-review') {
      return Response.json({
        caseId: 'synthetic-case',
        encounterId: 'encounter',
        patientName: '合成患者',
        paused,
        activeTriggerStatus: 'idle',
        timeline: [],
        recordChanges: [{
          id: 'chg-family-1',
          field: 'familyHistory',
          fieldLabel: '家族史',
          at: '2026-10-20T09:00:00.000Z',
          actorLabel: '临床助手',
          sourceKind: 'ambient-trigger',
          status: 'pending-review',
          currentValue: '',
          proposedValue: '父亲 52 岁曾患急性心肌梗死。',
          sourceQuote: '我父亲52岁时得过心梗。',
        }],
        agentWorkLog: [],
        adviceHistory: [],
      })
    }
    if (url.pathname === '/api/his/v1/doctor/cases/synthetic-case/ambient-trigger/pause') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { paused: boolean }
      paused = body.paused
      pauseCalls.push(paused)
      return Response.json({ caseId: 'synthetic-case', paused })
    }
    return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
  }))
  const base = { actorId: null, kind: 'text' as const, personaRevision: null, practitionerId: null,
    recordedAt: '2026-10-20T09:00:00.000Z', reportReference: null }
  const turns = [
    { ...base, id: 'q1', sequence: 1, messageText: '家人有心脏病吗？', source: 'doctor-typed' as const, speaker: 'doctor' as const },
    { ...base, id: 'a1', sequence: 2, messageText: '我父亲52岁时得过心梗。', source: 'patient-channel' as const, speaker: 'patient' as const },
    { ...base, id: 'q2', sequence: 3, messageText: '有药物过敏吗？', source: 'doctor-typed' as const, speaker: 'doctor' as const },
    { ...base, id: 'a2', sequence: 4, messageText: '青霉素过敏', source: 'patient-channel' as const, speaker: 'patient' as const },
  ]
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, consultation: { turns, version: 4 }, clinicalDocument: { signed: [] } }}
      workingDocument={{ ...blankDocument, allergyHistory: '否认青霉素过敏' }}
    />,
  )
  // 前端正则已彻底移除：未走服务端 L3 changeset 前绝不凭正则改写表单值
  await userEvent.click(screen.getByRole('button', { name: '家族史' }))
  expect((screen.getByLabelText('家族史') as HTMLTextAreaElement).value).toBe('')
  expect((screen.getByLabelText('过敏史') as HTMLTextAreaElement).value).toBe('否认青霉素过敏')
  expect((screen.getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')

  // 重复的「病历变化」按钮已移除，字段来源只读，「暂停整理/恢复整理」保留可用
  expect(screen.queryByRole('button', { name: '病历变化' })).toBeNull()
  expect(screen.queryByRole('button', { name: '回看依据 · 家族史（待核对）' })).toBeNull()
  await user.click(screen.getByRole('switch', { name: '来源' }))
  expect(await screen.findByText('我父亲52岁时得过心梗。')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /回看依据/ })).toBeNull()
  expect(useEncounterReviewStore.getState().open).toBe(false)
  await user.click(screen.getByRole('button', { name: '暂停整理' }))
  await waitFor(() => expect(pauseCalls).toEqual([true]))
  await user.click(await screen.findByRole('button', { name: '恢复整理' }))
  await waitFor(() => expect(pauseCalls).toEqual([true, false]))
})

it('原样采纳且已锁定的后台草稿展示差异并可安全批量替换', () => {
  const { props } = setup()
  const base = assistantNoteChangeset()
  const group = base.groups[0]!
  const aiLockedChangeset = {
    ...base,
    groups: [{
      ...group,
      payload: {
        presentIllness: '第 1 轮整理：快走时胸闷 3 周。',
      },
      lockedFieldPaths: ['clinicalNote.presentIllness'],
      fieldOrigins: {
        'clinicalNote.presentIllness': {
          sourceKind: 'ambient-trigger' as const,
          adoptionMode: 'ai-adopted' as const,
          updatedAt: '2026-12-16T15:30:00+08:00',
        },
      },
      agentDrafts: [{
        ...group.agentDrafts[0]!,
        draftId: 'd-ambient-turn-2',
        turnId: 'ambient-trigger:run-2',
        fieldPath: 'clinicalNote.presentIllness',
        kind: 'suggestion' as const,
        value: '第 2 轮增量更新：快走或上坡时胸骨后发紧 3 周，休息 5 分钟缓解，无放射痛。',
      }],
    }],
  }
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={blankDocument}
    />,
    { initialChangeset: aiLockedChangeset },
  )
  const hpi = screen.getByLabelText('现病史') as HTMLTextAreaElement
  expect(hpi.value).toBe('第 1 轮整理：快走时胸闷 3 周。')
  expect(hpi.closest('[data-changeset-field]')?.getAttribute('data-changeset-draft-mode')).toBe('suggestion')
  const strip = screen.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness')
  expect(strip.querySelector('del')?.textContent).toContain('1 轮整理')
  expect(screen.queryByText('冲突 1')).toBeNull()
  expect(screen.getByRole('button', { name: '全部采纳 1' })).toBeTruthy()
  expect(strip.querySelector('ins')?.textContent).toContain('2 轮增量更新：快走或上坡时胸骨后发紧 3 周')
})

it('顶部主诉与编辑器同源读取：未采纳 fill 标待核对，本地编辑与清空立即同步而不被旧草稿覆盖', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const base = assistantNoteChangeset()
  const group = base.groups[0]!
  const fillChangeset = {
    ...base,
    groups: [{
      ...group,
      payload: {},
      lockedFieldPaths: [],
      agentDrafts: [{
        ...group.agentDrafts[0]!,
        draftId: 'd-fill-cc',
        fieldPath: 'clinicalNote.chiefComplaint',
        kind: 'fill' as const,
        value: '快走时胸闷 3 周',
      }],
    }],
  }

  // 纯函数同源解析校验
  expect(resolveVisibleClinicalNoteChiefComplaint({
    detail: { ...inProgressDetail, clinicalDocument: { signed: [] } },
    noteGroup: fillChangeset.groups[0],
    workingDocument: blankDocument,
  })).toEqual({ value: '快走时胸闷 3 周', pendingReview: true })

  const reported: Array<{ value: string; pendingReview: boolean }> = []
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      onVisibleChiefComplaintChange={state => reported.push(state)}
      workingDocument={blankDocument}
    />,
    { initialChangeset: fillChangeset },
  )
  await waitFor(() => expect(reported.at(-1)).toEqual({ value: '快走时胸闷 3 周', pendingReview: true }))

  const chiefInput = screen.getByLabelText('主诉') as HTMLTextAreaElement
  await user.clear(chiefInput)
  await waitFor(() => expect(reported.at(-1)).toEqual({ value: '', pendingReview: false }))
  await user.type(chiefInput, '医生手改主诉')
  await waitFor(() => expect(reported.at(-1)).toEqual({ value: '医生手改主诉', pendingReview: false }))
})

it('演示预设局部降噪按开关生效：完整医院配置保留初复诊分类控件，演示预设开启时隐藏', () => {
  const { props } = setup()
  const detailWithVisitKind: DoctorCaseDetail = {
    ...inProgressDetail,
    clinicalDocument: { signed: [] },
    clinicalHistory: {
      policyVersion: 'outpatient-history-v2',
      requiredFields: [],
      reason: 'context-incomplete',
      showByDefault: true,
      visitKind: 'unknown',
      classificationEditable: true,
    },
  }
  const actionsWithVisitKind: ClinicalDocumentPageActions = {
    ...props.actions,
    confirmVisitKind: { error: null, pending: false, onSubmit: vi.fn(async () => ({})) },
  }

  const view = render(
    <ClinicalDocumentPage
      {...props}
      actions={actionsWithVisitKind}
      demoPresetNoiseReduction={false}
      detail={detailWithVisitKind}
      workingDocument={blankDocument}
    />,
  )
  expect(screen.getByRole('button', { name: props.messages.clinicalVisitConfirm })).toBeTruthy()

  view.rerender(
    <ClinicalDocumentPage
      {...props}
      actions={actionsWithVisitKind}
      demoPresetNoiseReduction
      detail={detailWithVisitKind}
      workingDocument={blankDocument}
    />,
  )
  expect(screen.queryByRole('button', { name: props.messages.clinicalVisitConfirm })).toBeNull()
})

function renderScribeRecord() {
  const initialChangeset = assistantNoteChangeset()
  const group = initialChangeset.groups.find(item => item.groupKind === 'clinical-note')!
  const example = group.agentDrafts.find(item => item.fieldPath === 'clinicalNote.presentIllness')!
  group.payload = { presentIllness: '每次数分钟。' }
  group.lockedFieldPaths = ['clinicalNote.presentIllness']
  group.agentDrafts = [
    { ...example, kind: 'suggestion', value: '每次约 3–4 分钟。', rationale: '预问诊 · “三四分钟”' },
    ...['assessment', 'disposition', 'followUp'].map(key => ({
      ...example, fieldPath: 'clinicalNote.' + key, draftId: key, value: '报告整理 ' + key, rationale: '心电图 · 第 3 版',
    })),
  ]
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...setup().props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={blankDocument} />, { initialChangeset, recorder })
  return recorder
}

it('全部采纳一次保存同值、补句、空字段和安全报告，跳过旧来源、手改冲突与批注', async () => {
  const initialChangeset = assistantNoteChangeset()
  const group = initialChangeset.groups.find(item => item.groupKind === 'clinical-note')!
  const example = group.agentDrafts.find(item => item.fieldPath === 'clinicalNote.presentIllness')!
  group.payload = { presentIllness: '本人描述。', assessment: '相同评估', disposition: '保留原文', auxiliaryExamination: '旧行（批注）' }
  group.lockedFieldPaths = Object.keys(group.payload).map(field => 'clinicalNote.' + field)
  group.agentDrafts = [
    { ...example, fieldPath: 'clinicalNote.assessment', draftId: 'same', value: '相同评估' },
    { ...example, fieldPath: 'clinicalNote.disposition', draftId: 'conflict', value: '另一处置' },
    { ...example, fieldPath: 'clinicalNote.followUp', draftId: 'empty', value: '随访安排' },
    { ...example, fieldPath: 'clinicalNote.allergyHistory', draftId: 'old', value: '过期来源', stale: true },
    { ...example, draftId: 'append', value: '本人描述。补句。' },
  ]
  group.reportSummary = { status: 'suggested', previous: '', text: '新行\n新增', sources: [
    { reportId: 'r1', version: '2', line: '新行', previousReports: [{ reportId: 'old', line: '旧行' }], name: '修订报告' },
    { reportId: 'r2', version: '1', line: '新增', name: '新增报告' },
  ] }
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...setup().props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={blankDocument} />, { initialChangeset, recorder })
  const row = screen.getByDisplayValue('随访安排').closest<HTMLElement>('[data-changeset-field]')!
  await userEvent.hover(row)
  expect(within(row).getByRole('button', { name: '采纳' })).toBeTruthy()
  expect(within(row).getByRole('button', { name: '忽略' })).toBeTruthy()
  expect(screen.getByText('待核对 2')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: /报告 v/ })).toHaveLength(2)
  await userEvent.click(screen.getByRole('button', { name: '全部采纳 4' }))
  await waitFor(() => expect(recorder.current?.edits).toHaveLength(1))
  expect(recorder.current!.edits[0]).toMatchObject([{
    groupId: group.groupId,
    reportChoices: [{ reportId: 'r2', version: '1', action: 'adopt' }],
    operations: ['append', 'same', 'empty'].map(adoptedFromDraftId => ({ adoptedFromDraftId })),
  }])
  expect(screen.getByDisplayValue('保留原文')).toBeTruthy()
  expect(screen.getByDisplayValue('旧行（批注）')).toBeTruthy()
})

it('DR-05 冲突直接对照原话，全部采纳跳过冲突，保留后原文不变', async () => {
  const recorder = renderScribeRecord()
  expect(screen.getByText('冲突 1')).toBeTruthy()
  expect(screen.getByText('全部采纳 3')).toBeTruthy()
  const row = screen.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness')
  expect(row.querySelector('del')?.textContent).toBe('数')
  expect(row.querySelector('ins')?.textContent).toBe('约 3–4 ')
  await userEvent.click(within(screen.getByTestId('draft-field-actions-clinicalNote.presentIllness')).getByRole('button', { name: '助手' }))
  expect(screen.getByText(/预问诊 · “三四分钟”/)).toBeTruthy()
  await userEvent.keyboard('{Escape}')
  await userEvent.click(screen.getByRole('button', { name: '全部采纳 3' }))
  await waitFor(() => expect(screen.queryByText('全部采纳 3')).toBeNull())
  expect(screen.getByDisplayValue('每次数分钟。')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '保留' }))
  await waitFor(() => expect(screen.queryByText('冲突 1')).toBeNull())
  expect(screen.getByDisplayValue('每次数分钟。')).toBeTruthy()
  expect(recorder.current?.dismissals).toEqual([{ mode: 'entries', groupId: 'grp-note-1', draftIds: ['d-fill-hpi'] }])
})

it('DR-06 评估、处置和随访直接显示，可看报告版本、逐块确认或直接改写', async () => {
  const recorder = renderScribeRecord()
  expect(screen.getByDisplayValue('报告整理 disposition')).toBeTruthy()
  expect(screen.getByDisplayValue('报告整理 followUp')).toBeTruthy()
  const assessment = within(screen.getByDisplayValue('报告整理 assessment').closest<HTMLElement>('[data-changeset-field]')!)
  await userEvent.click(assessment.getByRole('button', { name: '助手' }))
  expect(screen.getByRole('dialog').textContent).toContain('心电图 · 第 3 版')
  await userEvent.keyboard('{Escape}')
  await userEvent.click(assessment.getByRole('button', { name: '采纳' }))
  await screen.findByText('全部采纳 2')
  expect(recorder.current?.adoptions).toEqual([{ scope: 'entry', groupId: 'grp-note-1', draftId: 'assessment' }])
  fireEvent.change(screen.getByLabelText('处置'), { target: { value: '复核后继续观察' } })
  await waitFor(() => expect(recorder.current?.edits).toContainEqual([expect.objectContaining({
    operations: [{ kind: 'set', fieldPath: 'clinicalNote.disposition', value: '复核后继续观察', adoptedFromDraftId: 'disposition' }],
  })]))
  expect(screen.getByText('全部采纳 1')).toBeTruthy()
})

it('DR-06 手写后的助手补句单独显示，来源开关标出改写字段，确认后并入同一段落', async () => {
  const initialChangeset = assistantNoteChangeset()
  const group = initialChangeset.groups.find(item => item.groupKind === 'clinical-note')!
  group.payload = { presentIllness: '站立后头晕。', assessment: '待复查。' }
  group.lockedFieldPaths = ['clinicalNote.presentIllness', 'clinicalNote.assessment']
  group.fieldOrigins = { 'clinicalNote.assessment': {
    adoptionMode: 'ai-edited', sourceKind: 'ambient-trigger', updatedAt: initialChangeset.updatedAt,
  } }
  const draft = group.agentDrafts.find(item => item.fieldPath === 'clinicalNote.presentIllness')!
  group.agentDrafts = [{ ...draft, kind: 'suggestion', value: '站立后头晕。坐下缓解。' }]
  render(<ClinicalDocumentPage {...setup().props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={blankDocument} />, { initialChangeset })
  expect(screen.getByDisplayValue('站立后头晕。')).toBeTruthy()
  expect(screen.getByText('坐下缓解。')).toBeTruthy()
  expect(screen.queryByText('基于助手修改')).toBeNull()
  await userEvent.click(screen.getByRole('switch', { name: '来源' }))
  expect(screen.getByText('基于助手修改')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '采纳' }))
  expect(await screen.findByDisplayValue('站立后头晕。坐下缓解。')).toBeTruthy()
  expect(screen.queryByText('坐下缓解。')).toBeNull()
})

it('同字段只显示对话稿并只计一次，手写冲突和报告核对复用固定图标顺序', async () => {
  const initialChangeset = assistantNoteChangeset()
  const group = initialChangeset.groups[0]!
  const chat = group.agentDrafts[0]!
  group.agentDrafts.unshift({ ...chat, draftId: 'parallel', turnId: 'ambient-trigger:later', value: '后台稿' })
  group.payload.assessment = '首版评估'
  group.reportSummary = { status: 'suggested', text: '新版', previous: '', reviewFields: ['assessment'],
    sources: [{ name: '报告', line: '新版', reportId: 'new', version: '2', previousReports: [{ reportId: 'old', line: '旧版' }] }] }
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...setup().props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={blankDocument} />, { initialChangeset, recorder })
  const check = (field: string, index: number, color: string, chip: string, names: string[]) => {
    const row = document.querySelectorAll<HTMLElement>('[data-clinical-document-field="' + field + '"] [data-record-decision]')[index]!
    expect(row.classList.contains(color)).toBe(true)
    const buttons = within(row).getAllByRole('button')
    expect(buttons[0]?.textContent).toContain(chip)
    expect(buttons.slice(1).map(button => button.getAttribute('aria-label'))).toEqual(names)
    for (const button of buttons) expect(button.querySelector('svg')).toBeTruthy()
  }
  check('historyOfPresentIllness', 0, 'border-info', '助手', ['采纳', '修改', '忽略'])
  expect(document.querySelectorAll('[data-clinical-document-field="historyOfPresentIllness"] [data-record-decision]')).toHaveLength(1)
  expect(screen.queryByText('后台稿')).toBeNull()
  expect(screen.getByText('待核对 1')).toBeTruthy()
  check('chiefComplaint', 0, 'border-warning', '助手', ['替换', '修改', '保留'])
  check('assessment', 0, 'border-warning', '报告 v2', ['确认保留', '修改', '稍后核对'])
  check('auxiliaryExamination', 0, 'border-info', '报告 v2', ['采纳', '修改', '忽略'])
  expect(screen.getAllByLabelText('来源已变化')).toHaveLength(2)
  const actions = within(screen.getByTestId('draft-field-actions-clinicalNote.presentIllness'))
  await userEvent.click(actions.getByRole('button', { name: '修改' }))
  expect(screen.getByRole('button', { name: '全部采纳 2' }).hasAttribute('disabled')).toBe(true)
  await userEvent.click(actions.getByRole('button', { name: '取消修改' }))
  await userEvent.click(screen.getByRole('button', { name: '全部采纳 2' }))
  expect(recorder.current?.edits[0]?.[0]?.operations).toEqual([{ kind: 'set', fieldPath: chat.fieldPath, value: chat.value, adoptedFromDraftId: chat.draftId }])
})

it('可批量等价于单条可采纳，后台、轮次、报告共用计数，预检阻断和超长均排除', async () => {
  const initialChangeset = assistantNoteChangeset()
  const group = initialChangeset.groups[0]!
  const draft = group.agentDrafts[0]!
  group.agentDrafts = [
    { ...draft, turnId: 'ambient-trigger:first' },
    { ...draft, draftId: 'visit', fieldPath: 'clinicalNote.followUp', value: '随访安排' },
    { ...draft, draftId: 'long', fieldPath: 'clinicalNote.assessment', value: '长'.repeat(4001) },
    { ...draft, draftId: 'blocked', fieldPath: 'clinicalNote.disposition', value: '待核实',
      precheck: { ...draft.precheck, status: 'blocked' } },
  ]
  group.payload.auxiliaryExamination = '文'.repeat(3997)
  group.reportSummary = { status: 'suggested', previous: '', text: '甲乙', sources: [
    { name: '首份', line: '甲', reportId: 'first', version: '1' },
    { name: '次份', line: '乙', reportId: 'second', version: '2' },
  ] }
  const recorder = { current: null as OutpatientChangesetTestRecorder | null }
  render(<ClinicalDocumentPage {...setup().props} detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
    workingDocument={blankDocument} />, { initialChangeset, recorder })
  const chips = screen.getAllByRole('button', { name: '助手' })
  expect(chips).toHaveLength(4)
  for (const chip of chips) expect(chip.querySelector('svg.lucide-sparkles')).toBeTruthy()
  await userEvent.click(chips[0]!)
  expect(screen.getByRole('dialog').textContent).not.toMatch(/后台整理|对话|ambient-trigger/)
  await userEvent.keyboard('{Escape}')
  await userEvent.click(within(screen.getByTestId('draft-field-actions-clinicalNote.followUp')).getByRole('button', { name: '助手' }))
  expect(screen.getByRole('dialog').textContent).toContain('轮次 turn-1')
  await userEvent.keyboard('{Escape}')
  const checks = screen.getAllByRole('button', { name: '采纳' }) as HTMLButtonElement[]
  expect(checks).toHaveLength(6)
  const enabled = checks.filter(button => !button.disabled)
  expect(enabled).toHaveLength(3)
  const visible = enabled.map(button => button.closest('[data-record-decision]')!.querySelector('ins')!.textContent)
  expect(visible).toEqual([draft.value, '甲', '随访安排'])
  await userEvent.click(screen.getByRole('button', { name: '全部采纳 ' + enabled.length }))
  await waitFor(() => expect(recorder.current?.edits).toHaveLength(1))
  const edit = recorder.current!.edits[0]![0]!
  expect(edit.operations?.map(op => op.kind === 'set' && op.value)).toEqual([draft.value, '随访安排'])
  expect(edit.reportChoices).toEqual([{ reportId: 'first', version: '1', action: 'adopt' }])
})

it('体征去重纯函数识别预填体征并保留医生复测变更体征', () => {
  const vitals = {
    temperatureC: 36.7,
    pulseBpm: 76,
    respirationBpm: 18,
    bloodPressure: { systolicMmHg: 136, diastolicMmHg: 84 },
    oxygenSaturationPct: 98,
  }
  expect(hasLeadingVitalsText('分诊生命体征：T 36.7 °C，P 76 次/分，R 18 次/分，BP 136/84 mmHg，SpO₂ 98%。')).toBe(true)
  expect(hasLeadingVitalsText('T 36.7 °C，P 76 次/分，R 18 次/分，BP 136/84 mmHg，SpO₂ 98%。双肺清。')).toBe(true)
  expect(hasLeadingVitalsText('双肺呼吸音清，心律齐。')).toBe(false)
  expect(resolvePaperPhysicalExamDisplay('分诊生命体征：T 36.7 °C，P 76 次/分，R 18 次/分，BP 136/84 mmHg，SpO₂ 98%。双肺呼吸音清。', vitals)).toEqual({
    bodyText: '双肺呼吸音清。',
    showVitalsStrip: true,
  })
  expect(resolvePaperPhysicalExamDisplay('T 38.2 °C，P 102 次/分，R 22 次/分，BP 148/92 mmHg，SpO₂ 96%。发热面容。', vitals)).toEqual({
    bodyText: 'T 38.2 °C，P 102 次/分，R 22 次/分，BP 148/92 mmHg，SpO₂ 96%。发热面容。',
    showVitalsStrip: false,
  })
})

it('A4 编辑态呈现医院抬头、患者就诊信息、体征条、只读印象诊断（无插入诊断入口）与医生签字栏', () => {
  const { props } = setup()
  const detailWithMeta: DoctorCaseDetail = {
    ...inProgressDetail,
    registrationNumber: 'MZ-20261221-1079',
    department: { id: 'dept-cardio', code: 'CARD', name: '心血管内科门诊' },
    patient: { ...detail.patient, identifier: 'PAT-1079', name: '张晓华', gender: 'female', birthDate: '1986-04-12' },
    presentation: {
      chiefComplaint: '活动后胸闷 2 周。',
      summary: '快走后胸骨后发闷，休息可缓解。',
      vitalSigns: {
        temperatureC: 36.7,
        pulseBpm: 76,
        respirationBpm: 18,
        bloodPressure: { systolicMmHg: 136, diastolicMmHg: 84 },
        oxygenSaturationPct: 98,
      },
    },
    clinicalDocument: { signed: [] },
    diagnosis: {
      draftVersion: 1,
      confirmation: {
        id: 'dx-confirm-1',
        provenanceId: 'prov-dx-1',
        revisionNumber: 1,
        confirmedAt: '2026-12-21T09:10:00+08:00',
        entries: [
          { conditionId: 'cond-2', conditionVersion: '1', catalogItemId: 'dx-htn', code: 'I10', system: 'http://hl7.org/fhir/sid/icd-10', display: '原发性高血压', role: 'secondary', verificationStatus: 'provisional' },
          { conditionId: 'cond-1', conditionVersion: '1', catalogItemId: 'dx-angina', code: 'I20.8', system: 'http://hl7.org/fhir/sid/icd-10', display: '稳定型心绞痛', role: 'primary', verificationStatus: 'confirmed' },
          { conditionId: 'cond-3', conditionVersion: '1', catalogItemId: 'dx-refuted', code: 'J06.9', system: 'http://hl7.org/fhir/sid/icd-10', display: '急性上呼吸道感染', role: 'secondary', verificationStatus: 'refuted' },
        ],
      },
    },
  }

  render(
    <ClinicalDocumentPage
      {...props}
      detail={detailWithMeta}
      paperMeta={{ departmentName: '心血管内科门诊', practitionerName: '李医生', visitTime: '2026-12-21T09:00:00+08:00' }}
      workingDocument={{ ...content, physicalExamination: '双肺呼吸音清，心律齐。' }}
    />,
  )

  const paper = screen.getByRole('article')
  expect(paper.getAttribute('data-emr-paper-mode')).toBe('edit')
  expect(paper.textContent).toContain('ClinMesh 医疗中心')
  const metaGroup = within(paper).getByRole('group', { name: '患者就诊信息' })
  for (const text of ['张晓华', 'MZ-20261221-1079', 'PAT-1079', '心血管内科门诊', '李医生']) {
    expect(metaGroup.textContent).toContain(text)
  }
  expect(within(paper).getByRole('group', { name: '生命体征' }).textContent).toContain('136/84')
  expect(within(paper).getByRole('group', { name: '医生签字栏' }).textContent).toContain('医生签字：[待签署 · 李医生]')

  const impression = paper.querySelector<HTMLElement>('[data-clinical-document-section="impression-diagnosis"]')!
  const diagItems = within(impression).getAllByRole('listitem')
  expect(diagItems).toHaveLength(2)
  expect(diagItems[0]?.textContent).toContain('1. 稳定型心绞痛')
  expect(diagItems[0]?.textContent).toContain('主诊断')
  expect(diagItems[0]?.textContent).toContain('确诊')
  expect(within(diagItems[0]!).getByText('确诊').getAttribute('data-variant')).toBe('success')
  expect(diagItems[1]?.textContent).toContain('2. 原发性高血压')
  expect(within(diagItems[1]!).getByText('初步诊断').getAttribute('data-variant')).toBe('info')
  expect(impression.textContent).not.toContain('急性上呼吸道感染')
  expect(screen.queryByRole('button', { name: /插入诊断/ })).toBeNull()
})

it('A4 纸张支持编辑／清洁预览切换与 7 档比例缩放控制', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={content}
    />,
  )

  const paper = screen.getByRole('article')
  expect(paper.getAttribute('data-emr-paper-mode')).toBe('edit')
  await user.click(screen.getByRole('button', { name: '预览' }))
  expect(paper.getAttribute('data-emr-paper-mode')).toBe('clean')
  await user.click(screen.getByRole('button', { name: '编辑' }))
  expect(paper.getAttribute('data-emr-paper-mode')).toBe('edit')

  expect(paper.getAttribute('data-emr-paper-zoom')).toBe('100')
  const zoomIn = screen.getByRole('button', { name: '放大病历' })
  const zoomOut = screen.getByRole('button', { name: '缩小病历' })
  for (const expected of ['110', '125', '150']) {
    await user.click(zoomIn)
    expect(paper.getAttribute('data-emr-paper-zoom')).toBe(expected)
  }
  expect((zoomIn as HTMLButtonElement).disabled).toBe(true)
  for (const expected of ['125', '110', '100', '90', '80', '70']) {
    await user.click(zoomOut)
    expect(paper.getAttribute('data-emr-paper-zoom')).toBe(expected)
  }
  expect((zoomOut as HTMLButtonElement).disabled).toBe(true)
})

it('A4 清洁打印在打印期间设置 data-print-record 并在正常结束与异常退出时清理', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      workingDocument={content}
    />,
  )
  const paper = screen.getByRole('article')

  let markedDuringPrint = false
  vi.stubGlobal('print', vi.fn(() => {
    markedDuringPrint = paper.hasAttribute('data-print-record')
  }))
  await user.click(screen.getByRole('button', { name: '打印病历' }))
  expect(markedDuringPrint).toBe(true)
  expect(paper.hasAttribute('data-print-record')).toBe(false)

  vi.stubGlobal('print', vi.fn(() => {
    markedDuringPrint = paper.hasAttribute('data-print-record')
    throw new Error('print aborted')
  }))
  markedDuringPrint = false
  expect(() => printPaperElement(paper)).toThrow('print aborted')
  expect(markedDuringPrint).toBe(true)
  expect(paper.hasAttribute('data-print-record')).toBe(false)
})

it('已签署历史版本展开后支持单版独立缩放与清洁打印', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  render(
    <ClinicalDocumentPage
      {...props}
      allowRevision={false}
      detail={detail}
      workingDocument={content}
    />,
  )

  const historySummary = screen.getByText('第 1 次签署')
  await user.click(historySummary)
  const historyItem = historySummary.closest('li')!
  const historyPaper = within(historyItem).getByRole('article')
  expect(historyPaper.getAttribute('data-emr-paper-mode')).toBe('clean')
  expect(historyPaper.getAttribute('data-emr-paper-zoom')).toBe('100')

  await user.click(within(historyItem).getByRole('button', { name: '放大病历' }))
  expect(historyPaper.getAttribute('data-emr-paper-zoom')).toBe('110')

  let printedTarget: HTMLElement | null = null
  vi.stubGlobal('print', vi.fn(() => {
    printedTarget = document.querySelector('[data-print-record]')
  }))
  await user.click(within(historyItem).getByRole('button', { name: '打印病历' }))
  expect(printedTarget).toBe(historyPaper)
  expect(historyPaper.hasAttribute('data-print-record')).toBe(false)
})

it('完诊纠错修订表单在清洁预览下保留必填修订原因，且体格检查修改时实时切换体征条去重', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const vitals = {
    temperatureC: 36.8,
    pulseBpm: 72,
    respirationBpm: 16,
    bloodPressure: { systolicMmHg: 122, diastolicMmHg: 78 },
    oxygenSaturationPct: 99,
  }
  const completedWithVitals: DoctorCaseDetail = {
    ...detail,
    presentation: {
      chiefComplaint: '头晕一周。',
      summary: '站立头晕。',
      vitalSigns: vitals,
    },
    clinicalDocument: {
      signed: [{
        ...signed(1),
        content: {
          ...content,
          physicalExamination: '分诊生命体征：T 36.8 °C，P 72 次/分，R 16 次/分，BP 122/78 mmHg，SpO₂ 99%。',
        },
      }],
    },
  }

  render(
    <ClinicalDocumentPage
      {...props}
      allowRevision
      detail={completedWithVitals}
      formalCorrectionMode
      workingDocument={completedWithVitals.clinicalDocument!.signed[0]!.content}
    />,
  )

  // 初始体格检查含分诊生命体征文本，不重复展示体征条；改写为纯查体结论后实时出现体征条
  const revisionForm = screen.getByRole('form', { name: /修订病历|更正/ })
  const paper = within(revisionForm).getByRole('article')
  expect(within(paper).queryByRole('group', { name: '生命体征' })).toBeNull()
  const examTextarea = within(revisionForm).getByLabelText('体格检查')
  await user.clear(examTextarea)
  await user.type(examTextarea, '双肺呼吸音清，心律齐。')
  expect(within(paper).getByRole('group', { name: '生命体征' }).textContent).toContain('122/78')

  // 切到清洁预览后，必填修订原因位于纸张外部且不被 cm-emr-edit-only 隐藏
  await user.click(screen.getByRole('button', { name: '预览' }))
  expect(paper.getAttribute('data-emr-paper-mode')).toBe('clean')
  const reasonField = within(revisionForm).getByLabelText('修订原因')
  expect(reasonField.closest('.cm-emr-edit-only')).toBeNull()
  expect(reasonField.closest('article')).toBeNull()
})

it('#1079 印象诊断实时同步待签诊断草稿并保持主诊置顶，点击来源芯片打开 SourceWindow 关闭后恢复输入光标与选区', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const changeset = assistantNoteChangeset()
  changeset.groups.push({
    ...changeset.groups[0]!,
    groupId: 'grp-dx-1',
    groupKind: 'diagnosis-set',
    stepNo: 2,
    createdSeq: 2,
    payload: {
      items: [
        { rowId: 'dx-2', catalogItemId: 'dx-dm', role: 'secondary', verificationStatus: 'provisional' },
        { rowId: 'dx-1', catalogItemId: 'dx-cad', role: 'primary', verificationStatus: 'confirmed' },
      ],
    },
    lockedFieldPaths: [],
    agentDrafts: [],
  })

  render(
    <ClinicalDocumentPage
      {...props}
      detail={{ ...inProgressDetail, clinicalDocument: { signed: [] } }}
      diagnosisCatalog={[
        { id: 'dx-cad', code: 'I25.1', system: 'http://hl7.org/fhir/sid/icd-10', nameZh: '冠状动脉粥样硬化性心脏病', nameEn: 'CAD', version: 1 },
        { id: 'dx-dm', code: 'E11.9', system: 'http://hl7.org/fhir/sid/icd-10', nameZh: '2型糖尿病', nameEn: 'Type 2 diabetes', version: 1 },
      ]}
      workingDocument={blankDocument}
    />,
    { initialChangeset: changeset },
  )

  const impression = document.querySelector('[data-clinical-document-section="impression-diagnosis"]')!
  const items = within(impression as HTMLElement).getAllByRole('listitem')
  expect(items.map(el => el.textContent)).toEqual([
    expect.stringContaining('1. 冠状动脉粥样硬化性心脏病'),
    expect.stringContaining('2. 2型糖尿病'),
  ])

  // 在主诉输入框内定位光标和选区，点击填写岛内来源芯片打开 SourceWindow，按 Esc 关闭后无损恢复焦点与选区
  const chiefInput = screen.getByLabelText('主诉') as HTMLInputElement
  chiefInput.focus()
  chiefInput.setSelectionRange(1, 4)
  const ccActions = screen.getByTestId('draft-field-actions-clinicalNote.chiefComplaint')
  const sourceChip = within(ccActions).getByRole('button', { name: '助手' })
  fireEvent.pointerDown(sourceChip)
  await user.click(sourceChip)
  expect(screen.getByRole('dialog', { name: '来源' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '来源' })).toBeNull())
  expect(document.activeElement).toBe(chiefInput)
  expect(chiefInput.selectionStart).toBe(1)
  expect(chiefInput.selectionEnd).toBe(4)
})

it('#1124 病历页「按轻症观察结案」单轨填入居家观察与红旗预警模板并起草无需用药，专病或已开单病例自动隐藏', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const recorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const mildDetail: DoctorCaseDetail = {
    ...inProgressDetail,
    clinicalDocument: { signed: [] },
    consultation: { turns: [], version: 1 },
  }

  // 1. 空白处置/随访：直接写入可编辑模板并同步起草 medication-conclusion
  const mounted = render(
    <ClinicalDocumentPage {...props} detail={mildDetail} workingDocument={blankDocument} />,
    { recorder },
  )
  const trigger = screen.getByRole('button', { name: '按轻症观察结案' })
  expect(trigger.hasAttribute('data-agent-responsibility')).toBe(true)
  await user.click(trigger)
  await waitFor(() => {
    const groups = recorder.current?.getChangeset()?.groups ?? []
    const note = groups.find(group => group.groupKind === 'clinical-note')
    const noMed = groups.find(group => group.groupKind === 'medication-conclusion')
    expect(String(note?.payload.disposition ?? '')).toContain('居家观察')
    expect(String(note?.payload.followUp ?? '')).toContain('红旗预警')
    expect(noMed?.payload).toEqual({ decision: 'no-medication' })
  })
  mounted.unmount()

  // 2. 专病同诊复核号别自动隐藏入口
  const specialistView = render(
    <ClinicalDocumentPage {...props} detail={{ ...mildDetail, requiresSameVisitReview: true }} workingDocument={blankDocument} />,
  )
  expect(screen.queryByRole('button', { name: '按轻症观察结案' })).toBeNull()
  specialistView.unmount()

  // 3. 已有未取消检查申请自动隐藏入口
  const labView = render(
    <ClinicalDocumentPage
      {...props}
      detail={{
        ...mildDetail,
        laboratoryRequests: {
          draftVersion: 1,
          reportingSupported: true,
          requests: [{
            catalogItemId: 'lab-cbc',
            id: 'req-1',
            indicationCode: 'fever',
            previousReports: [],
            serviceRequestId: 'sr-1',
            serviceRequestVersion: '1',
            status: 'issued',
            taskId: 't-1',
            taskVersion: '1',
            version: 1,
          }],
        },
      }}
      workingDocument={blankDocument}
    />,
  )
  expect(screen.queryByRole('button', { name: '按轻症观察结案' })).toBeNull()
  labView.unmount()
})

it('#1124 病历页「按轻症观察结案」遇到已有手写处置或随访时绝不静默覆盖，明确提供保留/追加/替换三项选择', async () => {
  const user = userEvent.setup()
  const { props } = setup()
  const mildDetail: DoctorCaseDetail = {
    ...inProgressDetail,
    clinicalDocument: { signed: [] },
    consultation: { turns: [], version: 1 },
  }
  const handwrittenDoc: ClinicalDocumentContent = {
    ...blankDocument,
    disposition: '医生手写处置：注意多饮水。',
  }

  // 保留现有内容：保护手写处置、仅补全空白随访，并同步起草无需用药
  const keepRecorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const keepView = render(
    <ClinicalDocumentPage {...props} detail={mildDetail} workingDocument={handwrittenDoc} />,
    { recorder: keepRecorder },
  )
  await user.click(screen.getByRole('button', { name: '按轻症观察结案' }))
  const keepDialog = await screen.findByRole('dialog', { name: '处置或随访已有手写内容' })
  expect(keepRecorder.current?.edits ?? []).toHaveLength(0)
  await user.click(within(keepDialog).getByRole('button', { name: '保留现有内容' }))
  await waitFor(() => {
    const groups = keepRecorder.current?.getChangeset()?.groups ?? []
    const note = groups.find(group => group.groupKind === 'clinical-note')
    const noMed = groups.find(group => group.groupKind === 'medication-conclusion')
    expect(note?.payload.disposition).toBe('医生手写处置：注意多饮水。')
    expect(String(note?.payload.followUp ?? '')).toContain('红旗预警')
    expect(noMed?.payload).toEqual({ decision: 'no-medication' })
  })
  keepView.unmount()

  // 追加模板：在手写处置末尾换行追加模板
  const appendRecorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const appendView = render(
    <ClinicalDocumentPage {...props} detail={mildDetail} workingDocument={handwrittenDoc} />,
    { recorder: appendRecorder },
  )
  await user.click(screen.getByRole('button', { name: '按轻症观察结案' }))
  const appendDialog = await screen.findByRole('dialog', { name: '处置或随访已有手写内容' })
  await user.click(within(appendDialog).getByRole('button', { name: '追加模板' }))
  await waitFor(() => {
    const note = appendRecorder.current?.getChangeset()?.groups.find(group => group.groupKind === 'clinical-note')
    expect(String(note?.payload.disposition ?? '')).toContain('医生手写处置：注意多饮水。\n暂无需药物治疗')
  })
  appendView.unmount()

  // 替换为模板：显式确认后替换
  const replaceRecorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const replaceView = render(
    <ClinicalDocumentPage {...props} detail={mildDetail} workingDocument={handwrittenDoc} />,
    { recorder: replaceRecorder },
  )
  await user.click(screen.getByRole('button', { name: '按轻症观察结案' }))
  const replaceDialog = await screen.findByRole('dialog', { name: '处置或随访已有手写内容' })
  await user.click(within(replaceDialog).getByRole('button', { name: '替换为模板' }))
  await waitFor(() => {
    const note = replaceRecorder.current?.getChangeset()?.groups.find(group => group.groupKind === 'clinical-note')
    expect(String(note?.payload.disposition ?? '')).toMatch(/^暂无需药物治疗/)
  })
  replaceView.unmount()

  // 未防抖落库的本地手写修改：选择「保留现有内容」时必须把新编辑写入变更集，不得回退到旧服务端值
  const unflushedChangeset = assistantNoteChangeset()
  const unflushedNoteGroup = unflushedChangeset.groups.find(group => group.groupKind === 'clinical-note')!
  unflushedNoteGroup.payload = { disposition: '旧处置内容。' }
  unflushedNoteGroup.agentDrafts = []
  unflushedNoteGroup.lockedFieldPaths = ['clinicalNote.disposition']
  const unflushedRecorder: { current: OutpatientChangesetTestRecorder | null } = { current: null }
  const unflushedView = render(
    <ClinicalDocumentPage {...props} detail={mildDetail} workingDocument={blankDocument} />,
    { initialChangeset: unflushedChangeset, recorder: unflushedRecorder },
  )
  const dispositionField = screen.getByLabelText('处置') as HTMLTextAreaElement
  fireEvent.change(dispositionField, { target: { value: '刚手写的新处置，尚未触发防抖保存。' } })
  await user.click(screen.getByRole('button', { name: '按轻症观察结案' }))
  const unflushedDialog = await screen.findByRole('dialog', { name: '处置或随访已有手写内容' })
  await user.click(within(unflushedDialog).getByRole('button', { name: '保留现有内容' }))
  await waitFor(() => {
    const note = unflushedRecorder.current?.getChangeset()?.groups.find(group => group.groupKind === 'clinical-note')
    expect(note?.payload.disposition).toBe('刚手写的新处置，尚未触发防抖保存。')
    expect(String(note?.payload.followUp ?? '')).toContain('红旗预警')
  })
  unflushedView.unmount()
})

it('无已签病历的在诊病例转为已完诊只读态时稳定返回 null，不触发 React Hook 数量异常', () => {
  const { props } = setup()
  const unsignedInProgress: DoctorCaseDetail = {
    ...inProgressDetail,
    clinicalDocument: undefined,
    encounter: { ...inProgressDetail.encounter, status: 'in-progress' },
  }
  const unsignedCompleted: DoctorCaseDetail = {
    ...unsignedInProgress,
    encounter: { ...unsignedInProgress.encounter, status: 'completed' },
  }
  const view = render(
    <ClinicalDocumentPage {...props} detail={unsignedInProgress} workingDocument={blankDocument} />,
  )
  expect(screen.getByRole('button', { name: '按轻症观察结案' })).toBeTruthy()
  view.rerender(
    <ClinicalDocumentPage {...props} detail={unsignedCompleted} workingDocument={blankDocument} />,
  )
  expect(screen.queryByRole('button', { name: '按轻症观察结案' })).toBeNull()
})
