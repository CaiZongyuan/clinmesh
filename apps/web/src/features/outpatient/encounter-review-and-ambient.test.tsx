// @vitest-environment jsdom
import { useAmbientRecordControls } from './consultation-record.tsx'
import type {
  ClinicalChangesetGroupView,
  ClinicalChangesetSignPreviewResult,
  ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type { EncounterReviewResponse } from '@clinmesh/contracts/encounter-review'
import type { DoctorCaseDetail } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClinicalSignBar } from '../clinical-proposal/index.ts'
import { useEncounterReviewStore } from './encounter-review-store.ts'
import { EncounterReviewWindow } from './encounter-review-window.tsx'
import { FaceToFaceScribePanel } from './face-to-face-scribe-panel.tsx'
import { OutpatientTestChangesetProvider, type OutpatientChangesetTestRecorder } from './outpatient-changeset.test-support.tsx'
import { captureEditableFocusSnapshot } from './source-window.tsx'

const NOW = '2026-12-15T09:15:00+08:00'
const DIGEST = 'a'.repeat(64)
const SESSION_UUID = '00000000-0000-4000-8000-000000001013'
const clients: QueryClient[] = []

function wrap(ui: React.ReactElement, options?: {
  initialChangeset?: ClinicalChangesetView | null
  recorder?: { current: OutpatientChangesetTestRecorder | null }
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <OutpatientTestChangesetProvider
          initialChangeset={options?.initialChangeset ?? null}
          recorder={options?.recorder}
          subjectId="case-1013"
        >
          {ui}
        </OutpatientTestChangesetProvider>
      </QueryClientProvider>,
    ),
  }
}

function makeNoteGroup(overrides: Partial<ClinicalChangesetGroupView> = {}): ClinicalChangesetGroupView {
  return {
    groupId: 'grp-note-1',
    groupKind: 'clinical-note',
    investigationKind: null,
    orderAction: null,
    stepNo: 1,
    createdSeq: 1,
    status: 'draft',
    executionBinding: 'internal-command',
    payload: {},
    lockedFieldPaths: [],
    agentDrafts: [],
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
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeChangeset(groups: ClinicalChangesetGroupView[], rev = 2): ClinicalChangesetView {
  return {
    changesetId: 'cs-1013',
    patientId: 'pat-1013',
    subjectKind: 'outpatient',
    subjectId: 'case-1013',
    rev,
    status: 'open',
    attentionReason: null,
    lastPreviewRev: null,
    lastPreviewAt: null,
    openedByActorId: 'doc-1',
    closedReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    groups,
  }
}

beforeEach(() => {
  useEncounterReviewStore.getState().reset()
})

afterEach(() => {
  cleanup()
  useEncounterReviewStore.getState().reset()
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

function sampleEncounterReview(): EncounterReviewResponse {
  return {
    caseId: 'case-1013',
    encounterId: 'enc-1013',
    patientName: '沈明辉',
    paused: false,
    activeTriggerStatus: 'idle',
    timeline: [
      {
        id: 'tl-1',
        at: '2026-12-15T09:00:00+08:00',
        actorKind: 'patient',
        actorLabel: '沈明辉（患者）',
        category: 'previsit',
        title: '诊前预问诊主诉',
        body: '近 3 周快走或爬两层楼时胸骨后发紧，停下休息 5 分钟缓解。',
        sourceRef: 'PrevisitSession/pv-1',
      },
      {
        id: 'tl-2',
        at: '2026-12-15T09:05:00+08:00',
        actorKind: 'doctor',
        actorLabel: '接诊医生',
        category: 'ambient-scribe',
        title: '面诊口述查体记录',
        body: '双肺呼吸音清，心律齐，未闻及病理性杂音。',
        speaker: 'doctor',
        examLane: true,
        sourceRef: 'AmbientScribeSegment/amb-1:1',
      },
    ],
    recordChanges: [
      {
        id: 'chg-hpi',
        field: 'presentIllness',
        fieldLabel: '现病史',
        at: '2026-12-15T09:06:00+08:00',
        actorLabel: '临床助手',
        sourceKind: 'ambient-trigger',
        status: 'pending-review',
        currentValue: '近 3 周活动后胸闷。',
        proposedValue: '近 3 周快走或爬两层楼时胸骨后发紧伴轻度气短，休息 5 分钟缓解。',
        rationale: '结合诊间补问更新劳力诱因与持续时间',
        sourceQuote: '每次快走或者爬两层楼胸口发紧，休息五分钟好转。',
        sourceReferences: ['ConsultationTurn/t-2'],
        draftId: 'draft-hpi-1',
        groupId: 'grp-note-1',
      },
    ],
    agentWorkLog: [
      {
        runId: 'run-1',
        caseId: 'case-1013',
        source: 'ambient-trigger',
        triggerKind: 'consultation-answer',
        triggerLabel: '诊间新问答',
        status: 'failed',
        startedAt: '2026-12-15T09:06:00+08:00',
        finishedAt: '2026-12-15T09:06:04+08:00',
        toolCalls: [{ name: 'clinical_changeset_propose', status: 'error', summary: '模型响应超时' }],
        affectedFields: ['clinicalNote.presentIllness'],
        summary: '后台整理失败，可一键重试。',
        errorMessage: '上游模型调用超时',
        canRetry: true,
      },
    ],
    adviceRuns: [{ trigger: '接诊', factVersion: 7, startedAt: '2026-12-15T09:04:00+08:00', status: 'failed', failureReason: '未生成建议' }],
    adviceHistory: [
      {
        patientId: 'pat-1013',
        encounterId: 'enc-1013',
        packId: 'coronary-chest-pain',
        packVersion: '2026.1',
        revision: 2,
        recordedAt: '2026-12-15T09:10:00+08:00',
        respondent: 'self',
        sessionId: SESSION_UUID,
        complaint: { answerId: 'a-1', turn: 1, quote: '快走时胸骨后发紧', version: 1 },
        evidence: [{
          factId: 'f-cta',
          recordId: 'rec-cta-1',
          label: '外院冠脉 CTA',
          value: 'LAD 近段中重度狭窄约 75–80%',
          version: '1',
          external: true,
          sourceLabel: '外院已采信资料',
        }],
        guidance: {
          title: '结合已采信外院冠脉 CTA 与劳力性胸痛表现，优先评估功能学缺血并完善血脂及心电图',
          explanation: '最新已核实外院 CTA 显示 LAD 近段 75–80% 狭窄。',
          limitation: '仍需结合本院静息心电图及实验室血脂结果综合决策。',
          clause: 'ESC 2024 CCS §4.2',
          changeReason: '采信外院冠脉 CTA 报告后由初诊风险评估升级为狭窄分层评估',
          previousVersion: 1,
          guidelineRefs: [{
            sourceId: 'esc-ccs-2024',
            title: '2024 ESC 慢性冠脉综合征管理指南',
            version: '2024',
            section: '4.2 诊断与风险分层',
            clause: 'Class I, Level B',
            quote: '对典型劳力性胸痛合并冠脉近段显著狭窄患者应完成客观缺血及危险因素评估。',
          }],
        },
      },
      {
        patientId: 'pat-1013',
        encounterId: 'enc-1013',
        packId: 'coronary-chest-pain',
        packVersion: '2026.1',
        revision: 1,
        recordedAt: '2026-12-15T09:01:00+08:00',
        respondent: 'self',
        sessionId: SESSION_UUID,
        complaint: { answerId: 'a-1', turn: 1, quote: '快走时胸骨后发紧', version: 1 },
        evidence: [],
        guidance: {
          title: '初诊劳力性胸痛风险评估',
          explanation: '依据诊前自述，先安排基础静息心电图与血脂。',
          limitation: '尚无已采信外院影像或本院报告。',
          clause: 'ESC 2024 CCS §3.1',
        },
      },
    ],
  }
}

describe('#1013 四视图诊疗回顾、面诊记录与 A4 签批预览', () => {
  it('病历标题按后台整理运行记录显示完成时间与字段数，不混入较新的对话', async () => {
    const data = sampleEncounterReview()
    const run = data.agentWorkLog.find(item => item.source === 'ambient-trigger')!
    data.agentWorkLog = [
      { ...run, source: 'assistant-chat', startedAt: NOW },
      { ...run, status: 'completed', canRetry: false, finishedAt: '2026-12-15T09:06:04+08:00' },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)))
    function Title() {
      return useAmbientRecordControls(data.caseId, { enabled: true, zh: true }).toolbar
    }
    wrap(<Title />)
    const completed = await screen.findByLabelText('已整理 1 个字段')
    expect(completed.textContent).toContain('09:06')
    expect(completed.tagName).toBe('TIME')
    expect(completed.textContent).not.toContain('已整理')
    await userEvent.click(completed)
    expect(screen.getByText('已整理 1 个字段')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '查看变化' }))
    expect(useEncounterReviewStore.getState()).toMatchObject({ open: true, tab: 'record-changes', caseId: data.caseId })
  })

  it('DR-07 四视图诊疗回顾仅展示持久记录、支持切换、放大还原及关闭恢复中栏光标', async () => {
    const user = userEvent.setup()
    let retried = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/his/v1/doctor/cases/case-1013/encounter-review') {
        return Response.json(sampleEncounterReview())
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-1013/ambient-trigger/retry') {
        retried += 1
        return Response.json({ caseId: 'case-1013', paused: false })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
    }))

    const noteEditor = document.createElement('textarea')
    noteEditor.value = '医生正在书写现病史文本'
    document.body.append(noteEditor)
    noteEditor.focus()
    noteEditor.setSelectionRange(3, 7)
    const restoreTarget = captureEditableFocusSnapshot(noteEditor)

    const initialChangeset = makeChangeset([makeNoteGroup({
      payload: { presentIllness: '近 3 周活动后胸闷。' },
      lockedFieldPaths: ['clinicalNote.presentIllness'],
      agentDrafts: [{
        draftId: 'draft-hpi-1',
        fieldPath: 'clinicalNote.presentIllness',
        kind: 'suggestion',
        value: '近 3 周快走或爬两层楼时胸骨后发紧伴轻度气短，休息 5 分钟缓解。',
        proposedByActorId: 'actor-clinician-assistant',
        proposedByPractitionerRoleId: null,
        turnId: 'turn-amb-1',
        proposedAt: '2026-12-15T09:06:00+08:00',
        sourceReferences: [],
        stale: false,
        staleReason: null,
        staleDetectedAt: null,
        precheck: {
          status: 'passed',
          cdsEvaluated: true,
          checkedAt: NOW,
          issues: [],
        },
      }],
    })])
    const recorder = { current: null as OutpatientChangesetTestRecorder | null }

    try {
      wrap(
        <EncounterReviewWindow caseId="case-1013" patientName="沈明辉" locale="zh-CN" />,
        { initialChangeset, recorder },
      )
      act(() => {
        useEncounterReviewStore.getState().openReview({
          caseId: 'case-1013',
          tab: 'timeline',
          restoreTarget,
        })
      })

      const dialog = await screen.findByRole('dialog', { name: '诊疗回顾' })
      expect((await within(dialog).findAllByText('面诊口述查体记录')).length).toBeGreaterThanOrEqual(1)
      expect(within(dialog).getByText('口述查体通道')).toBeTruthy()

      // 放大 / 还原窗口
      await user.click(within(dialog).getByRole('button', { name: '放大窗口' }))
      expect(dialog.getAttribute('data-maximized')).toBe('true')
      await user.click(within(dialog).getByRole('button', { name: '还原窗口' }))
      expect(dialog.getAttribute('data-maximized')).toBe('false')

      expect(within(dialog).queryByRole('button', { name: /暂停后台整理|立即整理/ })).toBeNull()
      await user.click(within(dialog).getByRole('tab', { name: /病历变化/ }))
      const changeDetail = await within(dialog).findByTestId('encounter-review-change-detail')
      expect(changeDetail.textContent).toContain('医生当前内容')
      expect(changeDetail.textContent).toContain('助手新建议')
      expect(within(changeDetail).queryByRole('button', { name: /采纳助手建议|保留我的内容/ })).toBeNull()
      expect(recorder.current?.edits).toEqual([])

      await user.click(within(dialog).getByRole('tab', { name: /助手工作记录/ }))
      const runDetail = await within(dialog).findByTestId('encounter-review-agent-run-detail')
      expect(runDetail.textContent).toContain('上游模型调用超时')
      expect(runDetail.textContent).toContain('输入事实版本 · 未知')
      expect(within(runDetail).queryByRole('button', { name: '重试整理' })).toBeNull()
      await user.click(within(dialog).getByRole('button', { name: /诊疗建议 · 接诊/ }))
      expect(runDetail.textContent).toContain('输入事实版本 · 7')
      expect(runDetail.textContent).toContain('未生成建议')
      expect(retried).toBe(0)

      await user.click(within(dialog).getByRole('tab', { name: /建议与依据/ }))
      const adviceDetail = await within(dialog).findByTestId('encounter-review-advice-detail')
      expect(adviceDetail.textContent).toContain('2024 ESC 慢性冠脉综合征管理指南')
      expect(within(adviceDetail).queryByRole('button', { name: '为什么这样建议？' })).toBeNull()

      await user.click(within(dialog).getByRole('button', { name: /第 1 版/ }))
      expect(within(adviceDetail).queryByRole('button', { name: '为什么这样建议？' })).toBeNull()
      expect(adviceDetail.textContent).toContain('历史版本为只读快照')

      // 点击「返回工作台」关闭弹窗并恢复中栏 textarea 光标与选区
      await user.click(within(dialog).getByRole('button', { name: '返回工作台' }))
      expect(screen.queryByRole('dialog', { name: '诊疗回顾' })).toBeNull()
      expect(document.activeElement).toBe(noteEditor)
      expect(noteEditor.selectionStart).toBe(3)
      expect(noteEditor.selectionEnd).toBe(7)
    } finally {
      noteEditor.remove()
    }
  })

  it('FaceToFaceScribePanel 支持连续双说话人原话录入、口述查体仅限医生勾选，且不含音频文件上传 UI', async () => {
    const user = userEvent.setup()
    const savedSegments: Array<{ caseId: string; speaker: string; text: string; examLane: boolean }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/voice/config') {
        return Response.json({
          sttProvider: 'unavailable',
          ttsProvider: 'unavailable',
          sttAvailable: false,
          ttsAvailable: false,
          browserFallbackAllowed: false,
          ttsOptions: [],
          serverTokenConfigured: false,
          policyDisabled: false,
          defaultVoice: null,
          sampleRate: 16_000,
          voices: [],
        })
      }
      if (url.pathname === '/api/his/v1/voice/ambient-scribe') {
        return Response.json({
          session: null,
          segments: savedSegments.map((seg, idx) => ({
            id: `seg-${idx + 1}`,
            sessionId: 'amb-manual',
            seq: idx + 1,
            streamId: 'manual',
            text: seg.text,
            finalized: true,
            speaker: seg.speaker,
            examLane: seg.examLane,
            timing: { status: 'unknown' },
          })),
        })
      }
      if (url.pathname === '/api/his/v1/voice/ambient-scribe/manual-segment') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input: { caseId: string; speaker: string; text: string; examLane: boolean } }
        savedSegments.push(body.input)
        return Response.json({
          auditId: 'aud-1',
          requestId: 'req-1',
          effects: [],
          warnings: [],
          data: {
            session: null,
            segments: savedSegments.map((seg, idx) => ({
              id: `seg-${idx + 1}`,
              sessionId: 'amb-manual',
              seq: idx + 1,
              streamId: 'manual',
              text: seg.text,
              finalized: true,
              speaker: seg.speaker,
              examLane: seg.examLane,
              timing: { status: 'unknown' },
            })),
          },
        })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
    }))

    const consultation: NonNullable<DoctorCaseDetail['consultation']> = {
      mode: 'face-to-face',
      turns: [],
      version: 1,
    }

    wrap(
      <FaceToFaceScribePanel
        caseId="case-1013"
        consultation={consultation}
        locale="zh-CN"
        patientName="沈明辉"
        readOnly={false}
      />,
    )

    // 严禁出现音频文件上传入口
    expect(document.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByText(/上传百炼/)).toBeNull()

    // 患者说话人时，「口述查体」复选框禁用
    const examCheckbox = screen.getByRole('checkbox', { name: '标记为医生口述查体' })
    expect(examCheckbox.getAttribute('aria-disabled') === 'true' || (examCheckbox as HTMLInputElement).disabled).toBe(true)

    const textarea = screen.getByRole('textbox', { name: '输入面对面原话' })
    await user.type(textarea, '最近爬三楼胸口发闷。')
    await user.click(screen.getByRole('button', { name: '记录' }))
    await waitFor(() => expect(savedSegments).toHaveLength(1))
    expect(savedSegments[0]).toMatchObject({ caseId: 'case-1013', speaker: 'patient', text: '最近爬三楼胸口发闷。', examLane: false })

    // 切换医生并勾选口述查体，连续录入两条医生发言不被交替限制阻塞
    await user.click(screen.getByRole('button', { name: '医生发言' }))
    await user.click(examCheckbox)
    await user.type(textarea, '听诊双肺呼吸音清，心律齐。')
    await user.click(screen.getByRole('button', { name: '记录' }))
    await waitFor(() => expect(savedSegments).toHaveLength(2))
    expect(savedSegments[1]).toMatchObject({ caseId: 'case-1013', speaker: 'doctor', text: '听诊双肺呼吸音清，心律齐。', examLane: true })
  })

  it('ClinicalSignBar 门诊签批预览采用 A4 纸面病历排版并保留报告合并复核确认', async () => {
    const user = userEvent.setup()
    const changeset = makeChangeset([makeNoteGroup({
      groupId: 'grp-note-paper',
      payload: { chiefComplaint: '反复劳力性胸骨后发紧 3 周', presentIllness: '快走及上楼诱发，休息 5 分钟缓解。' },
      lockedFieldPaths: ['clinicalNote.chiefComplaint'],
    })], 3)

    const previewResult: ClinicalChangesetSignPreviewResult = {
      changesetId: 'cs-1013',
      subjectKind: 'outpatient',
      subjectId: 'case-1013',
      rev: 3,
      selectedGroupIds: ['grp-note-paper'],
      payloadDigest: DIGEST,
      checkedAt: NOW,
      canSign: true,
      degraded: false,
      degradedMessage: null,
      requiresSummaryConfirmation: true,
      unadoptedAgentDraftCount: 0,
      expectedVersions: { 'Encounter/enc-1013': '1' },
      reportReview: {
        groupId: 'grp-note-paper',
        reports: [{ reportId: 'rep-ecg-1', version: '1', name: '静息 12 导联心电图', revision: 1 }],
      },
      groups: [{
        groupId: 'grp-note-paper',
        groupKind: 'clinical-note',
        investigationKind: null,
        orderAction: null,
        stepNo: 1,
        executionBinding: 'internal-command',
        catalogOperationId: 'outpatient.record.sign',
        commandOperation: 'outpatient.clinical-document.sign',
        payloadSha256: DIGEST,
        status: 'ready',
        issues: [],
        unadoptedAgentDraftCount: 0,
      }],
    }
    const onPreviewSign = vi.fn(async () => previewResult)
    const onSign = vi.fn(async () => ({}))

    wrap(
      <ClinicalSignBar
        changeset={changeset}
        locale="zh-CN"
        onApproveActionProposals={vi.fn(async () => ({ results: [] }))}
        onPreviewSign={onPreviewSign}
        onRejectActionProposal={vi.fn(() => Promise.reject(new Error('not used')))}
        onSign={onSign}
        paperMeta={{
          departmentName: '心血管内科门诊',
          practitionerName: '林医生',
          patientName: '沈明辉',
          patientGender: '男',
          patientAge: '56 岁',
          registrationNumber: 'MZ-20261215-001',
          visitKind: '初诊',
        }}
        pendingActionProposals={[]}
      />,
    )

    await user.click(screen.getByRole('button', { name: '核对门诊病历' }))
    const dialog = await screen.findByRole('alertdialog', { name: '签署前核对' })
    const paper = dialog.querySelector('[data-clinical-sign-paper="true"]')
    expect(paper).not.toBeNull()
    expect(paper?.textContent).toContain('ClinMesh 医疗中心')
    expect(paper?.textContent).toContain('沈明辉')
    expect(paper?.textContent).toContain('心血管内科门诊')
    expect(paper?.textContent).toContain('医生签字：[待签署 · 林医生]')
    expect(dialog.textContent).toContain('本次签署同时复核以下最新报告')
    expect(dialog.textContent).toContain('静息 12 导联心电图')

    const signBtn = within(dialog).getByRole('button', { name: /复核 1 份报告并签署/ })
    await user.click(signBtn)
    await waitFor(() => expect(onSign).toHaveBeenCalledWith(expect.objectContaining({
      confirmReportReview: true,
      selectedGroupIds: ['grp-note-paper'],
    })))
  })

  it('DR-07 旧版缺少运行与签署来源时标未知，按快照展示建议且不重复判断与缺失项', async () => {
    const review = sampleEncounterReview()
    review.agentWorkLog = []
    delete review.adviceRuns
    review.recordChanges = [{
      id: 'signed:old:assessment', field: 'assessment', fieldLabel: '评估', at: NOW,
      sourceKind: 'unknown', status: 'unknown', actorLabel: '医生签署 · 第 1 版 · 未知', currentValue: '病历原文',
    }]
    const revision = review.adviceHistory.find(item => item.revision === 2)!
    revision.general = { judgment: '保存的判断', questions: ['当时的补问'], missing: ['采集时间'] }
    revision.guidance.explanation = '保存的判断'
    revision.guidance.limitation = '采集时间'
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(review)))
    const user = userEvent.setup()
    useEncounterReviewStore.getState().openReview({ caseId: review.caseId, tab: 'record-changes' })
    wrap(<EncounterReviewWindow caseId={review.caseId} locale="zh-CN" patientName={review.patientName} />)
    const detail = await screen.findByTestId('encounter-review-change-detail')
    expect(detail.textContent).toContain('未知')
    expect(detail.textContent).not.toContain('医生手写')
    await user.click(screen.getByRole('tab', { name: /助手工作记录/ }))
    expect(screen.getByText('未知')).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: /建议与依据/ }))
    const advice = within(screen.getByTestId('encounter-review-advice-detail'))
    expect(advice.getByText('保存的判断')).toBeTruthy()
    expect(advice.getByText('当时的补问')).toBeTruthy()
    expect(advice.getByText('采集时间')).toBeTruthy()
  })

  it('病历变化详情去重同名状态/来源标签，并展示具名 actorLabel', async () => {
    const user = userEvent.setup()
    const review: EncounterReviewResponse = {
      ...sampleEncounterReview(),
      recordChanges: [
        {
          id: 'chg-manual-1',
          field: 'assessment',
          fieldLabel: '评估',
          at: '2026-12-15T09:08:00+08:00',
          actorLabel: '医生签署 · 第 1 版',
          sourceKind: 'doctor-edit',
          status: 'manual',
          currentValue: '劳力性胸闷待查。',
        },
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(review)))
    useEncounterReviewStore.getState().openReview({ caseId: 'case-1013', tab: 'record-changes' })
    wrap(<EncounterReviewWindow caseId="case-1013" locale="zh-CN" patientName="沈明辉" />)
    const detail = await screen.findByTestId('encounter-review-change-detail')
    await waitFor(() => expect(within(detail).getByText('医生签署 · 第 1 版')).toBeTruthy())
    // status='manual' 与 sourceKind='doctor-edit' 中文标签均为「医生手写」，详情头只渲染一次
    expect(within(detail).getAllByText('医生手写')).toHaveLength(1)
    await user.keyboard('{Escape}')
  })

  it('A7 失败、暂缓与存在缺口时不误报“已整理 0 个字段”，为所有可恢复状态展示重试按钮并区分查询失败', async () => {
    const user = userEvent.setup()
    const base = sampleEncounterReview()
    const deferredData: EncounterReviewResponse = {
      ...base,
      activeTriggerStatus: 'deferred',
      turnProgress: { completed: 1, total: 2, pending: 0, failed: 1, failedTurnIndices: [2], failedTurnIds: ['turn-p2'] },
      agentWorkLog: [{
        ...base.agentWorkLog[0]!,
        status: 'deferred',
        outcome: 'deferred-doctor-edit',
        affectedFields: [],
        summary: '已提取 1/2 轮问诊信息，第 2 轮超时，原始问答已保存',
        errorMessage: undefined,
      }],
    }
    const retryBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/ambient-trigger/retry')) return Response.json(deferredData)
      retryBodies.push(JSON.parse(String(init?.body)))
      return Response.json({ caseId: base.caseId, paused: false })
    }))
    function Probe() {
      const ambient = useAmbientRecordControls(base.caseId, { enabled: true, zh: true })
      return (
        <div>
          {ambient.toolbar}
          <div data-testid="source-d2">{ambient.fieldSource('historyOfPresentIllness', '现病史', 'draft-2')}</div>
        </div>
      )
    }
    wrap(<Probe />)
    const retryBtn = await screen.findByTestId('ambient-retry-btn')
    expect(retryBtn).toBeTruthy()
    await user.click(screen.getByLabelText('已暂缓写入'))
    expect(screen.getByText('已提取 1/2 轮问诊信息，第 2 轮超时，原始问答已保存')).toBeTruthy()
    expect(screen.queryByText('已整理 0 个字段')).toBeNull()
    await user.click(screen.getByRole('button', { name: '重试第 2 轮' }))
    await waitFor(() => expect(retryBodies).toEqual([{ turnId: 'turn-p2' }]))
    await user.click(retryBtn)
    await waitFor(() => expect(retryBodies).toEqual([{ turnId: 'turn-p2' }, {}]))

    // 查询异常与整理异常明确区分，且不误报字段数
    cleanup()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })))
    wrap(<Probe />)
    expect(await screen.findByTestId('ambient-query-error')).toBeTruthy()
    expect(screen.queryByTestId('ambient-retry-btn')).toBeNull()
  })

  it('A7 部分内容未写入时保留后端说明，不显示成全部整理完成', async () => {
    const user = userEvent.setup()
    const base = sampleEncounterReview()
    const summary = '已提出 现病史 待审病历建议（另有 1 条未通过出处校验已过滤）'
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...base,
      activeTriggerStatus: 'idle',
      agentWorkLog: [{
        ...base.agentWorkLog[0]!, status: 'needs-review', outcome: 'partial-applied',
        affectedFields: ['presentIllness'], summary, errorMessage: undefined,
      }],
    })))
    function Probe() {
      return useAmbientRecordControls(base.caseId, { enabled: true, zh: true }).toolbar
    }
    wrap(<Probe />)
    await user.click(await screen.findByLabelText('部分内容未写入'))
    expect(screen.getByText(summary)).toBeTruthy()
    expect(screen.queryByText('已整理 1 个字段')).toBeNull()
    expect(screen.getByTestId('ambient-retry-btn')).toBeTruthy()
  })

  it('A7 fieldSource 按 draftId 精确匹配多条同字段草稿来源', async () => {
    const data: EncounterReviewResponse = {
      ...sampleEncounterReview(),
      recordChanges: [
        {
          id: 'chg-1', field: 'presentIllness', fieldLabel: '现病史', at: NOW,
          actorLabel: '助手', sourceKind: 'ambient-trigger', status: 'pending-review',
          currentValue: '', proposedValue: '一', sourceQuote: '第一条原话', draftId: 'draft-1',
        },
        {
          id: 'chg-2', field: 'presentIllness', fieldLabel: '现病史', at: NOW,
          actorLabel: '助手', sourceKind: 'ambient-trigger', status: 'pending-review',
          currentValue: '', proposedValue: '二', sourceQuote: '第二条原话', draftId: 'draft-2',
        },
      ],
    }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)))
    function Probe() {
      const ambient = useAmbientRecordControls(data.caseId, { enabled: true, zh: true })
      return (
        <div>
          <div data-testid="src-1">{ambient.fieldSource('historyOfPresentIllness', '现病史', 'draft-1')}</div>
          <div data-testid="src-2">{ambient.fieldSource('historyOfPresentIllness', '现病史', 'draft-2')}</div>
          <div data-testid="src-missing">{ambient.fieldSource('historyOfPresentIllness', '现病史', 'draft-3')}</div>
        </div>
      )
    }
    wrap(<Probe />)
    await waitFor(() => {
      expect(screen.getByTestId('src-1').textContent).toBe('第一条原话')
      expect(screen.getByTestId('src-2').textContent).toBe('第二条原话')
    })
    // 找不到对应草稿时不借用同字段其他草稿的原话
    expect(screen.getByTestId('src-missing').textContent).toBe('')
  })

  it('A8 诊疗回顾渲染月经史与孕产史中文标签并展示候选结果与覆盖范围提示，且保持只读', async () => {
    const data = sampleEncounterReview()
    data.agentWorkLog = [{
      ...data.agentWorkLog[0]!,
      status: 'needs-review',
      outcome: 'partial-applied',
      errorMessage: undefined,
      affectedFields: ['menstrualHistory', 'obstetricHistory'],
      candidateOutcomes: [
        { field: 'menstrualHistory', status: 'submitted', reason: 'submitted' },
        { field: 'obstetricHistory', status: 'filtered', reason: 'reproductive-quote-required' },
      ],
      coverage: {
        totalProposalsGenerated: 2,
        proposalsProcessed: 2,
        truncatedProposals: false,
        totalSpeechSegments: 70,
        speechSegmentsIncluded: 60,
        totalExternalFacts: 0,
        externalFactsIncluded: 0,
        batchesRun: 3,
        truncated: true,
        note: '本轮听写片段覆盖 60/70 条，其余未纳入本批',
      },
      summary: '已提出 月经史 待审病历建议',
    }]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)))
    const user = userEvent.setup()
    useEncounterReviewStore.getState().openReview({ caseId: data.caseId, tab: 'agent-work' })
    wrap(<EncounterReviewWindow caseId={data.caseId} locale="zh-CN" patientName={data.patientName} />)
    const detail = await screen.findByTestId('encounter-review-agent-run-detail')
    await waitFor(() => {
      expect(detail.textContent).toContain('月经史')
      expect(detail.textContent).toContain('孕产史')
      expect(detail.textContent).toContain('缺少明确月经或孕产原话')
      expect(detail.textContent).toContain('本轮听写片段覆盖 60/70 条')
    })
    expect(within(detail).queryByRole('button', { name: /重试整理|暂停/ })).toBeNull()
    await user.keyboard('{Escape}')
  })
})
