import { act, fireEvent } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PatientFollowup } from '@clinmesh/contracts/patient-channel'
import { createFollowupController } from '../src/followup-app.tsx'
import { unmountTree } from '../src/store.ts'

const page = crypto.randomUUID()

function buildFollowupPayload(overrides: Partial<PatientFollowup> = {}): PatientFollowup {
  return {
    workItemId: 'wi-supplement-1',
    planId: 'plan-t2dm-1',
    planTitle: '2 型糖尿病与肾脏长期随访',
    planStatus: 'active',
    workItemStatus: 'awaiting-patient',
    workItemTier: 'routine',
    consentStatus: 'consented',
    aiDisclosure: {
      assistantName: 'ClinMesh 院后随访登记',
      summary: '本次随访按医院随访规则收集信息并由医护团队人工复核。',
    },
    goals: ['HbA1c < 7.0%'],
    card: {
      protocolTitle: '2 型糖尿病与肾脏长期随访',
      timepointLabel: '第 14 天随访',
      mandatoryInPerson: false,
      collectionItems: [
        { id: 't14-hypoglycemia-check', kind: 'symptom-question', label: '是否发生低血糖', required: true },
        { id: 't14-serum-creatinine', kind: 'measurement', label: '血肌酐', required: true, unit: 'umol/L' },
        { id: 't14-systolic-bp', kind: 'measurement', label: '收缩压', required: true, unit: 'mmHg' },
      ],
      educationNodes: [],
    },
    canSubmitReply: true,
    pendingCollectionItemIds: ['t14-serum-creatinine'],
    canRequestHandoff: true,
    canWithdrawPlan: true,
    canOptOutAll: true,
    replySummary: {
      repliedAt: '2026-06-15T02:00:00.000Z',
      triageSeverity: 'routine',
      medicalGuidance: null,
      items: [
        { collectionItemId: 't14-hypoglycemia-check', label: '是否发生低血糖', answerText: '没有' },
        { collectionItemId: 't14-serum-creatinine', label: '血肌酐', answerText: '没查过' },
        { collectionItemId: 't14-systolic-bp', label: '收缩压', answerText: '126 mmHg' },
      ],
    },
    handoffRequested: false,
    history: [
      {
        attemptId: 'att-1',
        recordedAt: '2026-06-15T02:00:00.000Z',
        kind: 'reply',
        summary: '第 14 天随访 随访回复（3 项）',
        items: [
          { label: '是否发生低血糖', answerText: '没有' },
          { label: '血肌酐', answerText: '没查过' },
          { label: '收缩压', answerText: '126 mmHg' },
        ],
      },
    ],
    ...overrides,
  }
}

afterEach(() => {
  const main = document.querySelector('main')
  if (main) unmountTree(main)
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

it('首次回复含“没查过”保持 awaiting-patient 时，H5 展示待补充表单并允许仅补交测量值后收起表单', async () => {
  history.replaceState(null, '', '/p/followup#synthetic-token')
  document.body.innerHTML = '<main></main>'
  const main = document.querySelector<HTMLElement>('main')!
  const submittedPayloads: Array<{ idempotencyKey: string; items: Array<Record<string, unknown>> }> = []
  let completed = false

  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path.endsWith('/exchange')) {
      return Response.json(
        { scopeKind: 'followup', scopeId: 'wi-supplement-1', verified: true, expiresAt: '2026-06-22T02:00:00.000Z' },
        { headers: { 'x-patient-page': page } },
      )
    }
    if (path.endsWith('/followup/reply') && init?.method === 'POST') {
      submittedPayloads.push(JSON.parse(String(init.body)) as { idempotencyKey: string; items: Array<Record<string, unknown>> })
      completed = true
      return Response.json({
        attemptId: 'att-2',
        workItemId: 'wi-supplement-1',
        repliedAt: '2026-06-16T02:00:00.000Z',
        triageSeverity: 'routine',
        medicalGuidance: null,
        escalated: false,
      })
    }
    if (path.endsWith('/followup')) {
      if (!completed) return Response.json(buildFollowupPayload())
      return Response.json(buildFollowupPayload({
        workItemStatus: 'in-progress',
        canSubmitReply: false,
        pendingCollectionItemIds: [],
        replySummary: {
          repliedAt: '2026-06-16T02:00:00.000Z',
          triageSeverity: 'routine',
          medicalGuidance: null,
          items: [
            { collectionItemId: 't14-hypoglycemia-check', label: '是否发生低血糖', answerText: '没有' },
            { collectionItemId: 't14-serum-creatinine', label: '血肌酐', answerText: '80 umol/L' },
            { collectionItemId: 't14-systolic-bp', label: '收缩压', answerText: '126 mmHg' },
          ],
        },
      }))
    }
    throw new Error(`unexpected fetch: ${path}`)
  })

  const controller = createFollowupController(main)
  await act(async () => {
    controller.mount(() => {})
  })

  await vi.waitFor(() => expect(document.querySelector('input[type=date]')).not.toBeNull())
  await act(async () => {
    const dateInput = document.querySelector<HTMLInputElement>('input[type=date]')!
    dateInput.value = '1968-08-18'
    fireEvent.submit(dateInput.form!)
  })

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain('本期随访回复已记录')
    expect(document.body.textContent).toContain('提交补充回复')
  })

  // 补充表单只渲染尚未补齐的血肌酐测量项，不要求重复填已回答条目
  const questions = document.querySelectorAll('fieldset.question')
  expect(questions).toHaveLength(1)
  expect(questions[0]!.textContent).toContain('血肌酐')

  await act(async () => {
    const numberInput = questions[0]!.querySelector<HTMLInputElement>('input[type=number]')!
    fireEvent.change(numberInput, { target: { value: '80' } })
  })
  await act(async () => {
    const form = questions[0]!.closest('form')!
    fireEvent.submit(form)
  })

  await vi.waitFor(() => expect(submittedPayloads).toHaveLength(1))
  expect(submittedPayloads[0]!.items).toEqual([
    expect.objectContaining({
      collectionItemId: 't14-serum-creatinine',
      answerKind: 'measurement',
      presence: 'present',
      numericValue: 80,
      unit: 'umol/L',
    }),
  ])

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain('80 umol/L')
    expect(document.querySelectorAll('fieldset.question')).toHaveLength(0)
  })
  await act(async () => {
    controller.unmount()
  })
})
