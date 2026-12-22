import { randomUUID } from 'node:crypto'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import type { PrevisitMultiStepProvider, PrevisitMultiStepStepInput, PrevisitMultiStepStepResult } from '../../server/src/kernel/index.ts'
import { VISIT_FACTS_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { PREVISIT_TASK_PORT } from '../../server/src/modules/previsit/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { commandHeaders, createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { test, expect } from './fixtures.ts'
import { buildPatientH5Bundle } from './outpatient-longitudinal-journey.journey.ts'

async function issuePrevisitUrl(
  server: Awaited<ReturnType<typeof startBrowserServer>>,
  visit: Awaited<ReturnType<typeof createTriagedCase>>,
) {
  const issued = await server.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
  })
  expect(issued.status).toBe(200)
  return server.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath
}

function lastToolFactId(input: PrevisitMultiStepStepInput): string | undefined {
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const msg = input.messages[i]!
    if (msg.role !== 'toolResult' || msg.toolName !== 'stage_visit_fact') continue
    const parsed = JSON.parse(msg.content) as { factId?: string; candidateId?: string }
    if (parsed.factId) return parsed.factId
  }
  const initial = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : undefined
  return initial?.visitFacts?.facts?.[0]?.factId
}

test('A01 左耳耳鸣三天跨科问诊不重复提问，改口五天后两端同步且可回查两轮原话', async ({ page, webRoot }, info) => {
  test.setTimeout(90_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient-a01'))
  let sawEarFact = false
  const provider: PrevisitMultiStepProvider = {
    supportsUsageAccounting: true,
    async runStep(input): Promise<PrevisitMultiStepStepResult> {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : { text: '' }
      const text = String(payload.text ?? '')
      if (text.includes('三天')) {
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: 't1-stage',
              name: 'stage_visit_fact',
              arguments: {
                concept: 'symptom.tinnitus',
                conceptName: '耳鸣',
                status: 'present',
                q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' } },
                time: '三天',
                quote: '左耳耳鸣三天了',
              },
            }],
          }
        }
        if (input.stepIndex === 2) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: 't1-select',
              name: 'select_question_widget',
              arguments: {
                topic: 'symptom.tinnitus.onset-mode',
                chiefComplaint: '左耳耳鸣三天',
                summary: '自述左耳耳鸣三天。',
                widget: {
                  kind: 'single_choice',
                  id: 'onset-mode',
                  title: '是突然出现的还是慢慢出现的？',
                  options: [
                    { id: 'sudden', label: '突然出现' },
                    { id: 'gradual', label: '慢慢加重' },
                    { id: 'unsure', label: '记不清了', role: 'unknown' },
                  ],
                },
              },
            }],
          }
        }
        const reply = '记下了，请问声音是突然出现的还是慢慢出现的？'
        input.onTextDelta?.(reply)
        return { text: reply, stopReason: 'stop', toolCalls: [] }
      }
      if (text.includes('五天')) {
        sawEarFact = Boolean(lastToolFactId(input))
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: 't2-stage',
              name: 'stage_visit_fact',
              arguments: {
                factId: lastToolFactId(input),
                concept: 'symptom.tinnitus',
                conceptName: '耳鸣',
                status: 'present',
                q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' } },
                time: '五天',
                quote: '其实是五天了',
              },
            }],
          }
        }
        if (input.stepIndex === 2) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{
              id: 't2-finish',
              name: 'finish_intake',
              arguments: {
                closure: 'clear',
                chiefComplaint: '左耳耳鸣五天',
                summary: '自述左耳耳鸣五天。',
              },
            }],
          }
        }
        const reply = '好的，已为您更正为五天，请核对后交给医生。'
        input.onTextDelta?.(reply)
        return { text: reply, stopReason: 'stop', toolCalls: [] }
      }
      return { text: '收到。', stopReason: 'stop', toolCalls: [] }
    },
  }
  const server = await startBrowserServer(webRoot, {
    patientRoot,
    trustedOrigins: ['http://localhost'],
    previsitMultiStepProvider: provider,
  })
  try {
    const visit = await createTriagedCase(server.runtime, server.password)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(await issuePrevisitUrl(server, visit))
    await expect(page.getByLabel('回复')).toBeVisible()

    await page.getByLabel('回复').fill('左耳耳鸣三天了')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('记下了，请问声音是突然出现的还是慢慢出现的？')).toBeVisible()
    await expect(page.getByRole('button', { name: '突然出现', exact: true })).toBeVisible()

    await page.getByLabel('回复').fill('其实是五天了')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    expect(sawEarFact).toBe(true)
    await expect(page.getByRole('button', { name: '核对并交给医生', exact: true })).toBeVisible()

    await page.getByRole('button', { name: '核对并交给医生', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '整理的情况' })
    await expect(dialog).toContainText('五天')
    await expect(dialog).toContainText('已改')
    await dialog.getByRole('button', { name: /五天.*已改/ }).click()
    await expect(page.getByRole('dialog', { name: '核对这一条' }).locator('mark')).toHaveText(['左耳耳鸣三天了', '其实是五天了'])
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByRole('button', { name: '交给医生', exact: true }).click()
    await expect(page.getByText(/已交给医生/)).toBeVisible()

    const { actor } = await server.runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
    const handoff = server.runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT).handoff(actor, {
      visitId: visit.registration.registrationId,
      patientId: visit.patient.id,
    })
    expect(handoff?.reviewed).toBe(true)
    expect(handoff?.chiefComplaint).toBe('左耳耳鸣五天')
    expect(handoff?.visitFacts.facts[0]?.time).toBe('五天')
    expect(handoff?.visitFacts.facts[0]?.revisions).toHaveLength(1)
  } finally {
    await server.close()
  }
})

test('A06 暂停预览无候选泄漏、断流丢失完成事件自动对账、幂等重试、双击提交、重启恢复与异常降级', async ({ page, webRoot }, info) => {
  test.setTimeout(90_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient-a06'))
  let releasePreview!: () => void
  let previewGate: Promise<void> | undefined
  let previewShown!: () => void
  const previewReady = new Promise<void>(resolve => { previewShown = resolve })
  let stepMode: 'normal' | 'budget' | 'error' | 'bad-format' = 'normal'
  let invocationCount = 0

  const provider: PrevisitMultiStepProvider = {
    supportsUsageAccounting: true,
    async runStep(input): Promise<PrevisitMultiStepStepResult> {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : { text: '' }
      const text = String(payload.text ?? '')
      if (stepMode === 'budget') {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: `loop-${input.stepIndex}-${randomUUID()}`, name: 'read_knowledge', arguments: {} }],
        }
      }
      if (stepMode === 'error') {
        return { text: '', stopReason: 'error', toolCalls: [] }
      }
      if (stepMode === 'bad-format') {
        return { text: '{"invalid":true}', stopReason: 'stop', toolCalls: [] }
      }
      if (text.includes('预览测试')) {
        if (input.stepIndex === 1) {
          invocationCount += 1
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [
              {
                id: 'p-stage',
                name: 'stage_visit_fact',
                arguments: {
                  concept: 'symptom.tinnitus',
                  conceptName: '耳鸣',
                  status: 'present',
                  q: { location: '左耳' },
                  time: '三天',
                  quote: '预览测试左耳耳鸣',
                },
              },
              { id: 'p-sel', name: 'select_question_widget', arguments: { topic: 'duration' } },
            ],
          }
        }
        input.onTextDelta?.('我已记下预览内容')
        previewShown()
        await previewGate
        return { text: '我已记下预览内容，请问持续多久了？', stopReason: 'stop', toolCalls: [] }
      }
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: `sel-${randomUUID()}`, name: 'select_question_widget', arguments: { topic: 'more' } }],
        }
      }
      const reply = `已收到：${text}`
      input.onTextDelta?.(reply)
      return { text: reply, stopReason: 'stop', toolCalls: [] }
    },
  }
  const server = await startBrowserServer(webRoot, {
    patientRoot,
    trustedOrigins: ['http://localhost'],
    previsitMultiStepProvider: provider,
  })
  try {
    const visit = await createTriagedCase(server.runtime, server.password)
    const { actor: doctorActor } = await server.runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
    const scope = { visitId: visit.registration.registrationId, patientId: visit.patient.id }
    previewGate = new Promise<void>(resolve => { releasePreview = resolve })

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(await issuePrevisitUrl(server, visit))

    // 1. 暂停流式预览期间：患者可见预览，医生端无未确认候选事实
    await page.getByLabel('回复').fill('预览测试左耳耳鸣')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await previewReady
    await expect(page.locator('[data-slot="stream-preview"]')).toContainText('我已记下预览内容')
    expect(server.runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT).read(doctorActor, scope)?.facts ?? []).toHaveLength(0)

    releasePreview()
    await expect(page.getByText('我已记下预览内容，请问持续多久了？')).toBeVisible()
    expect(server.runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT).read(doctorActor, scope)?.facts ?? []).toHaveLength(1)
    expect(invocationCount).toBe(1)

    // 2. 完成事件丢失（服务端已提交，SSE 被截断）→ 客户端自动对账不重复写入
    await page.route('**/api/patient-channel/previsit/task', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      const res = await route.fetch()
      const raw = await res.text()
      const stripped = raw.split('\n\n').filter(block => !block.startsWith('event: complete')).join('\n\n')
      return route.fulfill({
        status: res.status(),
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        body: stripped + '\n\n',
      })
    })
    await page.getByLabel('回复').fill('丢失完成事件测试')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('已收到：丢失完成事件测试')).toBeVisible()
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    await page.unroute('**/api/patient-channel/previsit/task')

    // 3. 断网重试复用相同幂等键
    const seenKeys: string[] = []
    let failOnce = true
    await page.route('**/api/patient-channel/previsit/task', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      const key = route.request().headers()['idempotency-key']
      if (key) seenKeys.push(key)
      if (failOnce) {
        failOnce = false
        return route.abort()
      }
      return route.fallback()
    })
    await page.getByLabel('回复').fill('断网重试内容')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.locator('[role="alert"]')).toContainText('您的输入已保留')
    await expect(page.getByLabel('回复')).toHaveValue('断网重试内容')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('已收到：断网重试内容')).toBeVisible()
    expect(seenKeys.length).toBeGreaterThanOrEqual(2)
    expect(seenKeys[0]).toBe(seenKeys[1])
    await page.unroute('**/api/patient-channel/previsit/task')

    // 4. 预算耗尽、模型错误、格式错误可恢复
    for (const mode of ['budget', 'error', 'bad-format'] as const) {
      stepMode = mode
      await page.getByLabel('回复').fill(`异常恢复-${mode}`)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText(`异常恢复-${mode}`, { exact: true })).toBeVisible()
      await expect(page.getByLabel('回复')).toBeEnabled()
    }
    stepMode = 'normal'

    // 5. 服务端重启后刷新恢复已确认消息
    await server.restart({})
    await page.reload()
    await expect(page.getByText('已收到：断网重试内容')).toBeVisible()
    await expect(page.getByText('预览测试左耳耳鸣', { exact: true })).toBeVisible()

    // 6. 双击提交仅产生唯一回执
    await page.getByText('查看', { exact: true }).click()
    const submitBtn = page.getByRole('button', { name: '交给医生', exact: true })
    await submitBtn.dblclick()
    await expect(page.getByText(/已交给医生/)).toBeVisible()
  } finally {
    await server.close()
  }
})

test('A07 流式期间医生提前接诊锁定唯一未核对回执，晚到流不能改写，交接后补充可区分；反向复用已核对版本', async ({ page, webRoot }, info) => {
  test.setTimeout(90_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient-a07'))
  let releaseLate!: () => void
  const lateGate = new Promise<void>(resolve => { releaseLate = resolve })
  let paused!: () => void
  const pausedReady = new Promise<void>(resolve => { paused = resolve })
  const provider: PrevisitMultiStepProvider = {
    supportsUsageAccounting: true,
    async runStep(input): Promise<PrevisitMultiStepStepResult> {
      const payload = input.messages[0]?.role === 'user' ? JSON.parse(input.messages[0].content) : { text: '' }
      const text = String(payload.text ?? '')
      if (text.includes('流中接诊')) {
        if (input.stepIndex === 1) {
          return {
            text: '',
            stopReason: 'toolUse',
            toolCalls: [{ id: 'late-sel', name: 'select_question_widget', arguments: { topic: 'late' } }],
          }
        }
        input.onTextDelta?.('流式预览中')
        paused()
        await lateGate
        return { text: '晚到的回复绝不应覆盖交接', stopReason: 'stop', toolCalls: [] }
      }
      if (input.stepIndex === 1) {
        return {
          text: '',
          stopReason: 'toolUse',
          toolCalls: [{ id: `ok-${randomUUID()}`, name: 'select_question_widget', arguments: { topic: 'ok' } }],
        }
      }
      const reply = '正常完成回复。'
      input.onTextDelta?.(reply)
      return { text: reply, stopReason: 'stop', toolCalls: [] }
    },
  }
  const server = await startBrowserServer(webRoot, {
    patientRoot,
    trustedOrigins: ['http://localhost'],
    previsitMultiStepProvider: provider,
  })
  try {
    // 正向：流式输出期间医生接诊
    const visit = await createTriagedCase(server.runtime, server.password)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(await issuePrevisitUrl(server, visit))
    await page.getByLabel('回复').fill('流中接诊测试话术')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await pausedReady
    await expect(page.locator('[data-slot="stream-preview"]')).toContainText('流式预览中')

    const startRes = await server.runtime.app.request(
      `/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(visit.doctorCookie),
        body: JSON.stringify({
          input: {},
          expectedVersions: {
            [`Encounter/${visit.registration.encounterId}`]: '2',
            [`Task/${visit.triage.doctorTaskId}`]: '1',
          },
        }),
      },
    )
    expect(startRes.status).toBe(200)
    releaseLate()

    await expect(page.getByText(/接诊自动交出 · 未完成核对/)).toBeVisible()
    await expect(page.getByText('接诊时已受理 · 未经整理')).toBeVisible()
    await expect(page.getByText('流中接诊测试话术')).toBeVisible()
    await expect(page.getByText('晚到的回复绝不应覆盖交接')).toHaveCount(0)

    // 交接后提交补充说明
    await page.getByRole('button', { name: '补充说明', exact: true }).click()
    await page.getByLabel('补充说明内容').fill('补充：对青霉素过敏')
    await page.getByRole('button', { name: '提交补充', exact: true }).click()
    await expect(page.getByText('交接后补充')).toBeVisible()
    await expect(page.getByText('补充：对青霉素过敏')).toBeVisible()

    const { actor: doctorActor } = await server.runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
    const scope = { visitId: visit.registration.registrationId, patientId: visit.patient.id }
    const taskPort = server.runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const handoff = taskPort.handoff(doctorActor, scope)!
    expect(handoff.method).toBe('reception')
    expect(handoff.reviewed).toBe(false)
    expect(handoff.organized).toBe(false)
    expect(handoff.unorganizedMessages?.map(item => item.text)).toContain('流中接诊测试话术')
    const supplements = taskPort.supplements(doctorActor, scope)
    expect(supplements.map(item => item.text)).toEqual(['补充：对青霉素过敏'])

    // 反向：患者先核对提交，医生接诊复用同一已核对版本
    const visit2 = await createTriagedCase(server.runtime, server.password)
    await page.goto(await issuePrevisitUrl(server, visit2))
    await page.getByLabel('回复').fill('我先提交给医生')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('正常完成回复。')).toBeVisible()
    await page.getByText('查看', { exact: true }).click()
    await page.getByRole('button', { name: '交给医生', exact: true }).click()
    await expect(page.getByText(/已交给医生/)).toBeVisible()

    const startRes2 = await server.runtime.app.request(
      `/api/his/v1/encounters/${visit2.registration.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(visit2.doctorCookie),
        body: JSON.stringify({
          input: {},
          expectedVersions: {
            [`Encounter/${visit2.registration.encounterId}`]: '2',
            [`Task/${visit2.triage.doctorTaskId}`]: '1',
          },
        }),
      },
    )
    expect(startRes2.status).toBe(200)
    const handoff2 = taskPort.handoff(doctorActor, { visitId: visit2.registration.registrationId, patientId: visit2.patient.id })!
    expect(handoff2.method).toBe('patient')
    expect(handoff2.reviewed).toBe(true)
    const patientView2 = await page.evaluate(async () => {
      const state = history.state as { page?: string } | null
      const response = await fetch('/api/patient-channel/previsit/task', {
        cache: 'no-store',
        headers: { 'X-Patient-Page': state?.page ?? '' },
      })
      if (!response.ok) throw new Error('读取患者回执失败: ' + response.status)
      return response.json() as Promise<unknown>
    })
    const parsedView2 = previsitTaskViewSchema.parse(patientView2)
    expect(parsedView2.receipt?.method).toBe('patient')
    expect(parsedView2.receipt?.reviewed).toBe(true)
  } finally {
    await server.close()
  }
})

test('A12 小屏、桌面手机外框和窄高窗口均无溢出且关键操作入口完全可见', async ({ page, webRoot }, info) => {
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient-a12'))
  const server = await startBrowserServer(webRoot, { patientRoot, trustedOrigins: ['http://localhost'] })
  try {
    const visit = await createTriagedCase(server.runtime, server.password)
    await page.goto(await issuePrevisitUrl(server, visit))
    await expect(page.getByLabel('回复')).toBeVisible()

    const viewports = [
      { width: 360, height: 640, frame: false },
      { width: 1440, height: 900, frame: true },
      { width: 1280, height: 520, frame: false },
      { width: 375, height: 500, frame: false },
    ] as const
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      const metrics = await page.evaluate(() => {
        const patient = document.querySelector('main.patient')!.getBoundingClientRect()
        const reg = document.querySelector('[aria-label="本次挂号"]')?.getBoundingClientRect()
        const composer = document.querySelector('form.composer')!.getBoundingClientRect()
        const input = document.querySelector('textarea[aria-label="回复"]')!.getBoundingClientRect()
        const upload = document.querySelector('button[aria-label="添加资料"]')!.getBoundingClientRect()
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          patient: { width: Math.round(patient.width), height: Math.round(patient.height) },
          regOk: !reg || (reg.top >= 0 && reg.bottom <= window.innerHeight),
          composerOk: composer.top >= 0 && composer.bottom <= window.innerHeight && composer.left >= 0 && composer.right <= window.innerWidth,
          inputOk: input.width > 80 && input.bottom <= window.innerHeight,
          uploadOk: upload.left >= 0 && upload.right <= window.innerWidth && upload.bottom <= window.innerHeight,
        }
      })
      expect(metrics.overflowX, `${vp.width}x${vp.height}`).toBe(false)
      expect(metrics.regOk, `${vp.width}x${vp.height} reg`).toBe(true)
      expect(metrics.composerOk, `${vp.width}x${vp.height} composer`).toBe(true)
      expect(metrics.inputOk, `${vp.width}x${vp.height} input`).toBe(true)
      expect(metrics.uploadOk, `${vp.width}x${vp.height} upload`).toBe(true)
      if (vp.frame) {
        expect(metrics.patient.width).toBe(428)
        expect(metrics.patient.height).toBe(844)
      } else {
        expect(metrics.patient.width).toBe(vp.width)
        expect(metrics.patient.height).toBe(vp.height)
      }
    }
  } finally {
    await server.close()
  }
})
