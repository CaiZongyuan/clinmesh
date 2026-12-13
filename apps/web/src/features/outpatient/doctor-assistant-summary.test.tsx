// @vitest-environment jsdom
import {
  coreEncounterCompletionItemCodeSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema, type ClinicalDocumentContent,
  type EncounterCompletionItem, type EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ComponentProps, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { getWorkspaceMessages } from '../../shell/workspace-i18n.ts'
import { DoctorPreparationProvider } from './doctor-preparation-state.tsx'
import { DoctorAssistantSummary } from './doctor-assistant-summary.tsx'

const messages = getWorkspaceMessages('zh-CN')

const baseDocument: ClinicalDocumentContent = {
  chiefComplaint: '发热三天。', historyOfPresentIllness: '三天前发热，最高体温 38.5℃。',
  priorMedicalHistory: '既往体健。', familyHistory: '父亲患高血压。', allergyHistory: '药物过敏史待核实。', physicalExamination: '双肺呼吸音清。', auxiliaryExamination: '',
  assessment: '发热，待查。', disposition: '门诊观察。', followUp: '症状加重及时复诊。',
}

const detail = doctorCaseDetailSchema.parse({
  registrationNumber: null,
  caseId: 'case-stack', taskId: 'task-stack', taskVersion: '1', status: 'first-visit',
  patient: { id: 'patient-stack', identifier: 'CM-SYN-STACK', name: '合成建议栈患者', birthDate: '1988-03-16',
    gender: 'female', synthetic: true, versionId: '1' },
  encounter: { id: 'encounter-stack', versionId: '1', status: 'in-progress' },
  presentation: { chiefComplaint: '发热三天。', summary: '发热三天。', vitalSigns: {
    bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, oxygenSaturationPct: 98,
    pulseBpm: 96, respirationBpm: 20, temperatureC: 38.5,
  } },
  consultation: { turns: [], version: 1 }, priorFacts: [], allergies: [],
  clinicalDocument: { draft: { ...baseDocument, assessment: '上呼吸道感染。', version: 1, updatedAt: '2026-10-15T09:00:00+08:00' }, signed: [] },
})

type CoreCompletionCode = (typeof coreEncounterCompletionItemCodeSchema.options)[number]

const completionExpectations: Record<CoreCompletionCode, [EncounterCompletionItem['status'], EncounterCompletionItem['target'], string]> = {
  'primary-diagnosis-confirmed': ['incomplete', 'diagnosis', '尚未确认主诊断'],
  'clinical-document-signed': ['incomplete', 'clinical-document', '尚未签署病历'],
  'required-reports-acknowledged': ['complete', 'laboratory', '已查阅必需报告'],
  'medication-conclusion-recorded': ['complete', 'medication-conclusion', '已记录用药结论'],
  'no-pending-drafts': ['complete', 'clinical-document', '无待处理草稿'],
  'disposition-complete': ['complete', 'clinical-document', '处置方案已完成'],
  'follow-up-complete': ['complete', 'clinical-document', '随访已安排'],
}

function completionPreview(overrides: Partial<Record<EncounterCompletionItem['code'], EncounterCompletionItem['status']>> = {}): EncounterCompletionPreview {
  return encounterCompletionPreviewSchema.parse({
    canComplete: false, encounterId: detail.encounter.id, encounterVersion: '1',
    items: Object.entries(completionExpectations).map(([code, [status, target, statusText]]) => ({
      code, target, statusText, status: overrides[code as EncounterCompletionItem['code']] ?? status,
    })),
  })
}

type CompletionView = ComponentProps<typeof DoctorAssistantSummary>['completion']
function completionView(overrides: Partial<CompletionView> = {}): CompletionView {
  return { data: undefined, isLoading: false, error: null, refetch: vi.fn(), ...overrides }
}

const clients: QueryClient[] = []
function mountSummary(props: Partial<ComponentProps<typeof DoctorAssistantSummary>> = {}): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  const tree: ReactNode = (
    <DoctorPreparationProvider detail={props.detail ?? detail} enabled scope="workspace:epoch:doctor" inputRevision="1">
      <DoctorAssistantSummary completion={completionView()} detail={detail} clinicalDocument={baseDocument}
        locale="zh-CN" messages={messages} scope="workspace:epoch:doctor" {...props} />
    </DoctorPreparationProvider>
  )
  return render(<QueryClientProvider client={client}>{tree}</QueryClientProvider>)
}

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  clients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
})

it.each([
  completionView({ data: completionPreview() }),
  completionView({ isLoading: true }),
  completionView({ error: new Error('合成网络错误') }),
])('头部仅显示生命体征与专病入口，完诊清单统一归底部（%j）', completion => {
  const onNavigateToCompletionTarget = vi.fn()
  const view = mountSummary({ completion, onNavigateToCompletionTarget })
  expect(screen.getByText('体温 38.5℃ · 脉搏 96 · 呼吸 20 · 血压 118/76 · 血氧 98%')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /完诊清单/ })).toBeNull()
  expect(screen.queryByRole('region', { name: messages.encounterCompletionChecklist })).toBeNull()
  expect(view.container.querySelector('[data-slot="skeleton"]')).toBeNull()
  expect(screen.queryByText(messages.suggestionLoadFailed)).toBeNull()
  expect(onNavigateToCompletionTarget).not.toHaveBeenCalled()
})

it('完诊后只保留生命体征，不显示完诊清单和助手行', () => {
  const completedDetail = { ...detail, encounter: { ...detail.encounter, status: 'completed' } }
  mountSummary({ completion: completionView({ data: completionPreview() }), detail: completedDetail })
  expect(screen.getByText('体温 38.5', { exact: false })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /完诊清单/ })).toBeNull()
  expect(screen.queryByRole('region', { name: messages.assistantPrepared })).toBeNull()
})
function stubDiseasePacks(): void {
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/disease-packs')) {
      return Response.json({ evaluatedAt: '2026-11-28T10:00:00+08:00', packs: [{
        activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: null, forbiddenActions: [], localizations: {},
        manualOverride: null, manualOverrideVersion: 0, matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [],
        packId: 'pack-a', packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'sp', stages: [], status: 'active', titleEn: 'Pack A', titleZh: '甲包', version: '1',
      }], subjectId: detail.caseId, subjectKind: 'outpatient' })
    }
    return new Response('{}', { status: 500 })
  })
  vi.stubGlobal('fetch', stub)
}

it('事实行末尾有「专病包 n」，打开后可关闭', async () => {
  stubDiseasePacks()
  mountSummary({ completion: completionView({ data: completionPreview() }) })
  const button = await screen.findByRole('button', { name: /专病包 1/ })
  expect(screen.queryByRole('button', { name: /完诊清单/ })).toBeNull()
  const user = userEvent.setup()
  await user.click(button)
  await user.click(screen.getByRole('button', { name: '本次停用' }))
  expect(screen.getByRole('button', { name: '确认关闭' }).hasAttribute('data-agent-responsibility')).toBe(true)
})

it('完诊后只读时专病包按钮仍在，但不提供关闭与手动启用', async () => {
  stubDiseasePacks()
  const completedDetail = { ...detail, encounter: { ...detail.encounter, status: 'completed' } }
  mountSummary({ completion: completionView({ data: completionPreview() }), detail: completedDetail })
  await userEvent.setup().click(await screen.findByRole('button', { name: /专病包 1/ }))
  expect(screen.getByText('甲包')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
  expect(screen.queryByRole('button', { name: '本次停用' })).toBeNull()
  expect(screen.queryByRole('button', { name: '确认关闭' })).toBeNull()
  expect(screen.queryByRole('button', { name: /手动启用/ })).toBeNull()
})
