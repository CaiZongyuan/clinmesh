// @vitest-environment jsdom
import { cleanup, render as renderComponent, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import userEvent from '@testing-library/user-event'
import type { ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { checkClinicalDocumentQualityRequestSchema, clinicalDocumentQualityControlStateSchema, type ClinicalDocumentQualityControlState } from '@clinmesh/contracts/his'
import { afterEach, expect, it, vi } from 'vitest'
import { ClinicalDocumentPage, type ClinicalDocumentPageActions } from './clinical-document-page.tsx'
import { DoctorDraftMarksProvider, DoctorDraftScope } from './doctor-draft-fields.tsx'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'

const clients: QueryClient[] = []
function render(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const view = renderComponent(<QueryClientProvider client={client}>{element}</QueryClientProvider>)
  return { ...view, rerender: (next: ReactElement) => view.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>) }
}
afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})
const content: ClinicalDocumentContent = {
  chiefComplaint: '头晕一周。', historyOfPresentIllness: '起立时明显。', priorMedicalHistory: '既往高血压。',
  familyHistory: '父亲患高血压。', allergyHistory: '无已知过敏。', physicalExamination: '查体正常。',
  menstrualHistory: '患者自述月经规律。', obstetricHistory: '患者自述从未妊娠。',
  auxiliaryExamination: '暂无检查。', assessment: '初步评估。', disposition: '门诊随访。', followUp: '加重及时就诊。',
}
const signed = (revisionNumber: number) => ({
  bundleId: `bundle-${revisionNumber}`, compositionId: `composition-${revisionNumber}`, compositionVersion: '1',
  content: { ...content, assessment: `第 ${revisionNumber} 版评估。` }, documentId: `document-${revisionNumber}`,
  provenanceId: `provenance-${revisionNumber}`, revisionNumber, signedAt: '2026-10-16T09:00:00+08:00',
  ...(revisionNumber > 1 ? { revisionReason: `第 ${revisionNumber} 次核对。` } : {}),
})
const detail: DoctorCaseDetail = {
  registrationNumber: null,
  allergies: [], caseId: 'synthetic-case', encounter: { id: 'encounter', status: 'in-progress', versionId: '1' },
  patient: { id: 'patient', identifier: 'SYNTHETIC', name: '合成患者', gender: 'female', birthDate: '1990-01-01', synthetic: true, versionId: '1' },
  presentation: null, priorFacts: [], status: 'first-visit', taskId: 'task', taskVersion: '1',
  clinicalDocument: { signed: [signed(2), signed(1), signed(3)] },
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
  const reasonInput = within(form).getByLabelText<HTMLTextAreaElement>('修订原因')
  expect(reasonInput.value).toBe('诊断更新')
  await user.clear(reasonInput)
  await user.type(reasonInput, '待核对原因。')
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
  rerender(<ClinicalDocumentPage {...props} detail={{ ...detail, clinicalDocument: { signed: [] } }} />)
  expect(screen.queryByRole('region', { name: '签署历史' })).toBeNull()
  expect(screen.getByRole('form', { name: '结构化病历' })).toBeTruthy()
})

it('merges collapsed reproductive history fields without duplicate labels, restores focus and keeps nonblank values expanded', async () => {
  stubReadyQualityFetch()
  const user = userEvent.setup()
  const { actions, props } = setup()
  const blankReproductive: ClinicalDocumentContent = { ...content, menstrualHistory: '', obstetricHistory: '' }
  const maleDetail: DoctorCaseDetail = {
    ...detail,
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
  expect(within(form).queryByText(/可留空|默认免填/)).toBeNull()
  expect(form.querySelector('[data-clinical-document-field="chiefComplaint"] [data-required-indicator]')?.textContent).toBe('*')
  expect(form.querySelector('[data-clinical-document-field="familyHistory"] [data-required-indicator]')).toBeNull()
  expect(form.querySelector('[data-clinical-document-field="allergyHistory"] [data-required-indicator]')).toBeNull()
  const disclosure = form.querySelector('[data-reproductive-history-disclosure]')!
  expect(disclosure.getAttribute('data-reproductive-history-disclosure')).toBe('collapsed')
  expect(within(disclosure as HTMLElement).getByText('月经史、孕产史').classList.contains('text-muted-foreground')).toBe(true)
  expect(form.querySelector('[data-clinical-document-field="allergyHistory"]')!.compareDocumentPosition(disclosure)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(disclosure.compareDocumentPosition(form.querySelector('[data-clinical-document-field="physicalExamination"]')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(within(form).getByLabelText('月经史').closest('[hidden]')).toBeTruthy()
  expect(within(form).getByLabelText('孕产史').closest('[hidden]')).toBeTruthy()

  const expandButton = within(form).getByRole('button', { name: /展开/ })
  await user.click(expandButton)
  expect(disclosure.getAttribute('data-reproductive-history-disclosure')).toBe('expanded')
  expect(within(form).queryByText(/可留空|默认免填/)).toBeNull()
  expect(disclosure.querySelectorAll('[data-required-indicator]')).toHaveLength(0)
  for (const label of ['月经史', '孕产史']) {
    expect(within(disclosure as HTMLElement).getByText(label).classList.contains('text-muted-foreground')).toBe(true)
  }
  const menstrualInput = within(form).getByLabelText<HTMLTextAreaElement>('月经史')
  const obstetricInput = within(form).getByLabelText<HTMLTextAreaElement>('孕产史')
  expect(menstrualInput.closest('[hidden]')).toBeNull()
  expect(obstetricInput.closest('[hidden]')).toBeNull()
  expect(document.activeElement).toBe(menstrualInput)
  expect(within(disclosure as HTMLElement).getAllByText('月经史')).toHaveLength(1)
  expect(within(disclosure as HTMLElement).getAllByText('孕产史')).toHaveLength(1)

  await user.click(within(disclosure as HTMLElement).getByRole('button', { name: '收起' }))
  expect(disclosure.getAttribute('data-reproductive-history-disclosure')).toBe('collapsed')
  expect(document.activeElement).toBe(within(form).getByRole('button', { name: /展开/ }))

  rerender(<ClinicalDocumentPage {...props} detail={maleDetail} workingDocument={{ ...blankReproductive, menstrualHistory: '补充记录。' }} />)
  expect(disclosure.getAttribute('data-reproductive-history-disclosure')).toBe('expanded')
  expect(within(disclosure as HTMLElement).queryByRole('button', { name: '收起' })).toBeNull()

  const signedBlank = { ...signed(1), content: blankReproductive }
  rerender(<ClinicalDocumentPage {...props} detail={{ ...maleDetail, clinicalDocument: { signed: [signedBlank] } }} workingDocument={blankReproductive} />)
  const revisionForm = screen.getByRole('form', { name: '修订病历版本' })
  expect(within(revisionForm).queryByText(/可留空|默认免填/)).toBeNull()
  expect(within(revisionForm).getByLabelText('修订原因').closest('[data-slot="field"]')!.querySelector('[data-required-indicator]')?.textContent).toBe('*')
  expect(within(revisionForm).getByLabelText('家族史').closest('[data-slot="field"]')!.querySelector('[data-required-indicator]')).toBeNull()
  const revisionDisclosure = revisionForm.querySelector('[data-reproductive-history-disclosure]')!
  expect(revisionDisclosure.getAttribute('data-reproductive-history-disclosure')).toBe('collapsed')
  expect(within(revisionForm).getByLabelText('过敏史').compareDocumentPosition(revisionDisclosure)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(revisionDisclosure.compareDocumentPosition(within(revisionForm).getByLabelText('体格检查'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  const collapsedReason = within(revisionForm).getByLabelText('修订原因')
  await user.clear(collapsedReason)
  await user.type(collapsedReason, '折叠状态下核对。')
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

it('treats auxiliary examination as optional during initial signing and post-sign revision', async () => {
  stubReadyQualityFetch()
  const user = userEvent.setup()
  const { actions, props } = setup()
  const blankAuxiliary: ClinicalDocumentContent = { ...content, auxiliaryExamination: '' }
  const unsignedDetail: DoctorCaseDetail = { ...detail, clinicalDocument: { signed: [] } }
  const { rerender } = render(<ClinicalDocumentPage {...props} detail={unsignedDetail} workingDocument={blankAuxiliary} />)

  const draftForm = screen.getByRole('form', { name: '结构化病历' })
  const draftAuxInput = within(draftForm).getByLabelText<HTMLTextAreaElement>('辅助检查')
  expect(draftAuxInput.required).toBe(false)
  expect(draftForm.querySelector('[data-clinical-document-field="auxiliaryExamination"] [data-required-indicator]')).toBeNull()
  await user.click(within(draftForm).getByRole('button', { name: '签署病历' }))
  expect(actions.prepareSign.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ auxiliaryExamination: '' }))

  const signedBlankAux = { ...signed(1), content: blankAuxiliary }
  rerender(<ClinicalDocumentPage {...props} detail={{ ...detail, clinicalDocument: { signed: [signedBlankAux] } }} workingDocument={blankAuxiliary} />)
  const revisionForm = screen.getByRole('form', { name: '修订病历版本' })
  const revisionAuxInput = within(revisionForm).getByLabelText<HTMLTextAreaElement>('辅助检查')
  expect(revisionAuxInput.required).toBe(false)
  expect(revisionAuxInput.closest('[data-slot="field"]')!.querySelector('[data-required-indicator]')).toBeNull()
  const blankAuxReason = within(revisionForm).getByLabelText('修订原因')
  await user.clear(blankAuxReason)
  await user.type(blankAuxReason, '无辅助检查时补充评估。')
  await user.click(within(revisionForm).getByRole('button', { name: '提交病历修订' }))
  const dialog = screen.getByRole('alertdialog', { name: '确认提交病历修订' })
  await user.click(within(dialog).getByRole('button', { name: '确认提交修订' }))
  expect(actions.revise.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    document: expect.objectContaining({ auxiliaryExamination: '' }),
    reason: '无辅助检查时补充评估。',
  }))
})

it('allows leaving disposition and follow-up blank when signing v1 while keeping assessment required', async () => {
  stubReadyQualityFetch()
  const user = userEvent.setup()
  const { actions, props } = setup()
  const blankPlan: ClinicalDocumentContent = { ...content, disposition: '', followUp: '' }
  const unsignedDetail: DoctorCaseDetail = { ...detail, clinicalDocument: { signed: [] } }
  render(<ClinicalDocumentPage {...props} detail={unsignedDetail} workingDocument={blankPlan} />)

  const draftForm = screen.getByRole('form', { name: '结构化病历' })
  const dispositionInput = within(draftForm).getByLabelText<HTMLTextAreaElement>('处置')
  const followUpInput = within(draftForm).getByLabelText<HTMLTextAreaElement>('随访')
  const assessmentInput = within(draftForm).getByLabelText<HTMLTextAreaElement>('评估')
  expect(dispositionInput.required).toBe(false)
  expect(followUpInput.required).toBe(false)
  expect(assessmentInput.required).toBe(true)
  expect(draftForm.querySelector('[data-clinical-document-field="disposition"] [data-required-indicator]')).toBeNull()
  expect(draftForm.querySelector('[data-clinical-document-field="followUp"] [data-required-indicator]')).toBeNull()
  expect(draftForm.querySelector('[data-clinical-document-field="assessment"] [data-required-indicator]')?.textContent).toBe('*')

  await user.click(within(draftForm).getByRole('button', { name: '签署病历' }))
  expect(actions.prepareSign.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ disposition: '', followUp: '' }))
})

it('renders mutually exclusive status alerts across initial sign, saved revision, and pending revision draft', () => {
  const { actions, props } = setup()
  const bothSucceeded: ClinicalDocumentPageActions = {
    ...actions,
    revise: { ...actions.revise, success: true },
    sign: { ...actions.sign, success: true },
  }
  const latestSigned = signed(3)
  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      actions={bothSucceeded}
      detail={{ ...detail, clinicalDocument: { signed: [signed(1), signed(2), latestSigned] } }}
      workingDocument={latestSigned.content}
    />,
  )

  expect(screen.getByText('病历修订已保存')).toBeTruthy()
  expect(screen.queryByText('病历已签署')).toBeNull()
  expect(screen.queryByText('存在待签署的病历修订草稿')).toBeNull()

  const pendingDraft = {
    ...latestSigned.content,
    assessment: '修订草稿新评估。',
    auxiliaryExamination: '高敏肌钙蛋白 I 升高。',
    updatedAt: '2026-10-16T10:15:00+08:00',
    version: 4,
  }
  rerender(
    <ClinicalDocumentPage
      {...props}
      actions={bothSucceeded}
      detail={{ ...detail, clinicalDocument: { draft: pendingDraft, signed: [signed(1), signed(2), latestSigned] } }}
      workingDocument={pendingDraft}
    />,
  )

  expect(screen.getByText('存在待签署的病历修订草稿')).toBeTruthy()
  expect(screen.getByText(/当前修订草稿有 2 项变更/)).toBeTruthy()
  expect(screen.queryByText('病历已签署')).toBeNull()
  expect(screen.queryByText('病历修订已保存')).toBeNull()
})

it('highlights only modified fields in the post-sign revision form with diff badges, live updates, and assistant borders', () => {
  const { props } = setup()
  const latestSigned = signed(1)
  const revisionDraft = {
    ...latestSigned.content,
    assessment: '结合心电图及肌钙蛋白，考虑 NSTEMI。',
    auxiliaryExamination: '12 导联心电图：V2-V5 ST 压低。',
    updatedAt: '2026-10-16T10:20:00+08:00',
    version: 2,
  }
  const onSeen = vi.fn()
  render(
    <DoctorDraftMarksProvider>
      <DoctorDraftScope caseId={detail.caseId} kind="record" locale="zh-CN" revision={1}>
        <ClinicalDocumentPage
          {...props}
          detail={{ ...detail, clinicalDocument: { draft: revisionDraft, signed: [latestSigned] } }}
          updates={{
            fields: { auxiliaryExamination: 1 },
            onSeen,
            viewedMilliseconds: new Map(),
          }}
          workingDocument={revisionDraft}
        />
      </DoctorDraftScope>
    </DoctorDraftMarksProvider>,
  )

  const form = screen.getByRole('form', { name: '修订病历版本' })
  const auxField = form.querySelector<HTMLElement>('[data-clinical-document-field="auxiliaryExamination"]')!
  const assessmentField = form.querySelector<HTMLElement>('[data-clinical-document-field="assessment"]')!
  const chiefField = form.querySelector<HTMLElement>('[data-clinical-document-field="chiefComplaint"]')!
  const reasonInput = within(form).getByLabelText('修订原因')

  expect(auxField.getAttribute('data-clinical-document-revised')).toBe('true')
  expect(within(auxField).getByText('已更新')).toBeTruthy()
  expect(auxField.querySelector('[data-agent-draft-source="assistant"]')).not.toBeNull()
  expect(auxField.querySelector('[data-clinical-document-update]')).not.toBeNull()

  expect(assessmentField.getAttribute('data-clinical-document-revised')).toBe('true')
  expect(within(assessmentField).getByTestId('emr-revision-diff-badge-assessment').textContent).toBe('已修订')
  expect(assessmentField.querySelector('[data-agent-draft-source="assistant"]')).not.toBeNull()

  expect(chiefField.getAttribute('data-clinical-document-revised')).toBeNull()
  expect(within(chiefField).queryByText('已修订')).toBeNull()
  expect(chiefField.querySelector('[data-agent-draft-source="assistant"]')).toBeNull()

  expect(reasonInput.closest('[data-agent-draft-source="assistant"]')).toBeNull()
})

it('renders the A4 hospital paper template with vitals, primary-first Western diagnoses (no TCM), insert dialog, clean view toggle, and formal sign preview', async () => {
  const user = userEvent.setup()
  const { actions, props } = setup()
  const onDocumentChange = vi.fn()
  const onOpenDiagnosis = vi.fn()
  const detailedUnsigned: DoctorCaseDetail = {
    ...detail,
    registrationNumber: 'OP202612140038',
    presentation: {
      chiefComplaint: '活动后胸痛 3 天。',
      summary: '活动后胸痛。',
      vitalSigns: {
        bloodPressure: { diastolicMmHg: 92, systolicMmHg: 146 },
        oxygenSaturationPct: 98,
        pulseBpm: 88,
        respirationBpm: 18,
        temperatureC: 36.6,
      },
    },
    diagnosis: {
      draftVersion: 1,
      confirmation: {
        confirmedAt: '2026-12-14T14:20:00+08:00',
        id: 'conf-1',
        provenanceId: 'prov-1',
        revisionNumber: 1,
        entries: [
          {
            catalogItemId: 'diag-sec',
            code: 'I10.x04',
            conditionId: 'cond-2',
            conditionVersion: '1',
            display: '原发性高血压 2 级',
            role: 'secondary',
            system: 'https://clinmesh.example.com/icd-10',
            verificationStatus: 'confirmed',
          },
          {
            catalogItemId: 'diag-pri',
            code: 'I20.000',
            conditionId: 'cond-1',
            conditionVersion: '1',
            display: '不稳定性心绞痛',
            role: 'primary',
            system: 'https://clinmesh.example.com/icd-10',
            verificationStatus: 'provisional',
          },
          {
            catalogItemId: 'diag-refuted',
            code: 'J06.900',
            conditionId: 'cond-3',
            conditionVersion: '1',
            display: '急性上呼吸道感染',
            role: 'secondary',
            system: 'https://clinmesh.example.com/icd-10',
            verificationStatus: 'refuted',
          },
        ],
      },
    },
    clinicalDocument: { signed: [] },
  }
  const paperMeta = {
    departmentName: '心血管内科门诊',
    hospitalName: 'ClinMesh 附属示范医院',
    practitionerName: '张明远',
  }

  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      detail={detailedUnsigned}
      onDocumentChange={onDocumentChange}
      onOpenDiagnosis={onOpenDiagnosis}
      paperMeta={paperMeta}
    />,
  )

  expect(screen.getByText('ClinMesh 附属示范医院')).toBeTruthy()
  expect(screen.getByText('门诊病历')).toBeTruthy()
  expect(screen.getByText('OP202612140038')).toBeTruthy()
  expect(screen.getByText('心血管内科门诊')).toBeTruthy()
  expect(screen.getByText('张明远')).toBeTruthy()
  expect(screen.getByLabelText('生命体征').textContent).toContain('146/92')
  expect(screen.queryByText(/中医诊断/)).toBeNull()

  const impressionSection = document.querySelector<HTMLElement>('[data-clinical-document-section="impression-diagnosis"]')!
  const diagItems = within(impressionSection).getAllByRole('listitem')
  expect(diagItems).toHaveLength(2)
  expect(diagItems[0]!.textContent).toContain('1. 不稳定性心绞痛')
  expect(diagItems[0]!.textContent).toContain('主诊断')
  expect(diagItems[1]!.textContent).toContain('2. 原发性高血压 2 级')
  expect(impressionSection.textContent).not.toContain('急性上呼吸道感染')

  await user.click(within(impressionSection).getByRole('button', { name: '管理本诊诊断' }))
  expect(onOpenDiagnosis).toHaveBeenCalledTimes(1)

  await user.click(screen.getByRole('button', { name: '插入诊断' }))
  const insertDialog = screen.getByRole('dialog', { name: '插入西医诊断' })
  await user.click(within(insertDialog).getByRole('button', { name: '插入到评估（2）' }))
  expect(onDocumentChange).toHaveBeenCalledWith(expect.objectContaining({
    assessment: expect.stringContaining('1. 不稳定性心绞痛（I20.000）［主诊 · 初步诊断］'),
  }))

  await user.click(screen.getByRole('button', { name: '清洁预览' }))
  expect(document.querySelector('[data-emr-paper-mode]')?.getAttribute('data-emr-paper-mode')).toBe('clean')
  expect(screen.getByRole('form', { name: '结构化病历' })).toBeTruthy()

  rerender(
    <ClinicalDocumentPage
      {...props}
      actions={{
        ...actions,
        prepareSign: {
          ...actions.prepareSign,
          data: {
            commitToken: 'commit-1',
            document: { content },
            previewId: 'preview-1',
          },
        },
      }}
      detail={detailedUnsigned}
      onDocumentChange={onDocumentChange}
      paperMeta={paperMeta}
    />,
  )

  const signDialog = screen.getByRole('alertdialog', { name: '确认签署病历' })
  expect(within(signDialog).getByText('ClinMesh 附属示范医院')).toBeTruthy()
  expect(within(signDialog).getByText('不稳定性心绞痛', { exact: false })).toBeTruthy()
  expect(within(signDialog).queryByText(/电子病历已签章生效/)).toBeNull()
  expect(within(signDialog).getByText('待确认签署')).toBeTruthy()
  expect(within(signDialog).getByRole('button', { name: '确认签署病历' }).getAttribute('data-agent-confirm')).toBe('确认签署病历')
})

it('resets InsertDiagnosisDialog selection on controlled re-open without nested buttons and syncs revision-mode insertion without premature signed seal', async () => {
  const user = userEvent.setup()
  const { actions, props } = setup()
  const onDocumentChange = vi.fn()
  const baseSignedWithDiagnoses: DoctorCaseDetail = {
    ...detail,
    registrationNumber: 'OP202612140099',
    diagnosis: {
      draftVersion: 1,
      confirmation: {
        id: 'diag-rev-1',
        confirmedAt: '2026-12-14T09:15:00+08:00',
        provenanceId: 'prov-diag-1',
        revisionNumber: 1,
        entries: [
          {
            catalogItemId: 'diag-pri',
            code: 'I20.000',
            conditionId: 'cond-1',
            conditionVersion: '1',
            display: '不稳定性心绞痛',
            role: 'primary',
            system: 'https://clinmesh.example.com/icd-10',
            verificationStatus: 'provisional',
          },
        ],
      },
    },
  }

  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      actions={{
        ...actions,
        save: { error: null, hasUnsavedChanges: false, onSubmit: vi.fn(), pending: false, success: false },
      }}
      detail={baseSignedWithDiagnoses}
      onDocumentChange={onDocumentChange}
    />,
  )

  // Open InsertDiagnosisDialog, filter by query, close, add a second diagnosis, then re-open
  await user.click(screen.getByRole('button', { name: '插入诊断' }))
  const firstDialog = screen.getByRole('dialog', { name: '插入西医诊断' })
  // No nested <button> inside <button>
  expect(firstDialog.querySelector('button button')).toBeNull()
  await user.type(within(firstDialog).getByLabelText('筛选编码或诊断名称'), '心绞痛')
  await user.click(within(firstDialog).getByRole('button', { name: '取消' }))

  const updatedWithTwoDiagnoses: DoctorCaseDetail = {
    ...baseSignedWithDiagnoses,
    diagnosis: {
      draftVersion: 2,
      confirmation: {
        ...baseSignedWithDiagnoses.diagnosis!.confirmation!,
        entries: [
          ...baseSignedWithDiagnoses.diagnosis!.confirmation!.entries,
          {
            catalogItemId: 'diag-sec',
            code: 'I10.x00',
            conditionId: 'cond-2',
            conditionVersion: '1',
            display: '原发性高血压 2 级',
            role: 'secondary',
            system: 'https://clinmesh.example.com/icd-10',
            verificationStatus: 'confirmed',
          },
        ],
      },
    },
  }
  rerender(
    <ClinicalDocumentPage
      {...props}
      actions={{
        ...actions,
        save: { error: null, hasUnsavedChanges: false, onSubmit: vi.fn(), pending: false, success: false },
      }}
      detail={updatedWithTwoDiagnoses}
      onDocumentChange={onDocumentChange}
    />,
  )

  await user.click(screen.getByRole('button', { name: '插入诊断' }))
  const reopenedDialog = screen.getByRole('dialog', { name: '插入西医诊断' })
  expect((within(reopenedDialog).getByLabelText('筛选编码或诊断名称') as HTMLInputElement).value).toBe('')
  expect(within(reopenedDialog).getByRole('button', { name: '插入到评估（2）' })).toBeTruthy()
  await user.click(within(reopenedDialog).getByRole('button', { name: '插入到评估（2）' }))

  const form = screen.getByRole('form', { name: '修订病历版本' })
  expect(within(form).getByLabelText<HTMLTextAreaElement>('评估').value).toContain('原发性高血压 2 级')
  expect(onDocumentChange).toHaveBeenCalledWith(expect.objectContaining({
    assessment: expect.stringContaining('原发性高血压 2 级'),
  }))

  // Default revision reason starts as 「诊断更新」 and preset chips can switch it in one click
  const revisionReasonField = within(form).getByLabelText<HTMLTextAreaElement>('修订原因')
  expect(revisionReasonField.value).toBe('诊断更新')
  await user.click(within(form).getByRole('button', { name: '补充检验检查结果' }))
  expect(revisionReasonField.value).toBe('补充检验检查结果')
  await user.click(within(form).getByRole('button', { name: '诊断更新' }))
  expect(revisionReasonField.value).toBe('诊断更新')

  await user.click(within(form).getByRole('button', { name: '提交病历修订' }))
  const revisionDialog = screen.getByRole('alertdialog', { name: '确认提交病历修订' })
  expect(within(revisionDialog).queryByText(/电子病历已签章生效/)).toBeNull()
  expect(within(revisionDialog).getByText(/待确认签署（第 4 版）/)).toBeTruthy()
  expect(within(revisionDialog).getByText('诊断更新')).toBeTruthy()
})

it('does not render duplicate vital-sign lines when physicalExamination already begins with prefilled triage vitals', () => {
  const { actions, props } = setup()
  const prefilledVitalsText = 'T 36.7 °C，P 96 次/分，R 19 次/分，BP 148/90 mmHg，SpO₂ 97%。'
  const detailWithVitals: DoctorCaseDetail = {
    ...detail,
    presentation: {
      chiefComplaint: '间断胸骨后闷痛 6 小时。',
      summary: '间断胸骨后闷痛 6 小时。',
      vitalSigns: {
        bloodPressure: { diastolicMmHg: 90, systolicMmHg: 148 },
        oxygenSaturationPct: 97,
        pulseBpm: 96,
        respirationBpm: 19,
        temperatureC: 36.7,
      },
    },
    clinicalDocument: { signed: [] },
  }

  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      detail={detailWithVitals}
      workingDocument={{ ...content, physicalExamination: prefilledVitalsText }}
    />,
  )

  // Edit mode: textarea already holds triage vitals, so no duplicate vitals strip is rendered above it
  expect(screen.queryByLabelText('生命体征')).toBeNull()
  expect(screen.getByLabelText<HTMLTextAreaElement>('体格检查').value).toBe(prefilledVitalsText)

  // Sign preview: shows the clean formatted vitals strip once and strips the duplicated prefix while preserving appended findings
  rerender(
    <ClinicalDocumentPage
      {...props}
      actions={{
        ...actions,
        prepareSign: {
          ...actions.prepareSign,
          data: {
            commitToken: 'commit-vitals',
            document: { content: { ...content, physicalExamination: `${prefilledVitalsText}\n双肺呼吸音清。` } },
            previewId: 'preview-vitals',
          },
        },
      }}
      detail={detailWithVitals}
      workingDocument={{ ...content, physicalExamination: `${prefilledVitalsText}\n双肺呼吸音清。` }}
    />,
  )

  const signDialog = screen.getByRole('alertdialog', { name: '确认签署病历' })
  const examRow = signDialog.querySelector<HTMLElement>('[data-clinical-document-field="physicalExamination"]')!
  expect(within(examRow).getByLabelText('生命体征').textContent).toContain('148/90')
  expect(examRow.textContent).toContain('双肺呼吸音清。')
  expect(examRow.textContent).not.toContain('T 36.7 °C')
})

it('automatically exits revision editing mode when a newly signed revision arrives externally (preventing accidental duplicate revision)', () => {
  const { props } = setup()
  const signedV1 = {
    bundleId: 'bundle-v1',
    compositionId: 'comp-v1',
    compositionVersion: '1',
    content,
    documentId: 'doc-v1',
    provenanceId: 'prov-v1',
    revisionNumber: 1,
    signedAt: '2026-10-16T09:00:00+08:00',
  }
  const revisedContent = {
    ...content,
    auxiliaryExamination: '高敏肌钙蛋白 I 明显升高，12 导联心电图提示 ST 段压低。',
  }
  const signedV2 = {
    bundleId: 'bundle-v2',
    compositionId: 'comp-v2',
    compositionVersion: '2',
    content: revisedContent,
    documentId: 'doc-v2',
    provenanceId: 'prov-v2',
    revisionNumber: 2,
    revisionReason: '结合最新检查检验结果更新病历',
    signedAt: '2026-10-16T09:30:00+08:00',
  }

  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      allowRevision
      defaultRevisionOpen={false}
      detail={{
        ...detail,
        clinicalDocument: {
          draft: { ...revisedContent, updatedAt: '2026-10-16T09:20:00+08:00', version: 2 },
          signed: [signedV1],
        },
      }}
      workingDocument={revisedContent}
    />,
  )

  // Revision draft opens edit mode
  expect(screen.getByRole('form', { name: '修订病历版本' })).toBeTruthy()
  expect(screen.getByText('修订中 · 基于第 1 版')).toBeTruthy()

  // Revision #2 is signed externally (e.g., via AI approval card) and server draft clears
  rerender(
    <ClinicalDocumentPage
      {...props}
      allowRevision
      defaultRevisionOpen={false}
      detail={{
        ...detail,
        clinicalDocument: {
          signed: [signedV1, signedV2],
        },
      }}
      workingDocument={revisedContent}
    />,
  )

  // Must immediately exit edit mode into clean signed view for v2
  expect(screen.queryByRole('form', { name: '修订病历版本' })).toBeNull()
  expect(screen.getByText('已签署 · 第 2 版')).toBeTruthy()
})

it('supports multi-level zoom controls (70%–150%) and isolates printable paper target with print-value mirrors', async () => {
  const user = userEvent.setup()
  const printSpy = vi.fn()
  vi.stubGlobal('print', printSpy)
  const { actions, props } = setup()
  const unsignedDetail: DoctorCaseDetail = { ...detail, clinicalDocument: { signed: [] } }

  const { rerender } = render(
    <ClinicalDocumentPage
      {...props}
      detail={unsignedDetail}
      workingDocument={content}
    />,
  )

  const primaryPaper = document.querySelector<HTMLElement>('[data-clinical-document-paper="printable"]')!
  expect(primaryPaper).not.toBeNull()
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('100')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('1')
  expect(primaryPaper.querySelector('[data-clinical-document-field="chiefComplaint"] .cm-emr-island')?.getAttribute('data-print-value')).toBe(content.chiefComplaint)
  expect(primaryPaper.querySelector('[data-clinical-document-field="historyOfPresentIllness"] .cm-emr-island')?.getAttribute('data-print-value')).toBe(content.historyOfPresentIllness)

  const zoomGroup = screen.getByRole('group', { name: '病历缩放比例' })
  const zoomOut = within(zoomGroup).getByRole('button', { name: '缩小病历' }) as HTMLButtonElement
  const zoomIn = within(zoomGroup).getByRole('button', { name: '放大病历' }) as HTMLButtonElement

  // Step down through multiple levels below 90%: 100% -> 90% -> 80% -> 70% (min disabled)
  await user.click(zoomOut)
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('90')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('0.9')

  await user.click(zoomOut)
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('80')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('0.8')

  await user.click(zoomOut)
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('70')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('0.7')
  expect(zoomOut.disabled).toBe(true)

  // Pick 125% directly from the zoom preset menu, then step to max 150%
  await user.click(within(zoomGroup).getByRole('button', { name: '病历缩放比例 70%' }))
  await user.click(await screen.findByRole('menuitemradio', { name: '125%' }))
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('125')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('1.25')
  expect(zoomOut.disabled).toBe(false)
  expect(zoomIn.disabled).toBe(false)

  await user.click(zoomIn)
  expect(primaryPaper.getAttribute('data-emr-paper-zoom')).toBe('150')
  expect(primaryPaper.style.getPropertyValue('--emr-paper-scale')).toBe('1.5')
  expect(zoomIn.disabled).toBe(true)

  // Print button triggers window.print()
  await user.click(screen.getByRole('button', { name: '打印' }))
  expect(printSpy).toHaveBeenCalledTimes(1)

  // Dialog previews and signed history copies must NOT be marked printable (avoid duplicate print targets)
  rerender(
    <ClinicalDocumentPage
      {...props}
      actions={{
        ...actions,
        prepareSign: {
          ...actions.prepareSign,
          data: { commitToken: 'tok-print', document: { content }, previewId: 'prev-print' },
        },
      }}
      detail={unsignedDetail}
      workingDocument={content}
    />,
  )
  expect(document.querySelectorAll('[data-clinical-document-paper="printable"]')).toHaveLength(1)
  expect(document.querySelectorAll('[data-clinical-document-paper="preview"]')).toHaveLength(1)
  const previewPaper = document.querySelector<HTMLElement>('[data-clinical-document-paper="preview"]')!
  expect(previewPaper.getAttribute('data-emr-paper-zoom')).toBe('100')
})
