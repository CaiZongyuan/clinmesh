import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'

test('redesigned top-header assistant trigger, dual-tab right sidebar, and 4-domain clinical suggestions bidirectional draft linkage', async ({ page, webRoot }) => {
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  const server = await startBrowserServer(webRoot, {
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') {
          return { content: JSON.stringify(persona), model: input.model }
        }
        throw new Error(`Unexpected direct provider call: ${input.schemaName}`)
      },
    },
  })

  try {
    await startConsultationCase(server.runtime, server.password, server.origin)

    // 1. Sign in as outpatient doctor and start first visit
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByText('张琴', { exact: true }).first().click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toHaveCount(0)

    // 2. Verify redesigned top-header clinical assistant trigger at desktop (1440x900) and narrow (820x900)
    const headerTrigger = page.locator('[data-cm="header-assistant-trigger"]')
    await expect(headerTrigger).toBeVisible()
    await expect(headerTrigger).toHaveAttribute('aria-label', '展开临床助手')
    await expect(headerTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(headerTrigger).toContainText('临床助手')
    const triggerBox1440 = await headerTrigger.boundingBox()
    expect(triggerBox1440).not.toBeNull()
    expect(triggerBox1440!.height).toBeLessThanOrEqual(36)

    await page.setViewportSize({ width: 820, height: 900 })
    await expect(headerTrigger).toBeVisible()
    const overflowAt820 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflowAt820).toBeLessThanOrEqual(1)
    await page.setViewportSize({ width: 1440, height: 900 })

    // 3. Query real hospital catalog items so our 4-domain suggestions bind to real catalog entries
    const catalog = await page.evaluate(async () => {
      const res = await fetch('/api/his/v1/catalogs/clinical')
      const body = await res.json() as {
        diagnoses?: Array<{ id: string; code: string; nameZh: string }>
        laboratory?: Array<{
          id: string
          nameZh: string
          version?: number
          allowedIndicationCodes?: string[]
        }>
        medications?: Array<{
          id: string
          nameZh: string
          defaultDoseText?: string
          defaultFrequencyCode?: string
          defaultRouteCode?: string
          defaultCourseDays?: number
          defaultQuantity?: number
        }>
      }
      return {
        diagnosis: body.diagnoses?.[0],
        lab: body.laboratory?.[0],
        med: body.medications?.[0],
      }
    })
    expect(catalog.diagnosis).toBeTruthy()
    expect(catalog.lab).toBeTruthy()
    expect(catalog.med).toBeTruthy()

    const nowIso = new Date().toISOString()
    const mockedSuggestions = [
      {
        id: 'e2e-sug-rec',
        domain: 'record' as const,
        source: 'agent' as const,
        sourceLabel: 'AI 助手',
        title: '起草「评估」',
        status: 'pending' as const,
        field: 'assessment' as const,
        proposedValue: '初步评估：急性上呼吸道感染待排除肺部感染。',
        mode: 'replace' as const,
        rationale: '结合主诉与分诊体征综合评估',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'e2e-sug-aux',
        domain: 'record' as const,
        source: 'agent' as const,
        sourceLabel: 'AI 助手',
        title: '回填「辅助检查」结果',
        status: 'pending' as const,
        field: 'auxiliaryExamination' as const,
        proposedValue: '血常规：WBC 12.6×10^9/L，CRP 28 mg/L。',
        mode: 'append' as const,
        rationale: '检验回报后回填病历辅助检查（已签病历写入修订草稿）',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'e2e-sug-dx',
        domain: 'diagnosis' as const,
        source: 'agent' as const,
        sourceLabel: 'AI 助手',
        title: catalog.diagnosis!.nameZh,
        status: 'pending' as const,
        catalogItemId: catalog.diagnosis!.id,
        code: catalog.diagnosis!.code,
        display: catalog.diagnosis!.nameZh,
        role: 'primary' as const,
        verificationStatus: 'provisional' as const,
        rationale: '结合当前临床表现建议为主诊断草稿',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'e2e-sug-lab',
        domain: 'investigation' as const,
        subKind: 'laboratory' as const,
        source: 'agent' as const,
        sourceLabel: 'AI 助手',
        title: catalog.lab!.nameZh,
        status: 'pending' as const,
        catalogItemId: catalog.lab!.id,
        display: catalog.lab!.nameZh,
        indicationCode: catalog.lab!.allowedIndicationCodes?.[0] ?? 'clinical-evaluation',
        indication: '协助评估感染与基础状态',
        actionable: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'e2e-sug-rx',
        domain: 'prescription' as const,
        source: 'agent' as const,
        sourceLabel: 'AI 助手',
        title: catalog.med!.nameZh,
        status: 'pending' as const,
        catalogItemId: catalog.med!.id,
        display: catalog.med!.nameZh,
        sourceTrack: 'hospital' as const,
        doseText: catalog.med!.defaultDoseText ?? '1 剂',
        frequencyCode: catalog.med!.defaultFrequencyCode ?? 'qd',
        routeCode: catalog.med!.defaultRouteCode ?? 'PO',
        courseDays: catalog.med!.defaultCourseDays ?? 3,
        quantity: catalog.med!.defaultQuantity ?? 1,
        rationale: '对症支持治疗建议',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]

    const statusById = new Map<string, 'pending' | 'accepted' | 'dismissed'>(
      mockedSuggestions.map(s => [s.id, 'pending']),
    )
    let pendingApprovals = [
      {
        approvalId: 'e2e-appr-1',
        taskId: 901,
        callId: 'tc-e2e-appr-1',
        operationId: 'encounter.diagnosis.confirm',
        toolName: 'encounter_diagnosis_confirm',
        title: '正式确认门诊诊断',
        summary: '待医生确认正式门诊诊断',
        risk: 'high-risk-write' as const,
        details: [{ label: '主诊断', value: catalog.diagnosis!.nameZh }],
        argumentsPreview: '{}',
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    ]
    const approvedIds: string[] = []

    // Inject structured suggestions into session responses while keeping all HIS endpoints 100% real
    await page.route(/\/api\/agents\/sessions(?:\/|$|\?)/, async (route) => {
      const url = new URL(route.request().url())
      const method = route.request().method()
      if (method === 'GET' && url.pathname.endsWith('/events')) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: '',
        })
        return
      }
      if (method === 'GET' && url.pathname === '/api/agents/sessions') {
        const res = await route.fetch()
        const json = await res.json() as { sessions?: unknown[] }
        if ((json.sessions?.length ?? 0) > 0) {
          await route.fulfill({ response: res, json })
          return
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessions: [{
              sessionId: 'e2e-copilot-session',
              conversationId: 901,
              kind: 'clinician-assistant',
              title: '张琴 · 临床建议',
              scope: {
                workspaceId: 'workspace-demo',
                epoch: '1',
                roleCode: 'outpatient-doctor',
                encounterId: 'enc-e2e',
                caseId: 'case-e2e',
                patientId: 'pat-e2e',
              },
              forkedFromSessionId: null,
              status: 'idle',
              lastError: null,
              messageCount: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            }],
          }),
        })
        return
      }
      if (method === 'GET' && /^\/api\/agents\/sessions\/[^/]+$/.test(url.pathname)) {
        const sessionId = url.pathname.split('/').pop()!
        const items = mockedSuggestions.map(s => ({ ...s, status: statusById.get(s.id) ?? 'pending' }))
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            session: {
              sessionId,
              conversationId: 901,
              kind: 'clinician-assistant',
              title: '张琴 · 临床建议',
              scope: {
                workspaceId: 'workspace-demo',
                epoch: '1',
                roleCode: 'outpatient-doctor',
                encounterId: 'enc-e2e',
                caseId: 'case-e2e',
                patientId: 'pat-e2e',
              },
              forkedFromSessionId: null,
              status: 'idle',
              lastError: null,
              messageCount: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            messages: [],
            canRetryLatest: false,
            latestContextCall: null,
            pendingApprovals,
            pendingUiRequests: [],
            clinicalSuggestions: items,
            mutationVersion: 1,
          }),
        })
        return
      }
      if (method === 'POST' && url.pathname.includes('/approvals/')) {
        const approvalId = url.pathname.split('/').pop()!
        const body = route.request().postDataJSON() as { approved: boolean }
        if (body.approved) approvedIds.push(approvalId)
        pendingApprovals = pendingApprovals.filter(a => a.approvalId !== approvalId)
        const items = mockedSuggestions.map(s => ({ ...s, status: statusById.get(s.id) ?? 'pending' }))
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            session: {
              sessionId: 'e2e-copilot-session',
              conversationId: 901,
              kind: 'clinician-assistant',
              title: '张琴 · 临床建议',
              scope: {
                workspaceId: 'workspace-demo',
                epoch: '1',
                roleCode: 'outpatient-doctor',
                encounterId: 'enc-e2e',
                caseId: 'case-e2e',
                patientId: 'pat-e2e',
              },
              forkedFromSessionId: null,
              status: 'idle',
              lastError: null,
              messageCount: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            messages: [],
            canRetryLatest: false,
            latestContextCall: null,
            pendingApprovals,
            pendingUiRequests: [],
            clinicalSuggestions: items,
            mutationVersion: 2,
          }),
        })
        return
      }
      if (method === 'POST' && url.pathname.includes('/suggestions/') && url.pathname.endsWith('/resolve')) {
        const parts = url.pathname.split('/')
        const sugId = parts[parts.length - 2]!
        const body = route.request().postDataJSON() as { action: 'accept' | 'undo' | 'dismiss' | 'restore' }
        const nextStatus = body.action === 'accept'
          ? 'accepted'
          : body.action === 'dismiss'
            ? 'dismissed'
            : 'pending'
        statusById.set(sugId, nextStatus)
        const items = mockedSuggestions.map(s => ({ ...s, status: statusById.get(s.id) ?? 'pending' }))
        const updated = items.find(s => s.id === sugId) ?? items[0]!
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            suggestion: updated,
            detail: {
              session: {
                sessionId: 'e2e-copilot-session',
                conversationId: 901,
                kind: 'clinician-assistant',
                title: '张琴 · 临床建议',
                scope: {
                  workspaceId: 'workspace-demo',
                  epoch: '1',
                  roleCode: 'outpatient-doctor',
                  encounterId: 'enc-e2e',
                  caseId: 'case-e2e',
                  patientId: 'pat-e2e',
                },
                forkedFromSessionId: null,
                status: 'idle',
                lastError: null,
                messageCount: 0,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              messages: [],
              canRetryLatest: false,
              latestContextCall: null,
              pendingApprovals,
              pendingUiRequests: [],
              clinicalSuggestions: items,
              mutationVersion: 2,
            },
          }),
        })
        return
      }
      await route.continue()
    })

    // 4. Open right sidebar -> auto-lands on 智能建议 with live header badge "5", dual tabs, and inline approval card
    await headerTrigger.click()
    await expect(headerTrigger).toHaveAttribute('aria-expanded', 'true')
    const sidebar = page.locator('[data-clinmesh-assistant-sidebar]')
    await expect(sidebar).toBeVisible()
    await expect(sidebar.getByTestId('assistant-right-tabs')).toBeVisible()
    await expect(sidebar.getByTestId('clinical-suggestions-pane')).toBeVisible()
    await expect(page.getByTestId('header-assistant-suggestion-count')).toHaveText('5')

    // 4b. High-risk approval card is actionable directly inside 智能建议 without switching to AI 助手 tab
    const suggestionsApprovals = sidebar.getByTestId('suggestions-approvals-stack')
    await expect(suggestionsApprovals).toBeVisible()
    await expect(suggestionsApprovals).toContainText('正式确认门诊诊断')
    await suggestionsApprovals.getByTestId('assistant-approval-approve').click()
    await expect(suggestionsApprovals).toHaveCount(0)
    expect(approvedIds).toEqual(['e2e-appr-1'])
    await expect(sidebar.getByTestId('clinical-suggestions-pane')).toBeVisible()

    // Verify tabs don't wrap awkwardly even when resized narrower
    const sugTabBox = await sidebar.getByTestId('assistant-tab-suggestions').boundingBox()
    const chatTabBox = await sidebar.getByTestId('assistant-tab-chat').boundingBox()
    expect(sugTabBox).not.toBeNull()
    expect(chatTabBox).not.toBeNull()
    expect(sugTabBox!.height).toBeLessThanOrEqual(36)
    expect(chatTabBox!.height).toBeLessThanOrEqual(36)
    expect(sugTabBox!.x + sugTabBox!.width).toBeLessThanOrEqual(chatTabBox!.x + 2)

    // Switch to AI 助手 tab, type unsaved composer text, switch back to 智能建议 & back -> text preserved
    await sidebar.getByTestId('assistant-tab-chat').click()
    const chatComposer = sidebar.getByLabel('向临床助手提问')
    await expect(chatComposer).toBeVisible()
    await chatComposer.fill('保留对话输入草稿测试')
    await sidebar.getByTestId('assistant-tab-suggestions').click()
    await expect(sidebar.getByTestId('clinical-suggestions-pane')).toBeVisible()
    await sidebar.getByTestId('assistant-tab-chat').click()
    await expect(chatComposer).toHaveValue('保留对话输入草稿测试')
    await sidebar.getByTestId('assistant-tab-suggestions').click()

    // 5. Domain 1 (EMR): Accept -> Undo (reverted + 复原 button) -> Restore (re-populates middle textarea) -> Undo
    const assessmentTextarea = page.locator('[data-clinical-document-field="assessment"] textarea')
    await expect(assessmentTextarea).toBeVisible()
    const baselineAssessment = await assessmentTextarea.inputValue()
    await sidebar.getByTestId('suggestion-accept-e2e-sug-rec').click()
    await expect(assessmentTextarea).toHaveValue('初步评估：急性上呼吸道感染待排除肺部感染。')
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-rec')).toHaveAttribute('data-suggestion-status', 'accepted')
    await sidebar.getByTestId('suggestion-undo-e2e-sug-rec').click()
    await expect(assessmentTextarea).toHaveValue(baselineAssessment)
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-rec')).toHaveAttribute('data-suggestion-status', 'reverted')
    await expect(sidebar.getByTestId('suggestion-restore-e2e-sug-rec')).toBeVisible()
    await sidebar.getByTestId('suggestion-restore-e2e-sug-rec').click()
    await expect(assessmentTextarea).toHaveValue('初步评估：急性上呼吸道感染待排除肺部感染。')
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-rec')).toHaveAttribute('data-suggestion-status', 'accepted')

    // 6. Domain 2 (Diagnosis): Accept -> appears in middle 诊断 draft -> Undo -> reverted with 复原 button
    await sidebar.getByTestId('suggestion-accept-e2e-sug-dx').click()
    await page.getByRole('tab', { name: /诊断/ }).click()
    await expect(page.getByText(catalog.diagnosis!.nameZh).first()).toBeVisible()
    await sidebar.getByTestId('suggestion-undo-e2e-sug-dx').click()
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-dx')).toHaveAttribute('data-suggestion-status', 'reverted')
    await expect(sidebar.getByTestId('suggestion-restore-e2e-sug-dx')).toBeVisible()

    // 7. Domain 3 (Investigation - Lab): Accept -> Undo -> reverted
    await sidebar.getByTestId('suggestion-accept-e2e-sug-lab').click()
    await page.getByRole('tab', { name: /检验检查/ }).click()
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-lab')).toHaveAttribute('data-suggestion-status', 'accepted')
    await sidebar.getByTestId('suggestion-undo-e2e-sug-lab').click()
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-lab')).toHaveAttribute('data-suggestion-status', 'reverted')

    // 8. Domain 4 (Prescription): Accept -> appears in middle 处方 draft -> Undo -> reverted
    await sidebar.getByTestId('suggestion-accept-e2e-sug-rx').click()
    await page.getByRole('tab', { name: /处方/ }).click()
    await expect(page.getByText(catalog.med!.nameZh).first()).toBeVisible()
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-rx')).toHaveAttribute('data-suggestion-status', 'accepted')
    await sidebar.getByTestId('suggestion-undo-e2e-sug-rx').click()
    await expect(sidebar.getByTestId('clinical-suggestion-card-e2e-sug-rx')).toHaveAttribute('data-suggestion-status', 'reverted')

    // 9. Post-sign EMR auxiliaryExamination backfill: sign v1 EMR first, then accept auxiliaryExamination suggestion
    //    -> MUST write into post-sign revision draft & auto-open revision form (NOT silently drop or falsely mark committed!)
    await page.getByRole('tab', { name: /病历记录/ }).click()
    await page.locator('[data-clinical-document-field="disposition"] textarea').fill('完善血常规与胸片检查，对症支持治疗。')
    await page.locator('[data-clinical-document-field="followUp"] textarea').fill('3天后复诊，若高热不退或呼吸困难立即急诊。')
    await page.getByRole('button', { name: '签署病历', exact: true }).click()
    const signDialog = page.getByRole('alertdialog')
    await expect(signDialog).toBeVisible()
    await signDialog.getByRole('button', { name: /确认签署/ }).click()
    await expect(page.getByText('已签署 · 第 1 版')).toBeVisible({ timeout: 10_000 })

    // Now accept e2e-sug-aux AFTER first signature -> revision form auto-opens & auxiliaryExamination receives the exact text
    await sidebar.getByTestId('suggestion-accept-e2e-sug-aux').click()
    await expect(page.getByText('存在待签署的病历修订草稿')).toBeVisible({ timeout: 10_000 })
    const auxTextarea = page.locator('[data-clinical-document-field="auxiliaryExamination"] textarea')
    await expect(auxTextarea).toBeVisible()
    await expect(auxTextarea).toHaveValue(/血常规：WBC 12\.6×10\^9\/L，CRP 28 mg\/L。/)
    const auxCard = sidebar.getByTestId('clinical-suggestion-card-e2e-sug-aux')
    await expect(auxCard).toHaveAttribute('data-suggestion-status', 'accepted')
    await expect(auxCard).toContainText('已入修订草稿 · 待签修订')

    // Undo and Restore on post-sign revision draft work cleanly too
    await sidebar.getByTestId('suggestion-undo-e2e-sug-aux').click()
    await expect(auxCard).toHaveAttribute('data-suggestion-status', 'reverted')
    await expect(auxTextarea).not.toHaveValue(/WBC 12\.6/)
    await sidebar.getByTestId('suggestion-restore-e2e-sug-aux').click()
    await expect(auxCard).toHaveAttribute('data-suggestion-status', 'accepted')
    await expect(auxTextarea).toHaveValue(/血常规：WBC 12\.6×10\^9\/L，CRP 28 mg\/L。/)

    // Final overflow & zero pageerror assertions
    const finalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(finalOverflow).toBeLessThanOrEqual(1)
    expect(pageErrors).toEqual([])
  } finally {
    await page.close().catch(() => undefined)
    await server.close()
  }
})
