// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DoctorCompletionActionBar } from './doctor-completion-action.tsx'

afterEach(cleanup)
it('已出均已阅时显示本人跟进在途责任并按服务端预检提交', () => {
  const onSubmit = vi.fn()
  const statusText = '已出报告已阅，3 项在途检查完诊后由本人跟进'
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit, pending: false }} basisCurrent locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} preview={{ canComplete: true, encounterId: 'enc', encounterVersion: '1', items: [
    { code: 'required-reports-acknowledged', status: 'complete', statusText, target: 'laboratory' },
  ] }} />)
  expect(screen.queryByText(statusText)).not.toBeNull()
  const review = screen.getByRole('dialog', { name: '完诊核对' })
  expect(onSubmit).not.toHaveBeenCalled()
  within(review).getByRole('button', { name: '签署并完诊' }).click()
  expect(onSubmit).toHaveBeenCalledOnce()
})
it('七项完诊清单在中央核对时呈现并可定位缺项，呈现不提交', () => {
  const onSubmit = vi.fn()
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit, pending: false }} basisCurrent locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} preview={{ canComplete: false, encounterId: 'enc', encounterVersion: '1', items: [
    { code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '尚未确认主诊断', target: 'diagnosis' },
    { code: 'clinical-document-signed', status: 'incomplete', statusText: '尚未签署', target: 'clinical-document' },
    { code: 'required-reports-acknowledged', status: 'complete', statusText: '已阅', target: 'laboratory' },
    { code: 'medication-conclusion-recorded', status: 'complete', statusText: '已记录', target: 'medication-conclusion' },
    { code: 'no-pending-drafts', status: 'complete', statusText: '无草稿', target: 'clinical-document' },
    { code: 'disposition-complete', status: 'complete', statusText: '已记录', target: 'clinical-document' },
    { code: 'follow-up-complete', status: 'complete', statusText: '已记录', target: 'clinical-document' },
  ] }} />)
  const checklist = screen.getByRole('region', { name: '完诊清单' })
  for (const name of ['主诊断', '门诊病历', '用药结论', '报告', '待提交草稿处理', '处置方案', '随访安排']) expect(within(checklist).getByText(name)).toBeTruthy()
  expect(within(checklist).getByRole('button', { name: '前往诊断完成主诊断确认' })).toBeTruthy()
  expect(onSubmit).not.toHaveBeenCalled()
})

it('DR-08 完诊列出未复核版本，主按钮定位未查看报告，已复核报告单独分组并可回看', () => {
  const onRead = vi.fn()
  render(<DoctorCompletionActionBar action={{ error: null, onSubmit: vi.fn(), pending: false }} basisCurrent
    locale="zh-CN" messages={getWorkspaceMessages('zh-CN')} onBack={vi.fn()} onNavigate={vi.fn()} onRead={onRead}
    preview={{ canComplete: false, encounterId: 'enc', encounterVersion: '1', items: [
      { code: 'required-reports-acknowledged', status: 'incomplete', statusText: '待查看必要报告', target: 'laboratory' },
    ], reports: [
      { name: '合成检验', reportId: 'lab', version: '1', revision: 2, status: '待查看' },
      { name: '合成影像', reportId: 'img', version: '1', revision: 1, status: '已查看待复核' },
      { name: '合成检查', reportId: 'exam', version: '1', revision: 1, status: '已复核' },
    ] }} />)
  expect(screen.getByText('本次签署一并复核')).toBeTruthy()
  expect(screen.getByText('第 2 版')).toBeTruthy()
  expect(screen.getByText('已查看待复核')).toBeTruthy()
  expect(screen.getByText('已复核')).toBeTruthy()
  screen.getByRole('button', { name: '回看合成检查' }).click()
  expect(onRead).toHaveBeenCalledWith('exam')
  screen.getByRole('button', { name: '还差：查看合成检验' }).click()
  expect(onRead).toHaveBeenCalledWith('lab')
})

it('轻症无用药路径在完诊清单展示初步/观察诊断文案，并在仅缺用药结论时提供带 data-agent-confirm 的确认无需用药按钮', () => {
  const onConfirmNoMedication = vi.fn()
  const detail = {
    allergies: [],
    caseId: 'case-mild-1',
    clinicalDocument: {
      signed: [{
        bundleId: 'b-1',
        compositionId: 'c-1',
        compositionVersion: '1',
        content: {
          chiefComplaint: '咳嗽 2 天。',
          historyOfPresentIllness: '偶发干咳，无发热气促。',
          priorMedicalHistory: '否认慢性病史。',
          physicalExamination: '双肺呼吸音清。',
          auxiliaryExamination: '暂未行特殊检查。',
          assessment: '轻症咳嗽待观察。',
          disposition: '暂无需药物治疗，居家观察。',
          followUp: '如症状加重或持续高热及时返院。',
        },
        documentId: 'doc-1',
        provenanceId: 'prov-1',
        revisionNumber: 1,
        signedAt: '2026-12-28T09:00:00+08:00',
      }],
    },
    diagnosis: {
      confirmation: {
        confirmedAt: '2026-12-28T09:05:00+08:00',
        entries: [{
          catalogItemId: 'diagnosis-cough',
          code: 'R05',
          conditionId: 'cond-1',
          conditionVersion: '1',
          display: '咳嗽',
          role: 'primary' as const,
          system: 'http://hl7.org/fhir/sid/icd-10',
          verificationStatus: 'provisional' as const,
        }],
        id: 'confirm-1',
        provenanceId: 'prov-2',
        revisionNumber: 1,
      },
      draftVersion: 1,
    },
    encounter: { id: 'enc-mild-1', status: 'in-progress', versionId: '2' },
    medicationConclusion: { draftVersion: 0 },
    patient: { id: 'pat-1', identifier: 'PAT-1', name: '张轻症', synthetic: true as const, versionId: '1' },
    presentation: null,
    priorFacts: [],
    registrationNumber: 'MZ-20261228-001',
    status: 'first-visit',
    taskId: 'task-1',
    taskVersion: '1',
  }

  // 1. 仅缺用药结论时，在用药结论行旁提供带 data-agent-confirm 的「确认无需用药」
  const view = render(
    <DoctorCompletionActionBar
      action={{ error: null, onSubmit: vi.fn(), pending: false }}
      basisCurrent
      confirmNoMedicationAction={{ error: null, onSubmit: onConfirmNoMedication, pending: false }}
      detail={detail}
      locale="zh-CN"
      messages={getWorkspaceMessages('zh-CN')}
      onBack={vi.fn()}
      onNavigate={vi.fn()}
      preview={{
        canComplete: false,
        canConfirmNoMedication: true,
        encounterId: 'enc-mild-1',
        encounterVersion: '2',
        items: [
          { code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '主诊断仍为初步', target: 'diagnosis' },
          { code: 'clinical-document-signed', status: 'complete', statusText: '已签署结构化病历', target: 'clinical-document' },
          { code: 'required-reports-acknowledged', status: 'complete', statusText: '必要报告已全部查看', target: 'laboratory' },
          { code: 'medication-conclusion-recorded', status: 'incomplete', statusText: '待记录用药结论', target: 'medication-conclusion' },
          { code: 'no-pending-drafts', status: 'complete', statusText: '无未处理临床草稿', target: 'clinical-document' },
          { code: 'disposition-complete', status: 'complete', statusText: '已完善处置', target: 'clinical-document' },
          { code: 'follow-up-complete', status: 'complete', statusText: '已完善随访安排', target: 'clinical-document' },
        ],
      }}
    />,
  )
  const confirmNoMedBtn = screen.getByRole('button', { name: '确认无需用药' })
  expect(confirmNoMedBtn.getAttribute('data-agent-confirm')).toBe('确认无需用药')
  expect(confirmNoMedBtn.hasAttribute('data-agent-responsibility')).toBe(true)
  confirmNoMedBtn.click()
  expect(onConfirmNoMedication).toHaveBeenCalledOnce()

  // 2. 确认无需用药后，初步主诊断在清单中呈现无用药路径可完诊文案而非伪称已确诊
  view.rerender(
    <DoctorCompletionActionBar
      action={{ error: null, onSubmit: vi.fn(), pending: false }}
      basisCurrent
      detail={{
        ...detail,
        medicationConclusion: {
          draftVersion: 1,
          noMedication: {
            authoredAt: '2026-12-28T09:06:00+08:00',
            authoredByActorId: 'actor-doc',
            authoredByPractitionerRoleId: 'role-doc',
            id: 'nomed-1',
            version: 1,
          },
        },
      }}
      locale="zh-CN"
      messages={getWorkspaceMessages('zh-CN')}
      onBack={vi.fn()}
      onNavigate={vi.fn()}
      preview={{
        canComplete: true,
        encounterId: 'enc-mild-1',
        encounterVersion: '2',
        items: [
          { code: 'primary-diagnosis-confirmed', status: 'complete', statusText: '已录初步/观察诊断（无用药路径可完诊）', target: 'diagnosis' },
          { code: 'clinical-document-signed', status: 'complete', statusText: '已签署结构化病历', target: 'clinical-document' },
          { code: 'required-reports-acknowledged', status: 'complete', statusText: '必要报告已全部查看', target: 'laboratory' },
          { code: 'medication-conclusion-recorded', status: 'complete', statusText: '已记录用药结论', target: 'medication-conclusion' },
          { code: 'no-pending-drafts', status: 'complete', statusText: '无未处理临床草稿', target: 'clinical-document' },
          { code: 'disposition-complete', status: 'complete', statusText: '已完善处置', target: 'clinical-document' },
          { code: 'follow-up-complete', status: 'complete', statusText: '已完善随访安排', target: 'clinical-document' },
        ],
      }}
    />,
  )
  expect(screen.getByText('咳嗽 R05 · 初步/观察（无用药路径可完诊）')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '确认无需用药' })).toBeNull()
})
